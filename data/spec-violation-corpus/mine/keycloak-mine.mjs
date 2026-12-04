// Unified anti-leakage Keycloak miner covering Route A (guide edited) and Route B (options documented
// pre-change without editing docs), with deterministic AsciiDoc `include::` resolution, >=1500-word
// threshold, <=15 changed files, unit-test preference, and strict final-revision human approval checks.
//
// Usage:
//   node keycloak-mine.mjs <keycloak-clone-path> <since YYYY-MM-DD> <until YYYY-MM-DD> <out.json>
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
  resolveAsciidocIncludes,
  parseDocumentSections,
  verifyFinalRevisionHumanReview,
} from './lib.mjs';

const [kcClone, since, until, outPath] = process.argv.slice(2);
if (!kcClone || !since || !until || !outPath) {
  console.error('Usage: node keycloak-mine.mjs <keycloak-clone> <since YYYY-MM-DD> <until YYYY-MM-DD> <out.json>');
  process.exit(1);
}

const MAINT_RE =
  /typo|\bupgrade\b|\bbump\b|\bremov(e|al)\b|deprecat|refactor|clean.?up|backport|cherry.?pick|\brevert|\bflak|\[\d+\.\d+\]|release\/|^\s*\[?docs?\b/i;

const GUIDE_RE =
  /^docs\/(guides\/.+|documentation\/(server_admin|authorization_services|server_development)\/topics\/.+)\.adoc$/;
const SKIP_GUIDE_RE = /\/(partials|templates|attributes)\b|index\.adoc$|pinned-guides|migration/;

const log = git(
  kcClone,
  'log',
  '--first-parent',
  'origin/main',
  `--since=${since}`,
  `--until=${until}`,
  '--no-renames',
  '--name-status',
  '--format=@@%H|%P|%cI|%s',
);

const pre = [];
for (const block of log.split('@@').slice(1)) {
  const [hdr, ...rest] = block.trim().split(/\r?\n/);
  const [sha, parents, date, ...subjParts] = hdr.split('|');
  const subject = subjParts.join('|');
  const parentList = parents.trim().split(' ').filter(Boolean);
  if (parentList.length !== 1) continue;
  const prMatch = subject.match(/\(#(\d+)\)\s*$/);
  if (!prMatch) continue;
  if (MAINT_RE.test(subject)) continue;

  const files = rest
    .filter(Boolean)
    .map((l) => {
      const [st, p] = l.split('\t');
      return { st, p };
    })
    .filter((f) => f.p);

  if (files.length > 15) continue;

  const unitTests = files.filter((f) => isUnitTest(f.p));
  const intTests = files.filter((f) => isIntegrationOrE2eTest(f.p));
  const code = files.filter(
    (f) =>
      !isUnitTest(f.p) &&
      !isIntegrationOrE2eTest(f.p) &&
      !isDoc(f.p) &&
      !isGenerated(f.p) &&
      /\.(java|ts|tsx|js|ftl|properties)$/.test(f.p) &&
      !/\/(messages|l10n|i18n)\//.test(f.p),
  );
  if (!code.length || !unitTests.length) continue;

  const editedGuides = files
    .filter((f) => f.st === 'M' && GUIDE_RE.test(f.p) && !SKIP_GUIDE_RE.test(f.p))
    .map((f) => f.p);

  const route = editedGuides.length
    ? 'A:existing-guide-modified'
    : !files.some((f) => /^docs\//.test(f.p)) && code.some((f) => /^(quarkus|operator|services|server-spi)/.test(f.p))
      ? 'B:pre-documented-option'
      : null;

  if (!route) continue;
  pre.push({
    pr: Number(prMatch[1]),
    sha,
    parent: parentList[0],
    date,
    subject,
    route,
    editedGuides,
    codeFiles: code.map((f) => f.p),
    unitTestFiles: unitTests.map((f) => f.p),
    integrationTestFiles: intTests.map((f) => f.p),
    changedFiles: files.length,
  });
}

console.error(`[kc] prefiltered commits: ${pre.length}`);

// Resolve pinned guide(s) at squash parent with AsciiDoc includes expanded.
const guideListCache = new Map();
const allGuidesAt = (rev) => {
  if (!guideListCache.has(rev)) {
    guideListCache.set(
      rev,
      git(kcClone, 'ls-tree', '-r', '--name-only', rev, 'docs/guides')
        .split(/\r?\n/)
        .filter((p) => /\.adoc$/.test(p) && !SKIP_GUIDE_RE.test(p)),
    );
  }
  return guideListCache.get(rev);
};

const resolvedPre = [];
for (const c of pre) {
  let candidateGuides = c.editedGuides;
  let linkedOptions = [];
  if (c.route === 'B:pre-documented-option') {
    let diff = '';
    try {
      diff = git(kcClone, 'show', '--format=', '-U0', c.sha, '--', ...c.codeFiles, ...c.unitTestFiles);
    } catch {
      continue;
    }
    const opts = [
      ...new Set(
        [...diff.matchAll(/(?:^[+-].*?)(?:--|"|kc\.)([a-z][a-z0-9]+(?:-[a-z0-9]+){1,5})\b/gm)].map((m) => m[1]),
      ),
    ].filter((o) => o.length > 6 && !/^(no-|non-|use-|ad-hoc|built-in|http-only|http-enabled|start-dev)/.test(o));
    if (!opts.length) continue;
    let grep = '';
    try {
      grep = git(kcClone, 'grep', '-l', '-F', ...opts.flatMap((o) => ['-e', o]), c.parent, '--', 'docs/guides');
    } catch {
      continue;
    }
    const hits = grep
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => l.replace(`${c.parent}:`, ''))
      .filter((p) => allGuidesAt(c.parent).includes(p));
    if (!hits.length) continue;
    // Rank by number of distinct matched options (not by raw file length).
    const scored = hits
      .map((p) => {
        const expanded = resolveAsciidocIncludes(kcClone, c.parent, p);
        const matched = opts.filter((o) => expanded.text.includes(o));
        return { p, matched };
      })
      .sort((a, b) => b.matched.length - a.matched.length);
    candidateGuides = [scored[0].p];
    linkedOptions = scored[0].matched;
  }

  // Note: for multi-guide Route A PRs, retain ALL modified guides so human review selects the true binding guide
  // rather than blindly picking by word count.
  const docs = candidateGuides.map((p) => {
    const expanded = resolveAsciidocIncludes(kcClone, c.parent, p);
    const parsed = parseDocumentSections(expanded.text, 'adoc');
    return {
      repository: 'keycloak/keycloak',
      path: p,
      kind: 'adoc',
      pinnedCommit: c.parent,
      pinnedBefore: 'squash.parent',
      url: `https://github.com/keycloak/keycloak/blob/${c.parent}/${p}`,
      sha256: createHash('sha256').update(expanded.text).digest('hex'),
      sourceLines: parsed.sourceLines,
      words: parsed.words,
      substantiveSections: parsed.substantiveSections,
      topLevelSections: parsed.topLevelSections,
      largestSectionShare: parsed.largestSectionShare,
      includesResolved: true,
      includedPaths: expanded.includedPaths,
    };
  });

  const eligibleDocs = docs.filter((d) => d.words >= 1500 && d.substantiveSections >= 6 && d.topLevelSections >= 3);
  if (!eligibleDocs.length) continue;

  resolvedPre.push({ ...c, linkedOptions, primaryDoc: eligibleDocs[0], allEligibleDocs: eligibleDocs });
}

console.error(`[kc] doc-eligible commits: ${resolvedPre.length}`);

// Fetch GitHub PR metadata & verify final-revision independent human approval.
const meta = {};
for (let i = 0; i < resolvedPre.length; i += 35) {
  const part = resolvedPre.slice(i, i + 35);
  const q =
    'query{repository(owner:"keycloak",name:"keycloak"){' +
    part
      .map(
        (c) =>
          `p${c.pr}:issueOrPullRequest(number:${c.pr}){... on PullRequest{number title url merged createdAt mergedAt author{login} baseRefName additions deletions changedFiles reviews(first:50){nodes{state author{login} submittedAt commit{oid}}} commits(last:1){nodes{commit{oid committedDate}}}}}`,
      )
      .join(' ') +
    '}}';
  Object.assign(meta, ghJson(['api', 'graphql', '-f', `query=${q}`]).data.repository);
}

const records = [];
for (const c of resolvedPre) {
  const m = meta[`p${c.pr}`];
  if (!m?.number) continue;
  const excl = [];
  if (!m.merged || m.baseRefName !== 'main') excl.push('not merged to main');
  if (m.changedFiles > 15) excl.push(`too many changed files (${m.changedFiles} > 15)`);
  if (m.additions + m.deletions > 1500) excl.push(`diff too large (${m.additions + m.deletions} > 1500)`);

  const finalCommit = m.commits?.nodes?.[0]?.commit;
  const review = verifyFinalRevisionHumanReview({
    author: m.author?.login,
    finalCommitOid: finalCommit?.oid,
    finalCommitDate: finalCommit?.committedDate,
    reviews: m.reviews?.nodes || [],
    requireProw: false,
  });
  if (!review.verifiedFinalRevision) excl.push('no verified independent human approval on final commit');

  records.push({
    caseId: `kc-${c.pr}`,
    familyId: c.primaryDoc.path,
    repository: 'keycloak/keycloak',
    route: c.route,
    temporalStratum: m.mergedAt >= '2025-01-01' ? 'fresh-2025-2026' : 'historical-pre-2025',
    pr: {
      number: c.pr,
      url: m.url,
      title: m.title,
      author: m.author?.login,
      createdAt: m.createdAt,
      mergedAt: m.mergedAt,
      baseCommit: c.parent,
      resultCommit: c.sha,
      kind: 'squash',
      changedFiles: m.changedFiles,
      coreLines: m.additions + m.deletions,
      unitTestFiles: c.unitTestFiles,
    },
    linkedOptions: c.linkedOptions,
    document: c.primaryDoc,
    alternateDocuments: c.allEligibleDocs.slice(1).map((d) => d.path),
    review,
    screen: excl.length ? 'exclude' : 'lead',
    reasons: excl,
  });
}

mkdirSync(dirname(outPath), { recursive: true });
const leads = records.filter((r) => r.screen === 'lead');
const summary = {
  retrieved: new Date().toISOString(),
  window: { since, until },
  prefiltered: pre.length,
  docEligible: resolvedPre.length,
  leads: leads.length,
  distinctFamilies: new Set(leads.map((r) => r.familyId)).size,
  fresh2025_2026Leads: leads.filter((r) => r.temporalStratum === 'fresh-2025-2026').length,
  byRoute: leads.reduce((a, r) => ((a[r.route] = (a[r.route] || 0) + 1), a), {}),
};
writeFileSync(outPath, JSON.stringify({ summary, records }, null, 2));
console.error('[kc] summary:', JSON.stringify(summary));
