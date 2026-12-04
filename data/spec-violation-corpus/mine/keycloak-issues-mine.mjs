// Keycloak Route C anti-leakage miner: closed, completed `kind/bug` issues whose body cites
// keycloak.org documentation, resolved to the closing PR's squash parent on `main`.
// Applies identical study gates as Routes A/B:
//   - AsciiDoc `include::` expanded deterministically
//   - >= 1,500 words, >= 6 substantive sections, >= 3 top-level sections
//   - <= 15 changed files, <= 1,500 total diff lines, offline unit tests required
//   - Verified independent human approval on final PR commit SHA
//
// Usage:
//   node keycloak-issues-mine.mjs <keycloak-clone> <exclude-screen.json> <out.json>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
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

const [kcClone, exclJson, outPath] = process.argv.slice(2);
if (!kcClone || !outPath) {
  console.error('Usage: node keycloak-issues-mine.mjs <keycloak-clone> <exclude-screen.json|none> <out.json>');
  process.exit(1);
}

const skipPrs = new Set();
if (exclJson && exclJson !== 'none') {
  for (const r of JSON.parse(readFileSync(exclJson, 'utf8')).records || []) {
    if (r.pr?.number) skipPrs.add(r.pr.number);
  }
}

const SEARCH_Q = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:50,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on Issue{
  number title url closedAt body labels(first:20){nodes{name}}
  timelineItems(itemTypes:[CLOSED_EVENT],last:3){nodes{... on ClosedEvent{closer{__typename
    ... on PullRequest{number merged mergedAt baseRefName mergeCommit{oid}}
    ... on Commit{oid associatedPullRequests(first:3){nodes{number merged baseRefName mergeCommit{oid}}}}
  }}}}
}}}}`;

const BASE_Q = 'repo:keycloak/keycloak is:issue is:closed reason:completed label:kind/bug';
const TERMS = [
  'www.keycloak.org in:body',
  'server_admin in:body',
  'securing_apps in:body',
  'keycloak.org/server in:body',
  'keycloak.org/docs in:body',
];
const WINDOWS = [
  ['2022-01-01', '2023-12-31'],
  ['2024-01-01', '2024-12-31'],
  ['2025-01-01', '2026-11-28'],
];

const queries = [];
const issues = new Map();
for (const term of TERMS) {
  for (const [start, end] of WINDOWS) {
    const q = `${BASE_Q} closed:${start}..${end} ${term}`;
    let after = null;
    let returned = 0;
    let total = 0;
    do {
      const args = ['api', 'graphql', '-f', `query=${SEARCH_Q}`, '-f', `q=${q}`];
      if (after) args.push('-f', `after=${after}`);
      const res = ghJson(args).data.search;
      total = res.issueCount;
      for (const issue of res.nodes) {
        if (!issue?.number) continue;
        returned++;
        issues.set(issue.number, issue);
      }
      after = res.pageInfo.hasNextPage ? res.pageInfo.endCursor : null;
    } while (after);
    queries.push({ query: q, issueCount: total, returned });
    console.error(`[kc-route-c] ${q} -> ${returned}/${total}`);
  }
}

const URL_RE = /https?:\/\/(?:www\.)?keycloak\.org\/([^\s)\]>"'`]+)/g;
function extractDocRefs(body) {
  const refs = [];
  for (const m of (body || '').matchAll(URL_RE)) {
    const u = m[1].replace(/[.,;:]+$/, '');
    let g = u.match(/^(server|securing-apps|operator|high-availability|observability|ui-customization)\/([a-z0-9-]+)/i);
    if (g) {
      refs.push({ url: m[0], kind: 'guide', dir: g[1], name: g[2] });
      continue;
    }
    g = u.match(/^docs\/[^/]+\/(server_admin|authorization_services|server_development|securing_apps)\//i);
    if (g) {
      refs.push({ url: m[0], kind: 'book', book: g[1], anchor: (u.split('#')[1] || '').trim() || null });
    }
  }
  return refs;
}

function resolveRefAt(ref, rev) {
  if (ref.kind === 'guide') {
    for (const p of [`docs/guides/${ref.dir}/${ref.name}.adoc`, `docs/guides/src/main/${ref.dir}/${ref.name}.adoc`]) {
      try {
        git(kcClone, 'cat-file', '-e', `${rev}:${p}`);
        return p;
      } catch {}
    }
    return null;
  }
  if (!ref.anchor) return null;
  const a = ref.anchor.replace(/^_/, '');
  for (const pat of [`[[_${a}]]`, `[[${a}]]`, `[id="_${a}"`, `[id="${a}"`]) {
    try {
      const hit = git(kcClone, 'grep', '-l', '-F', pat, rev, '--', `docs/documentation/${ref.book}`)
        .split(/\r?\n/)
        .filter(Boolean)[0];
      if (hit) return hit.replace(`${rev}:`, '');
    } catch {}
  }
  return null;
}

// Build PR -> first-parent squash commit lookup on origin/main
const prCommit = new Map();
const firstParent = new Map();
for (const l of git(kcClone, 'log', '--first-parent', 'origin/main', '--since=2021-06-01', '--format=%H %P|%s').split(/\r?\n/)) {
  const m = l.match(/^(\w+) (\w+)[^|]*\|(.*)$/);
  if (!m) continue;
  firstParent.set(m[1], m[2]);
  const n = m[3].match(/\(#(\d+)\)\s*$/);
  if (n) prCommit.set(Number(n[1]), { sha: m[1], parent: m[2] });
}
const findCommit = (pr) =>
  prCommit.get(pr.number) ||
  (pr.mergeCommit && firstParent.has(pr.mergeCommit.oid)
    ? { sha: pr.mergeCommit.oid, parent: firstParent.get(pr.mergeCommit.oid) }
    : null);

const preLeads = [];
const seenPrs = new Set();
for (const issue of issues.values()) {
  const pr = issue.timelineItems.nodes
    .map((n) => n.closer)
    .flatMap((c) => (!c ? [] : c.__typename === 'PullRequest' ? [c] : c.__typename === 'Commit' ? c.associatedPullRequests.nodes : []))
    .filter((c) => c.merged && c.baseRefName === 'main')
    .pop();
  if (!pr || skipPrs.has(pr.number) || seenPrs.has(pr.number)) continue;

  const refs = extractDocRefs(issue.body);
  if (!refs.length) continue;

  const commit = findCommit(pr);
  if (!commit) continue;

  const files = git(kcClone, 'show', '--format=', '--name-only', '--no-renames', commit.sha).split(/\r?\n/).filter(Boolean);
  if (files.length > 15) continue;

  const unitTests = files.filter((f) => isUnitTest(f));
  const code = files.filter(
    (f) =>
      !isUnitTest(f) &&
      !isIntegrationOrE2eTest(f) &&
      !isDoc(f) &&
      !isGenerated(f) &&
      /\.(java|ts|tsx|js|ftl|properties)$/.test(f),
  );
  if (!code.length || !unitTests.length) continue;

  let doc = null;
  for (const r of refs) {
    const p = resolveRefAt(r, commit.parent);
    if (!p) continue;
    const expanded = resolveAsciidocIncludes(kcClone, commit.parent, p);
    const parsed = parseDocumentSections(expanded.text, 'adoc');
    if (parsed.words < 1500 || parsed.substantiveSections < 6 || parsed.topLevelSections < 3) continue;
    doc = {
      repository: 'keycloak/keycloak',
      path: p,
      kind: 'adoc',
      citedUrl: r.url,
      pinnedCommit: commit.parent,
      pinnedBefore: 'squash.parent',
      url: `https://github.com/keycloak/keycloak/blob/${commit.parent}/${p}`,
      sha256: createHash('sha256').update(expanded.text).digest('hex'),
      sourceLines: parsed.sourceLines,
      words: parsed.words,
      substantiveSections: parsed.substantiveSections,
      topLevelSections: parsed.topLevelSections,
      largestSectionShare: parsed.largestSectionShare,
      includesResolved: true,
      includedPaths: expanded.includedPaths,
    };
    break;
  }
  if (!doc) continue;

  seenPrs.add(pr.number);
  preLeads.push({
    issue: issue.number,
    issueUrl: issue.url,
    issueTitle: issue.title,
    prNumber: pr.number,
    sha: commit.sha,
    parent: commit.parent,
    changedFiles: files.length,
    unitTestFiles: unitTests,
    prEditsDoc: files.includes(doc.path),
    doc,
  });
}

console.error(`[kc-route-c] pre-leads passing doc+file gates: ${preLeads.length}`);

const meta = {};
for (let i = 0; i < preLeads.length; i += 35) {
  const part = preLeads.slice(i, i + 35);
  const q =
    'query{repository(owner:"keycloak",name:"keycloak"){' +
    part
      .map(
        (c) =>
          `p${c.prNumber}:pullRequest(number:${c.prNumber}){number title url merged createdAt mergedAt author{login} baseRefName additions deletions changedFiles reviews(first:50){nodes{state author{login} submittedAt commit{oid}}} commits(last:1){nodes{commit{oid committedDate}}}}`,
      )
      .join(' ') +
    '}}';
  Object.assign(meta, ghJson(['api', 'graphql', '-f', `query=${q}`]).data.repository);
}

const records = [];
for (const c of preLeads) {
  const m = meta[`p${c.prNumber}`];
  if (!m?.number) continue;
  const excl = [];
  if (!m.merged || m.baseRefName !== 'main') excl.push('not merged to main');
  if (m.changedFiles > 15) excl.push(`too many changed files (${m.changedFiles} > 15)`);
  if (m.additions + m.deletions > 1500) excl.push(`diff too large (${m.additions + m.deletions} > 1500)`);
  if (/backport|cherry.?pick|\brevert|\[\d+\.\d+\]/i.test(m.title)) excl.push('backport or revert');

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
    caseId: `kc-${c.prNumber}`,
    familyId: c.doc.path,
    repository: 'keycloak/keycloak',
    route: 'C:bug-report-cites-doc',
    issue: { number: c.issue, url: c.issueUrl, title: c.issueTitle },
    temporalStratum: m.mergedAt >= '2025-01-01' ? 'fresh-2025-2026' : 'historical-pre-2025',
    pr: {
      number: c.prNumber,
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
    prEditsDocument: c.prEditsDoc,
    document: c.doc,
    review,
    screen: excl.length ? 'exclude' : 'lead',
    reasons: excl,
  });
}

mkdirSync(dirname(outPath), { recursive: true });
const leads = records.filter((r) => r.screen === 'lead');
const summary = {
  retrieved: new Date().toISOString(),
  issuesScanned: issues.size,
  preLeads: preLeads.length,
  leads: leads.length,
  distinctFamilies: new Set(leads.map((r) => r.familyId)).size,
  fresh2025_2026Leads: leads.filter((r) => r.temporalStratum === 'fresh-2025-2026').length,
};
writeFileSync(outPath, JSON.stringify({ summary, queries, records }, null, 2));
console.error('[kc-route-c] summary:', JSON.stringify(summary));
