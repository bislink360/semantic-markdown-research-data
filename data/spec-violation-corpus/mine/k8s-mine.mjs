// Anti-leakage Kubernetes KEP-linked PR miner & screener (2022-01..2026-11).
// Two-phase GraphQL design to avoid GitHub HTTP 504 timeouts:
//   Phase 1: Lightweight monthly search (no reviews/comments) + pre-screen (single KEP, <=15 files, unit tests).
//   Phase 2: Batched GraphQL fetch of commits/reviews/comments ONLY for pre-screened PRs, then KEP pinning
//            strictly BEFORE `pr.createdAt` (never `pr.mergedAt`) and final-commit human review verification.
//
// Usage:
//   node k8s-mine.mjs <from YYYY-MM> <to YYYY-MM> <enhancements-clone-path> <out.json>
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  git,
  ghJson,
  isGenerated,
  isUnitTest,
  isIntegrationOrE2eTest,
  isDoc,
  parseDocumentSections,
  verifyFinalRevisionHumanReview,
} from './lib.mjs';

const [from, to, enhClone, outPath] = process.argv.slice(2);
if (!from || !to || !enhClone || !outPath) {
  console.error('Usage: node k8s-mine.mjs <from YYYY-MM> <to YYYY-MM> <enhancements-clone> <out.json>');
  process.exit(1);
}

const SEARCH_Q = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:50,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{
  number title url createdAt mergedAt body additions deletions changedFiles
  author{login} mergeCommit{oid} baseRefOid headRefOid baseRefName
  files(first:25){nodes{path additions deletions}}
}}}}`;

const MAINT_RE =
  /graduat|promot|\bto (ga|beta|stable)\b|\bGA\b|lock.?to.?default|remove (the )?feature.?gate|drop (the )?feature.?gate|enable .* by default|\bcleanup\b|clean up|bump|revert|cherry.?pick|e2e|conformance|\bflak|metrics? (only|rename)|deprecat|\bdocs?\b|typo|lint|refactor/i;

const months = [];
let [y, m] = from.split('-').map(Number);
const [ty, tm] = to.split('-').map(Number);
while (y < ty || (y === ty && m <= tm)) {
  months.push([y, m]);
  m++;
  if (m > 12) {
    m = 1;
    y++;
  }
}

const queries = [];
const prs = new Map();
for (const [yy, mm] of months) {
  const start = `${yy}-${String(mm).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
  for (const term of ['"keps/sig-"', '"enhancements/issues"']) {
    const q = `repo:kubernetes/kubernetes is:pr is:merged merged:${start}..${end} ${term} in:body`;
    let after = null;
    let returned = 0;
    let total = 0;
    do {
      const args = ['api', 'graphql', '-f', `query=${SEARCH_Q}`, '-f', `q=${q}`];
      if (after) args.push('-f', `after=${after}`);
      const res = ghJson(args).data.search;
      total = res.issueCount;
      for (const pr of res.nodes) {
        if (!pr?.number) continue;
        returned++;
        if (!prs.has(pr.number)) prs.set(pr.number, { ...pr, discovery: [term] });
        else prs.get(pr.number).discovery.push(term);
      }
      after = res.pageInfo.hasNextPage ? res.pageInfo.endCursor : null;
    } while (after);
    queries.push({ query: q, issueCount: total, returned });
    console.error(`[k8s] ${q} -> ${returned}/${total}`);
  }
}

