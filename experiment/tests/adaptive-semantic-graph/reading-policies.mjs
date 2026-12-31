// Suite P6: raw Markdown reading versus `smd graph` context on the real docs corpus,
// plus a same-version ablation of the inferred-link cap on the KEP corpus.
//
// Question P6 answers: when an agent works on a section that links to other files, what does it
// receive if it reads raw Markdown files, and what does it receive from `smd graph query --context`?
// Everything is offline and deterministic. No model is called and no task success is measured.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  RESEARCH_ROOT,
  benchmarkSingleCorpus,
  blankHumanOnlyLines,
  copyMarkdownTree,
  resolvePinnedProductDocs,
  round4,
  runSmdCli,
  withTempDir,
} from './benchmarks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPLICIT_EDGE_TYPES = ['REFERENCES', 'DEPENDS_ON', 'APPLIES_TO', 'INCLUDES', 'VERIFIES', 'SUPPORTS'];
const MIN_PROBE_CHARS = 25;

/**
 * Graph call variants. The two defaults differ in smd 9.0.0: the MCP `graph` tool applies 2 hops,
 * 8 results and a 2,000-token limit, while the CLI applies 2 hops, 10 results and no token limit
 * unless `--max-tokens` is given (`maxTokens: null` here). The `budget*` variants follow direct
 * links only (1 hop), allow 25 results, and raise the token limit step by step. Each is run with
 * the query given as the section's identifier and as free text (the section's title and the first
 * 280 characters of its body, as in P5).
 */
export const GRAPH_VARIANTS = [
  { key: 'idMcpDefault', form: 'id', hops: 2, topK: 8, maxTokens: 2000 },
  { key: 'textMcpDefault', form: 'text', hops: 2, topK: 8, maxTokens: 2000 },
  { key: 'idCliDefault', form: 'id', hops: 2, topK: 10, maxTokens: null },
  { key: 'textCliDefault', form: 'text', hops: 2, topK: 10, maxTokens: null },
  { key: 'idBudget8k', form: 'id', hops: 1, topK: 25, maxTokens: 8000 },
  { key: 'idBudget32k', form: 'id', hops: 1, topK: 25, maxTokens: 32000 },
  { key: 'textBudget32k', form: 'text', hops: 1, topK: 25, maxTokens: 32000 },
  { key: 'idBudget128k', form: 'id', hops: 1, topK: 25, maxTokens: 128000 },
];

/** Token estimate used for every policy alike: one token per four characters. */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

function mean(values) {
  return values.length ? round4(values.reduce((a, b) => a + b, 0) / values.length) : 0;
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return round4(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}

function ratio(num, den) {
  return den > 0 ? round4(num / den) : null;
}

/**
 * Lines of a raw file that agents must not see. A line counts as hidden only when the harness's
 * line-for-line blanking removes it AND it is absent from the text the product stored as
 * agent-visible for that file, so a marker shown inside a code example is not counted.
 */
function hiddenLinesOf(raw, visibleTextOfFile) {
  const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
  const blanked = blankHumanOnlyLines(raw).split('\n');
  const hidden = [];
  for (let i = 0; i < rawLines.length; i++) {
    const t = rawLines[i].trim();
    if (!t || (blanked[i] ?? '').trim() !== '') continue;
    if (visibleTextOfFile.includes(t)) continue;
    hidden.push(rawLines[i]);
  }
  return hidden;
}

function loadGraph(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const nodes = db
      .prepare(
        'SELECT node_id, file_path, heading_level, heading_title, body_text, start_line, end_line FROM nodes ORDER BY node_id',
      )
      .all()
      .map((n) => ({
        nodeId: String(n.node_id),
        filePath: String(n.file_path),
        level: Number(n.heading_level),
        title: String(n.heading_title ?? ''),
        body: String(n.body_text ?? ''),
        startLine: Number(n.start_line),
        endLine: Number(n.end_line),
      }));
    const placeholders = EXPLICIT_EDGE_TYPES.map(() => '?').join(', ');
    const edges = db
      .prepare(`SELECT source_id, target_id, edge_type FROM edges WHERE edge_type IN (${placeholders})`)
      .all(...EXPLICIT_EDGE_TYPES)
      .map((e) => ({ sourceId: String(e.source_id), targetId: String(e.target_id), edgeType: String(e.edge_type) }));
    return { nodes, edges };
  } finally {
    db.close();
  }
}

