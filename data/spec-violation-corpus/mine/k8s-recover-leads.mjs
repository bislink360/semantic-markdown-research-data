// Recover high-signal KEP leads from k8s-screen.json that were excluded ONLY because:
//   (a) changedFiles > 15 (relaxing to <= 35 when generated <= 3 and coreLines <= 1000), OR
//   (b) "no parsable KEP" due to stricter regex in k8s-mine.mjs (missing kubernetes/enhancements#NNN, kep.k8s.io/NNN, KEP-NNN, keps/tree/...)
// Runs full Phase 2 verification (final-commit human review + strict pr.createdAt KEP pinning).
//
// Usage:
//   node k8s-recover-leads.mjs <enhancements-clone> <out.json>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { git, ghJson, parseDocumentSections, verifyFinalRevisionHumanReview } from './lib.mjs';

const [enhClone, outPath] = process.argv.slice(2);
if (!enhClone || !outPath) {
  console.error('Usage: node k8s-recover-leads.mjs <enhancements-clone> <out.json>');
  process.exit(1);
}

const scr = JSON.parse(readFileSync('data/spec-violation-corpus/screen/k8s-screen.json', 'utf8'));
const onlyTooMany = scr.records.filter(
  (r) =>
    r.screen === 'exclude' &&
    r.reasons.length === 1 &&
    r.reasons[0].startsWith('too many changed files') &&
    (r.pr?.changedFiles || 99) <= 35 &&
    r.familyId,
);
const onlyNoKep = scr.records.filter(
  (r) => r.screen === 'exclude' && r.reasons.length === 1 && r.reasons[0] === 'no parsable KEP',
);

console.error(`[recover] onlyTooMany(<=35)=${onlyTooMany.length}, onlyNoKep=${onlyNoKep.length}`);