// Phase 1 lightweight structural pre-screen
const prePassed = [];
const preExcluded = [];
for (const pr of prs.values()) {
  const body = pr.body || '';
  const kepPaths = [...new Set([...body.matchAll(/keps\/(sig-[a-z-]+|prod-readiness)\/(\d+)-[\w.-]+/g)].map((x) => x[2]))];
  const issues = [...new Set([...body.matchAll(/enhancements\/issues\/(\d+)/g)].map((x) => x[1]))];
  const ids = [...new Set([...kepPaths, ...issues])];
  const excl = [];

  if (pr.baseRefName !== 'master') excl.push('not master');
  if (ids.length !== 1) excl.push(ids.length ? 'links multiple KEPs' : 'no parsable KEP');
  if (MAINT_RE.test(pr.title)) excl.push('graduation or maintenance change');
  if (pr.changedFiles > 15) excl.push(`too many changed files (${pr.changedFiles} > 15)`);

  const files = pr.files?.nodes || [];
  const unitTests = files.filter((f) => isUnitTest(f.path));
  const intTests = files.filter((f) => isIntegrationOrE2eTest(f.path));
  const generated = files.filter((f) => isGenerated(f.path));
  const core = files.filter((f) => !isUnitTest(f.path) && !isIntegrationOrE2eTest(f.path) && !isGenerated(f.path) && !isDoc(f.path));
  const coreLines = core.reduce((a, f) => a + f.additions + f.deletions, 0);

  if (!unitTests.length) excl.push(intTests.length ? 'integration/e2e tests only, no offline unit test' : 'no unit test changes');
  if (!core.length) excl.push('no production code changes');
  if (generated.length > 3) excl.push(`codegen-heavy PR (${generated.length} generated files)`);
  if (coreLines > 1000) excl.push(`core diff too large (${coreLines} > 1000 lines)`);

  const baseRec = {
    caseId: `k8s-${pr.number}`,
    familyId: ids.length === 1 ? `KEP-${Number(ids[0])}` : null,
    repository: 'kubernetes/kubernetes',
    temporalStratum: pr.mergedAt >= '2025-01-01' ? 'fresh-2025-2026' : 'historical-pre-2025',
    pr: {
      number: pr.number,
      url: pr.url,
      title: pr.title,
      author: pr.author?.login,
      createdAt: pr.createdAt,
      mergedAt: pr.mergedAt,
      baseCommit: pr.baseRefOid,
      resultCommit: pr.mergeCommit?.oid,
      headCommit: pr.headRefOid,
      kind: 'merge',
      changedFiles: pr.changedFiles,
      coreLines,
      unitTestFiles: unitTests.map((f) => f.path),
    },
    discovery: pr.discovery,
  };

  if (excl.length) {
    preExcluded.push({ ...baseRec, document: null, review: null, screen: 'exclude', reasons: excl });
  } else {
    prePassed.push({ ...baseRec, kepId: Number(ids[0]) });
  }
}

console.error(`[k8s] Phase 1 complete: ${prs.size} PRs -> ${prePassed.length} pre-passed, fetching reviews/comments in batches of 15`);

// Phase 2: fetch commits, reviews, and comments ONLY for pre-passed PRs in small batches
const details = {};
for (let i = 0; i < prePassed.length; i += 15) {
  const batch = prePassed.slice(i, i + 15);
  const q =
    'query{repository(owner:"kubernetes",name:"kubernetes"){' +
    batch
      .map(
        (r) =>
          `p${r.pr.number}:pullRequest(number:${r.pr.number}){commits(last:1){nodes{commit{oid committedDate}}} reviews(first:40){nodes{state author{login} submittedAt commit{oid}}} comments(last:50){nodes{author{login} createdAt body}}}`,
      )
      .join(' ') +
    '}}';
  Object.assign(details, ghJson(['api', 'graphql', '-f', `query=${q}`]).data.repository);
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

const records = [...preExcluded];
for (const item of prePassed) {
  const d = details[`p${item.pr.number}`] || {};
  const excl = [];
  const finalCommit = d.commits?.nodes?.[0]?.commit;
  const review = verifyFinalRevisionHumanReview({
    author: item.pr.author,
    finalCommitOid: finalCommit?.oid || item.pr.headCommit,
    finalCommitDate: finalCommit?.committedDate,
    reviews: d.reviews?.nodes || [],
    comments: d.comments?.nodes || [],
    requireProw: true,
  });
  if (!review.verifiedFinalRevision) excl.push('no verified independent human approval on final commit');

  // Anti-leakage: pin strictly BEFORE pr.createdAt, not pr.mergedAt.
  const revBeforeCreate = git(enhClone, 'rev-list', '-1', '--first-parent', `--before=${item.pr.createdAt}`, 'origin/master').trim();
  const revBeforeMerge = git(enhClone, 'rev-list', '-1', '--first-parent', `--before=${item.pr.mergedAt}`, 'origin/master').trim();
  const path = revBeforeCreate ? listKepsAt(revBeforeCreate).find((p) => p.split('/')[2].startsWith(`${item.kepId}-`)) : null;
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
      kep: item.kepId,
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

  const { kepId, ...rest } = item;
  records.push({
    ...rest,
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
  window: { from, to },
  totalPrs: records.length,
  prePassed: prePassed.length,
  leads: leads.length,
  distinctFamilies: new Set(leads.map((r) => r.familyId)).size,
  fresh2025_2026Leads: leads.filter((r) => r.temporalStratum === 'fresh-2025-2026').length,
  modifiedBetweenCreateAndMergeAmongLeads: leads.filter((r) => r.document?.modifiedBetweenCreateAndMerge).length,
};
writeFileSync(outPath, JSON.stringify({ summary, queries, records }, null, 2));
console.error('[k8s] summary:', JSON.stringify(summary));