function queryGraphContext(smdCli, root, query, variant) {
  const res = runSmdCli(
    smdCli,
    [
      'graph', 'query', query, '--dir', root, '--hops', String(variant.hops), '--top-k', String(variant.topK), '--context',
      ...(variant.maxTokens == null ? [] : ['--max-tokens', String(variant.maxTokens)]),
      '--json',
    ],
    root,
  );
  if (res.status !== 0) throw new Error(`graph query failed for ${query.slice(0, 60)}: ${res.stderr.slice(0, 300)}`);
  const json = JSON.parse(res.stdout);
  const text = String(json.text ?? '');
  const returned = new Set((json.sections ?? []).map((s) => String(s.nodeId)));
  const omitted = new Set();
  for (const m of text.matchAll(/\[graph section omitted \(budget\): (\S+) L\d+-L\d+/g)) omitted.add(m[1]);
  return {
    text,
    toolTokens: Number(json.tokens ?? 0),
    returned: (id) => returned.has(id),
    delivered: (id) => returned.has(id) && !omitted.has(id),
    carriedRules: Array.isArray(json.carriedRules) ? json.carriedRules.length : 0,
  };
}

function newGraphCounters() {
  return { tokens: [], leakedProbeLines: 0, sourceDelivered: 0, sectionRanked: 0, sectionDelivered: 0, documentRanked: 0, documentDelivered: 0, allTargetsDelivered: 0 };
}

function newGroup(variants) {
  return {
    queries: 0,
    sectionTargets: 0,
    documentTargets: 0,
    linkedContentTokens: [],
    raw: { ownFile: { tokens: [], hidden: [] }, followLinks: { tokens: [], hidden: [] }, wholeTree: { tokens: [], hidden: [] } },
    graph: Object.fromEntries(variants.map((v) => [v.key, newGraphCounters()])),
  };
}

function summarizeGroup(group, variants) {
  const rawRow = (p, share) => ({
    meanTokens: mean(p.tokens),
    medianTokens: median(p.tokens),
    meanHiddenTokensExposed: mean(p.hidden),
    shareOfLinkedTargetsRead: share,
  });
  const followMean = mean(group.raw.followLinks.tokens);
  return {
    queries: group.queries,
    sectionLevelTargets: group.sectionTargets,
    documentLevelTargets: group.documentTargets,
    meanTokensOfLinkedContentItself: mean(group.linkedContentTokens),
    rawReading: {
      ownFile: rawRow(group.raw.ownFile, 0),
      followLinks: rawRow(group.raw.followLinks, 1),
      wholeTree: rawRow(group.raw.wholeTree, 1),
    },
    smdGraphContext: Object.fromEntries(
      variants.map((v) => {
        const g = group.graph[v.key];
        return [
          v.key,
          {
            queryForm: v.form,
            hops: v.hops,
            topK: v.topK,
            maxTokens: v.maxTokens,
            meanTokens: mean(g.tokens),
            medianTokens: median(g.tokens),
            tokensRelativeToFollowLinks: ratio(mean(g.tokens), followMean),
            hiddenProbeLinesFoundInOutput: g.leakedProbeLines,
            sourceSectionDeliveredShare: ratio(g.sourceDelivered, group.queries),
            sectionLevelTargetsRankedShare: ratio(g.sectionRanked, group.sectionTargets),
            sectionLevelTargetsDeliveredShare: ratio(g.sectionDelivered, group.sectionTargets),
            documentLevelTargetsRankedShare: ratio(g.documentRanked, group.documentTargets),
            documentLevelTargetsDeliveredShare: ratio(g.documentDelivered, group.documentTargets),
            queriesWithAllTargetsDeliveredShare: ratio(g.allTargetsDelivered, group.queries),
          },
        ];
      }),
    ),
  };
}

/**
 * Part A: reading policies on the documentation that ships with the pinned product version.
 * One query per section that has at least one author-written link into another file.
 */
export async function runSuiteP6ReadingPolicies(smdCli, options = {}) {
  const maxQueries = options.maxQueries ?? null;
  const variants = options.variants ?? GRAPH_VARIANTS;
  const docsDir = resolvePinnedProductDocs();
  if (!docsDir || !existsSync(docsDir)) throw new Error('Pinned docs/ directory not found for Suite P6');

  return withTempDir('smd-p6-docs-', async (root) => {
    copyMarkdownTree(docsDir, root);
    const init = runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json'], root);
    if (init.status !== 0) throw new Error(`P6 init failed: ${init.stderr}`);
    const { nodes, edges } = loadGraph(path.join(root, '.semantic-md', 'graph.db'));
    const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));

    // Raw files, the product's agent-visible text per file, and the hidden lines of each file.
    const filePaths = [...new Set(nodes.map((n) => n.filePath))].sort();
    const rawByFile = new Map(filePaths.map((f) => [f, readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n')]));
    const blankedLinesByFile = new Map(filePaths.map((f) => [f, blankHumanOnlyLines(rawByFile.get(f)).split('\n')]));
    const visibleByFile = new Map(filePaths.map((f) => [f, '']));
    for (const n of nodes) visibleByFile.set(n.filePath, `${visibleByFile.get(n.filePath)}\n${n.title}\n${n.body}`);
    const allVisible = [...visibleByFile.values()].join('\n');
    const hiddenByFile = new Map(filePaths.map((f) => [f, hiddenLinesOf(rawByFile.get(f), visibleByFile.get(f))]));
    const hiddenTokensByFile = new Map(filePaths.map((f) => [f, estimateTokens(hiddenByFile.get(f).join('\n'))]));
    // Probes for leak detection: hidden lines long enough to be distinctive and absent from all visible text.
    const leakProbes = [
      ...new Set(
        [...hiddenByFile.values()]
          .flat()
          .map((l) => l.trim())
          .filter((l) => l.length >= MIN_PROBE_CHARS && !allVisible.includes(l)),
      ),
    ];

    // Queries: every section with an author-written link into another file.
    const targetsBySource = new Map();
    for (const e of edges) {
      const s = nodeById.get(e.sourceId);
      const t = nodeById.get(e.targetId);
      if (!s || !t || s.filePath === t.filePath) continue;
      if (!targetsBySource.has(e.sourceId)) targetsBySource.set(e.sourceId, new Set());
      targetsBySource.get(e.sourceId).add(e.targetId);
    }
    const sources = [...targetsBySource.keys()].sort();
    const selected = maxQueries ? sources.slice(0, maxQueries) : sources;
    const wholeTreeTokens = estimateTokens(filePaths.map((f) => rawByFile.get(f)).join('\n'));
    const wholeTreeHidden = filePaths.reduce((a, f) => a + hiddenTokensByFile.get(f), 0);

    // Tokens of the linked content itself: the agent-visible lines of the source section and of each
    // linked target, each over its full line range (a section includes its subsections; a link to a
    // whole file covers the whole file). Overlapping ranges are counted once.
    const linkedContentTokens = (sectionsNeeded) => {
      const linesByFile = new Map();
      for (const n of sectionsNeeded) {
        if (!linesByFile.has(n.filePath)) linesByFile.set(n.filePath, new Set());
        const set = linesByFile.get(n.filePath);
        for (let l = n.startLine; l <= n.endLine; l++) set.add(l);
      }
      let chars = 0;
      for (const [f, set] of linesByFile) {
        const lines = blankedLinesByFile.get(f);
        for (const l of set) chars += (lines[l - 1] ?? '').length + 1;
      }
      return Math.ceil(chars / 4);
    };

    const all = newGroup(variants);
    const sectionOnly = newGroup(variants); // queries whose linked targets are all sections, none a whole file

    for (const sourceId of selected) {
      const source = nodeById.get(sourceId);
      const targets = [...targetsBySource.get(sourceId)].map((id) => nodeById.get(id));
      const targetFiles = [...new Set(targets.map((t) => t.filePath))];
      const sectionLevel = targets.filter((t) => t.level > 0);
      const documentLevel = targets.filter((t) => t.level === 0);
      const groups = documentLevel.length === 0 ? [all, sectionOnly] : [all];
      const linkedFiles = [source.filePath, ...targetFiles];
      const own = { tokens: estimateTokens(rawByFile.get(source.filePath)), hidden: hiddenTokensByFile.get(source.filePath) };
      const follow = {
        tokens: estimateTokens(linkedFiles.map((f) => rawByFile.get(f)).join('\n')),
        hidden: linkedFiles.reduce((a, f) => a + hiddenTokensByFile.get(f), 0),
      };
      const content = linkedContentTokens([source, ...targets]);
      for (const g of groups) {
        g.queries++;
        g.sectionTargets += sectionLevel.length;
        g.documentTargets += documentLevel.length;
        g.linkedContentTokens.push(content);
        g.raw.ownFile.tokens.push(own.tokens);
        g.raw.ownFile.hidden.push(own.hidden);
        g.raw.followLinks.tokens.push(follow.tokens);
        g.raw.followLinks.hidden.push(follow.hidden);
        g.raw.wholeTree.tokens.push(wholeTreeTokens);
        g.raw.wholeTree.hidden.push(wholeTreeHidden);
      }

      const freeText = `${source.title} ${source.body.slice(0, 280)}`.replace(/\s+/g, ' ').trim();
      for (const v of variants) {
        const out = queryGraphContext(smdCli, root, v.form === 'id' ? sourceId : freeText, v);
        const leaked = leakProbes.filter((p) => out.text.includes(p)).length;
        const secRanked = sectionLevel.filter((t) => out.returned(t.nodeId)).length;
        const secDelivered = sectionLevel.filter((t) => out.delivered(t.nodeId)).length;
        const docRanked = documentLevel.filter((t) => out.returned(t.nodeId)).length;
        const docDelivered = documentLevel.filter((t) => out.delivered(t.nodeId)).length;
        for (const g of groups) {
          const c = g.graph[v.key];
          c.tokens.push(estimateTokens(out.text));
          c.leakedProbeLines += leaked;
          if (out.delivered(sourceId)) c.sourceDelivered++;
          c.sectionRanked += secRanked;
          c.sectionDelivered += secDelivered;
          c.documentRanked += docRanked;
          c.documentDelivered += docDelivered;
          if (secDelivered + docDelivered === targets.length) c.allTargetsDelivered++;
        }
      }
    }

    return {
      corpus: 'docs/ of the pinned product version',
      tokenEstimate: 'ceil(characters / 4), applied to the delivered text of every policy',
      files: filePaths.length,
      sections: nodes.length,
      crossFileLinks: all.sectionTargets + all.documentTargets,
      hiddenText: {
        filesWithHiddenLines: filePaths.filter((f) => hiddenByFile.get(f).length > 0).length,
        hiddenLines: [...hiddenByFile.values()].reduce((a, l) => a + l.length, 0),
        hiddenTokensInWholeTree: wholeTreeHidden,
        leakProbeLines: leakProbes.length,
      },
      definitions: {
        ownFile: 'read the raw file that contains the source section',
        followLinks: 'read the raw source file and every raw file the source section links to',
        wholeTree: 'read every raw file in the corpus',
        ranked: 'the linked target is among the results the graph returned',
        delivered:
          'the linked target is among the results and its body was not replaced by a budget omission notice; ' +
          'a section is rendered over its full line range, so a delivered whole-file target means the whole file arrived in the agent view',
        rawShares:
          'for raw reading the share of linked targets read follows from the policy: none for ownFile, all for the other two',
      },
      allQueries: summarizeGroup(all, variants),
      queriesLinkingOnlyToSections: summarizeGroup(sectionOnly, variants),
    };
  });
}

/**
 * Part B: a rule that points at a section from a file the section does not link to.
 * Uses the four-file example workspace. One case, reported as an illustration, not a statistic.
 */
export async function runReverseRuleIllustration(smdCli) {
  const exampleDir = path.join(__dirname, 'example');
  if (!existsSync(exampleDir)) return null;
  return withTempDir('smd-p6-example-', async (root) => {
    copyMarkdownTree(exampleDir, root);
    const init = runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json'], root);
    if (init.status !== 0) throw new Error(`P6 example init failed: ${init.stderr}`);
    const files = readdirSync(root).filter((f) => f.endsWith('.smd')).sort();
    const raw = new Map(files.map((f) => [f, readFileSync(path.join(root, f), 'utf8')]));
    const ruleText = 'MUST validate JWT audience claim on every request.';
    const target = 'service.smd#endpoint';
    const ownFile = raw.get('service.smd');
    // service.smd contains no link, so following its links reads nothing more.
    const followLinks = ownFile;
    const wholeTree = files.map((f) => raw.get(f)).join('\n');
    const variant = { key: 'mcpDefault', hops: 2, topK: 8, maxTokens: 2000 };
    const byId = queryGraphContext(smdCli, root, target, variant);
    const byText = queryGraphContext(smdCli, root, 'Login Endpoint', variant);
    const row = (text) => ({ tokens: estimateTokens(text), ruleDelivered: text.includes(ruleText) });
    return {
      workspace: 'experiment/tests/adaptive-semantic-graph/example (4 files)',
      targetSection: target,
      rule: 'C-POL-1 in policy.smd, applies-to service.smd#endpoint',
      ownFile: row(ownFile),
      followLinks: row(followLinks),
      wholeTree: row(wholeTree),
      smdGraphQueryBySectionId: { query: target, ...row(byId.text), carriedRules: byId.carriedRules },
      smdGraphQueryByText: { query: 'Login Endpoint', ...row(byText.text), carriedRules: byText.carriedRules },
    };
  });
}

/**
 * Part C: the inferred-link cap switched on and off in the same product version, on the KEP corpus.
 * Both rows use the P2 routine `benchmarkSingleCorpus`, so every column is measured the same way.
 */
export async function runCapAblationOnKeps(smdCli, options = {}) {
  const queryCount = options.queryCount ?? 50;
  const caps = options.caps ?? [24, 10000];
  const casesRoot = path.join(RESEARCH_ROOT, 'data', 'spec-violation-corpus', 'cases');
  if (!existsSync(casesRoot)) return null;
  const staging = mkdtempSync(path.join(os.tmpdir(), 'smd-keps-stage-'));
  try {
    mkdirSync(path.join(staging, 'keps'), { recursive: true });
    let files = 0;
    for (const d of readdirSync(casesRoot).sort()) {
      const specPath = path.join(casesRoot, d, 'public', 'spec.md');
      if (existsSync(specPath)) {
        copyFileSync(specPath, path.join(staging, 'keps', `${d}.md`));
        files++;
      }
    }
    if (!files) return null;
    const rows = [];
    for (const cap of caps) {
      console.log(`[reading-policies]   KEP corpus with maxInferredEdgesPerNode=${cap} ...`);
      rows.push(
        benchmarkSingleCorpus(smdCli, `r2-k8s-keps-M${cap}`, staging, {
          queryCount,
          graphConfig: { maxInferredEdgesPerNode: cap },
        }),
      );
    }
    return { corpus: 'r2-k8s-keps', files, rows };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