function extractKepIds(title, body) {
  const text = `${title || ''}\n${body || ''}`;
  const found = new Set();
  for (const m of text.matchAll(/keps\/(?:sig-[a-z-]+|prod-readiness)\/(\d+)-[\w.-]+/g)) found.add(Number(m[1]));
  for (const m of text.matchAll(/enhancements\/issues\/(\d+)/g)) found.add(Number(m[1]));
  for (const m of text.matchAll(/kubernetes\/enhancements#(\d+)/gi)) found.add(Number(m[1]));
  for (const m of text.matchAll(/kep\.k8s\.io\/(\d+)/gi)) found.add(Number(m[1]));
  for (const m of text.matchAll(/\bKEP[- :#]+(\d{3,5})\b/gi)) found.add(Number(m[1]));
  return [...found].filter((n) => n >= 100 && n <= 99999);
}

// Fetch body + commits + reviews + comments in batches of 15
const candidates = [
  ...onlyTooMany.map((r) => ({ rec: r, source: 'tooManyFiles', kepId: Number(r.familyId.replace('KEP-', '')) })),
  ...onlyNoKep.map((r) => ({ rec: r, source: 'noParsableKep', kepId: null })),
];

const details = {};
for (let i = 0; i < candidates.length; i += 15) {
  const batch = candidates.slice(i, i + 15);
  const q =
    'query{repository(owner:"kubernetes",name:"kubernetes"){' +
    batch
      .map(
        (c) =>
          `p${c.rec.pr.number}:pullRequest(number:${c.rec.pr.number}){body commits(last:1){nodes{commit{oid committedDate}}} reviews(first:40){nodes{state author{login} submittedAt commit{oid}}} comments(last:50){nodes{author{login} createdAt body}}}`,
      )
      .join(' ') +
    '}}';
  Object.assign(details, ghJson(['api', 'graphql', '-f', `query=${q}`]).data.repository);
  if ((i / 15) % 5 === 0) console.error(`[recover] fetched ${Math.min(i + 15, candidates.length)}/${candidates.length}`);
}

const treeCache = new Map();
const listKepsAt = (rev) => {
  if (!treeCache.has(rev)) {
    treeCache.set(
      rev,
      git(enhClone, 'ls-tree', '-r', '--name-only', rev, 'keps')
        .split(/\r?\n/)
        .filter((p) => /^keps\/[^/]+\/\d+-[^/]+\/README\.md$/.test(p)),
    );
  }
  return treeCache.get(rev);
};

const records = [];
for (const c of candidates) {
  const d = details[`p${c.rec.pr.number}`] || {};
  let kepId = c.kepId;
  if (!kepId) {
    const ids = extractKepIds(c.rec.pr.title, d.body || '');
    if (ids.length !== 1) continue;
    kepId = ids[0];
  }

  const excl = [];
  const finalCommit = d.commits?.nodes?.[0]?.commit;
  const review = verifyFinalRevisionHumanReview({
    author: c.rec.pr.author,
    finalCommitOid: finalCommit?.oid || c.rec.pr.headCommit,
    finalCommitDate: finalCommit?.committedDate,
    reviews: d.reviews?.nodes || [],
    comments: d.comments?.nodes || [],
    requireProw: true,
  });
  if (!review.verifiedFinalRevision) excl.push('no verified independent human approval on final commit');

  const revBeforeCreate = git(enhClone, 'rev-list', '-1', '--first-parent', `--before=${c.rec.pr.createdAt}`, 'origin/master').trim();
  const revBeforeMerge = git(enhClone, 'rev-list', '-1', '--first-parent', `--before=${c.rec.pr.mergedAt}`, 'origin/master').trim();
  const path = revBeforeCreate ? listKepsAt(revBeforeCreate).find((p) => p.split('/')[2].startsWith(`${kepId}-`)) : null;
  let doc = null;
  if (!path) {
    excl.push('KEP README absent before pr.createdAt');
  } else {
    const text = git(enhClone, 'show', `${revBeforeCreate}:${path}`);
    const parsed = parseDocumentSections(text, 'md');
    let modifiedBetween = false;
    try {
      const hashCreate = git(enhClone, 'rev-parse', `${revBeforeCreate}:${path}`).trim();
      const hashMerge = git(enhClone, 'rev-parse', `${revBeforeMerge}:${path}`).trim();
      modifiedBetween = hashCreate !== hashMerge;
    } catch {}
    doc = {
      repository: 'kubernetes/enhancements',
      kep: kepId,
      path,
      kind: 'md',
      pinnedCommit: revBeforeCreate,
      pinnedBefore: 'pr.createdAt',
      modifiedBetweenCreateAndMerge: modifiedBetween,
      url: `https://github.com/kubernetes/enhancements/blob/${revBeforeCreate}/${path}`,
      sha256: createHash('sha256').update(text).digest('hex'),
      sourceLines: parsed.sourceLines,
      words: parsed.words,
      substantiveSections: parsed.substantiveSections,
      topLevelSections: parsed.topLevelSections,
      largestSectionShare: parsed.largestSectionShare,
      includesResolved: true,
    };
    if (!/^#{2,4}\s*Design Details/im.test(text)) excl.push('no Design Details heading');
    if (parsed.words < 1500 || parsed.substantiveSections < 6 || parsed.topLevelSections < 3) {
      excl.push('document too short or flat for cross-section selective reading');
    }
  }

  records.push({
    ...c.rec,
    familyId: `KEP-${kepId}`,
    recoverySource: c.source,
    document: doc,
    review,
    screen: excl.length ? 'exclude' : 'lead',
    reasons: excl,
  });
}

mkdirSync(dirname(outPath), { recursive: true });
const leads = records.filter((r) => r.screen === 'lead');
const summary = {
  retrieved: new Date().toISOString(),
  inspected: candidates.length,
  matchedSingleKep: records.length,
  leads: leads.length,
  zeroDriftLeads: leads.filter((r) => !r.document?.modifiedBetweenCreateAndMerge).length,
  distinctZeroDriftFamilies: new Set(leads.filter((r) => !r.document?.modifiedBetweenCreateAndMerge).map((r) => r.familyId)).size,
  freshZeroDriftLeads: leads.filter((r) => !r.document?.modifiedBetweenCreateAndMerge && r.temporalStratum === 'fresh-2025-2026').length,
};
writeFileSync(outPath, JSON.stringify({ summary, records }, null, 2));
console.error('[recover] DONE:', JSON.stringify(summary));
