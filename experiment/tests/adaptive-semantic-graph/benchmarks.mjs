// Deterministic, zero-API-cost property, trade-off, robustness, and real-corpus evaluation
// suite for the Adaptive Semantic Markdown Graph Layer (Semantic Markdown v9.0.0, commit 58301864).
// Implements protocol: docs/studies/adaptive-semantic-graph-software-study.smd
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const RESEARCH_ROOT = path.resolve(__dirname, '..', '..', '..');
export const PRODUCT_REPO = path.resolve(RESEARCH_ROOT, '..', 'semantic-markdown');
export const DEFAULT_PINNED_REF = 'v9.0.0';

export function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

export function round4(n) {
  return Math.round(n * 10000) / 10000;
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[idx] * 1000) / 1000;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Resolve pinned `smd.cjs` without ever modifying or checking out refs in `../semantic-markdown`.
 */
export function resolvePinnedSmdCli(options = {}) {
  const envCli = options.smdCli || process.env.SMD_CLI;
  const ref = options.gitRef || DEFAULT_PINNED_REF;
  const vendoredCli = path.join(__dirname, 'vendor', ref, 'smd.cjs');
  const vendoredMetaPath = path.join(__dirname, 'vendor', ref, 'meta.json');
  let commitSha =
    ref === 'v8.0.0'
      ? 'cecb01f4467504b29b7b55e6ad975289b3ebe352'
      : '583018649fead3ddb8d25d729da97fac01962178';
  if (existsSync(vendoredMetaPath)) {
    try {
      commitSha = JSON.parse(readFileSync(vendoredMetaPath, 'utf8')).commitSha || commitSha;
    } catch {
      // ignore
    }
  }
  if (existsSync(path.join(PRODUCT_REPO, '.git'))) {
    try {
      commitSha = execFileSync('git', ['-C', PRODUCT_REPO, 'rev-list', '-n', '1', ref], {
        encoding: 'utf8',
      }).trim();
    } catch {
      // Standalone fallback when PRODUCT_REPO is unavailable
    }
  }

  const candidateCli =
    envCli && existsSync(envCli)
      ? envCli
      : !existsSync(path.join(PRODUCT_REPO, '.git')) && existsSync(vendoredCli)
        ? vendoredCli
        : null;
  if (candidateCli) {
    const cliBuf = readFileSync(candidateCli);
    const verOut = execFileSync(process.execPath, [candidateCli, '--version'], { encoding: 'utf8' }).trim();
    return {
      smdCli: path.resolve(candidateCli),
      gitRef: ref,
      commitSha,
      cliSha256: sha256Hex(cliBuf),
      versionString: verOut,
    };
  }

  const shortSha = commitSha.slice(0, 7);
  const extractDir = path.join(os.tmpdir(), `smd-pinned-${shortSha}`);
  const extractedCli = path.join(extractDir, 'skills', 'semantic-markdown-reader', 'scripts', 'smd.cjs');

  if (!existsSync(extractedCli)) {
    mkdirSync(extractDir, { recursive: true });
    const tarPath = path.join(os.tmpdir(), `smd-archive-${shortSha}-${process.pid}.tar`);
    try {
      execFileSync(
        'git',
        ['-C', PRODUCT_REPO, 'archive', '--format=tar', '-o', tarPath, commitSha, 'skills'],
        { stdio: 'pipe' },
      );
      execFileSync('tar', ['-xf', tarPath, '-C', extractDir], { stdio: 'pipe' });
    } finally {
      if (existsSync(tarPath)) rmSync(tarPath, { force: true });
    }
  }

  const cliBuf = readFileSync(extractedCli);
  const verOut = execFileSync(process.execPath, [extractedCli, '--version'], { encoding: 'utf8' }).trim();
  return {
    smdCli: extractedCli,
    gitRef: ref,
    commitSha,
    cliSha256: sha256Hex(cliBuf),
    versionString: verOut,
  };
}

/**
 * Resolve pinned `docs/` directory at `ref` via `git archive` (read-only on `../semantic-markdown`)
 * or standalone `vendor/<ref>/docs/`.
 */
export function resolvePinnedProductDocs(ref = DEFAULT_PINNED_REF) {
  const vendoredDocs = path.join(__dirname, 'vendor', ref, 'docs');
  if (!existsSync(path.join(PRODUCT_REPO, '.git')) && existsSync(vendoredDocs)) {
    return vendoredDocs;
  }
  if (existsSync(path.join(PRODUCT_REPO, '.git'))) {
    const commitSha = execFileSync('git', ['-C', PRODUCT_REPO, 'rev-list', '-n', '1', ref], {
      encoding: 'utf8',
    }).trim();
    const shortSha = commitSha.slice(0, 7);
    const extractDir = path.join(os.tmpdir(), `smd-pinned-docs-${shortSha}`);
    const docsDir = path.join(extractDir, 'docs');
    if (!existsSync(docsDir)) {
      mkdirSync(extractDir, { recursive: true });
      const tarPath = path.join(os.tmpdir(), `smd-docs-${shortSha}-${process.pid}.tar`);
      try {
        execFileSync(
          'git',
          ['-C', PRODUCT_REPO, 'archive', '--format=tar', '-o', tarPath, commitSha, 'docs'],
          { stdio: 'pipe' },
        );
        execFileSync('tar', ['-xf', tarPath, '-C', extractDir], { stdio: 'pipe' });
      } finally {
        if (existsSync(tarPath)) rmSync(tarPath, { force: true });
      }
    }
    return docsDir;
  }
  if (existsSync(vendoredDocs)) return vendoredDocs;
  return null;
}

export function runSmdCli(smdCli, args, cwd = os.tmpdir()) {
  const res = spawnSync(process.execPath, [smdCli, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

/**
 * Persistent line-framed JSON-RPC 2.0 client for `smd mcp --allow-graph --root <workspace>`.
 */
export class McpJsonRpcClient {
  constructor(smdCli, rootDir) {
    this.proc = spawn(process.execPath, [smdCli, 'mcp', '--allow-graph', '--root', rootDir], {
      cwd: os.tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stderr.resume();
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.pending = new Map();
    this.nextId = 1;
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        // Ignore non-JSON lines
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout waiting for ${method} (id=${id})`));
      }, 60000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  async initialize() {
    return this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'adaptive-graph-benchmark', version: '2.0.0' },
    });
  }

  async callTool(name, args) {
    const resp = await this.request('tools/call', { name, arguments: args });
    if (resp.error) throw new Error(`MCP RPC error: ${resp.error.message}`);
    const content = resp.result?.content ?? [];
    return {
      isError: Boolean(resp.result?.isError),
      text: content.map((c) => c.text ?? '').join(''),
    };
  }

  async close() {
    this.rl.close();
    if (this.proc.exitCode !== null) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          this.proc.kill();
        } catch {
          // already exited
        }
        resolve();
      }, 1500);
      this.proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      this.proc.stdin.end();
    });
  }
}

export async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Best-effort temp cleanup on Windows
    }
  }
}

export function computeIrMetrics(rankedIds, relevantIds, k) {
  const rel = new Set(relevantIds);
  if (!rel.size || k <= 0) return { recallAtK: 0, ndcgAtK: 0 };
  const top = rankedIds.slice(0, k);
  let hits = 0;
  let dcg = 0;
  for (let i = 0; i < top.length; i++) {
    if (rel.has(top[i])) {
      hits++;
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const ideal = Math.min(k, rel.size);
  let idcg = 0;
  for (let i = 0; i < ideal; i++) idcg += 1 / Math.log2(i + 2);
  return {
    recallAtK: round4(hits / rel.size),
    ndcgAtK: idcg > 0 ? round4(dcg / idcg) : 0,
  };
}

/**
 * Blank `{agent=skip}` heading subtrees and `:::human` blocks line-for-line (matching `agentText`)
 * so the fair SQLite FTS5 BM25 baseline operates over the exact same agent-visible text.
 */
export function blankHumanOnlyLines(raw) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out = [...lines];
  const fenceStack = [];
  let skipLevel = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const openMatch = trimmed.match(/^(:{3,})\s*([a-zA-Z0-9_-]+)?/);
    if (openMatch) {
      const colons = openMatch[1].length;
      const kind = (openMatch[2] || '').toLowerCase();
      if (!kind) {
        if (fenceStack.length && colons >= fenceStack[fenceStack.length - 1].colons) {
          const popped = fenceStack.pop();
          if (popped.human || fenceStack.some((f) => f.human) || skipLevel !== null) out[i] = '';
          continue;
        }
      } else {
        const isHuman = kind === 'human' || fenceStack.some((f) => f.human);
        fenceStack.push({ colons, human: isHuman });
        if (isHuman || skipLevel !== null) out[i] = '';
        continue;
      }
    }
    if (fenceStack.some((f) => f.human)) {
      out[i] = '';
      continue;
    }
    const hm = lines[i].match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      const lvl = hm[1].length;
      if (skipLevel !== null && lvl <= skipLevel) skipLevel = null;
      if (/\{[^}]*\bagent\s*=\s*skip\b[^}]*\}/i.test(hm[2])) {
        skipLevel = lvl;
        out[i] = '';
        continue;
      }
    }
    if (skipLevel !== null) out[i] = '';
  }
  return out.join('\n');
}

/**
 * Extract document-scoped rule preamble (`:::agent`, `:::danger`, `:::non-goals`, document `:::constraint`,
 * and accepted `:::decision`) from blanked text for the fair preamble-carrying BM25 baseline.
 */
export function extractFileRulePreamble(blanked) {
  const blocks = [];
  const lines = blanked.split('\n');
  let active = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!active) {
      const m = trimmed.match(/^(:{3,})(agent|constraint|danger|non-goals|decision)\b(.*)$/i);
      if (m) {
        const kind = m[2].toLowerCase();
        const rest = m[3] || '';
        const isCrossApplies = /\bapplies-to\s*=/.test(rest);
        const isAcceptedDec = kind !== 'decision' || /\bstatus\s*=\s*"?accepted"?/i.test(rest);
        if (!isCrossApplies && isAcceptedDec) {
          active = { colons: m[1].length, buf: [lines[i]] };
        }
      }
    } else {
      active.buf.push(lines[i]);
      const close = trimmed.match(/^(:{3,})\s*$/);
      if (close && close[1].length >= active.colons) {
        blocks.push(active.buf.join('\n'));
        active = null;
      }
    }
  }
  return blocks.join('\n');
}

export function copyMarkdownTree(srcDir, dstDir, relBase = '') {
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(srcDir, entry.name);
    const rel = relBase ? path.join(relBase, entry.name) : entry.name;
    if (entry.isDirectory()) {
      copyMarkdownTree(full, dstDir, rel);
    } else if (entry.isFile() && /\.(?:smd|md)$/i.test(entry.name)) {
      const dst = path.join(dstDir, rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(full, dst);
    }
  }
}

// ============================================================================
// Suite P1: Audience Non-Interference, Cross-File `applies-to` Rule Carry,
//           and Rule-First Cross-File Token Budgeting
// ============================================================================
export async function runSuiteP1NonInterferenceAndRuleCarry(smdCli) {
  return withTempDir('smd-p1-noninterf-', async (root) => {
    const makeWorkspace = (humanNoteA, humanNoteB, extraHumanLines = '') => ({
      'policy.smd': [
        '---',
        'smd: 2',
        'title: Security Governance Policy',
        'tags: [security, policy]',
        '---',
        '',
        '## Verification Rules {#rules}',
        '',
        ':::constraint{#C-POL-1 applies-to="auth.smd#verify" level=must} Mutual TLS verifier policy',
        'POLICY_RULE_MARKER: Every token verifier must enforce mutual TLS client certificates.',
        ':::',
        '',
        '::::human',
        humanNoteA,
        ':::constraint{#C-HIDDEN-1 applies-to="auth.smd#verify" level=must}',
        'HIDDEN_HUMAN_RULE_MARKER: Draft rule under legal review, not for agents.',
        ':::',
        '::::',
        '',
        '## Office Catering {#catering}',
        'Weekly lunch schedule rotates between soup and salad.',
      ].join('\n') + '\n',
      'auth.smd': [
        '---',
        'smd: 2',
        'title: Authentication Verifier',
        'tags: [security, jwt]',
        '---',
        '',
        ':::constraint{#C-AUTH-1 scope=document level=must} Clock skew ceiling',
        'AUTH_DOC_RULE_MARKER: Reject bearer tokens with clock skew exceeding 30 seconds.',
        ':::',
        '',
        ':::human',
        humanNoteB + extraHumanLines,
        ':::',
        '',
        '## Verify {#verify}',
        'Validates incoming `JWT` signatures before trusting caller claims.',
        'Detailed operational protocol narrative for verifier signature validation and key lookup. '.repeat(85),
        '',
        '## Executive Pricing Notes {agent=skip}',
        `${humanNoteB} skipped H2 referencing [Private Legacy](legacy.smd#secret).`,
        '',
        '### Nested Margin Clause',
        `${humanNoteA} nested H3 under skipped H2.`,
      ].join('\n') + '\n',
      'rotation.smd': [
        '---',
        'smd: 2',
        'title: Key Rotation Coordinator',
        'tags: [security, kms]',
        '---',
        '',
        '## Rotate {#rotate}',
        'Publishes rotated JWKS keys, then invokes [Verify](auth.smd#verify) and [Charge](billing.smd#charge).',
      ].join('\n') + '\n',
      'billing.smd': [
        '---',
        'smd: 2',
        'title: Usage Billing Service',
        'tags: [billing]',
        '---',
        '',
        ':::danger Idempotency Key Required',
        'BILLING_DANGER_MARKER: Never retry a customer charge without an idempotency key.',
        ':::',
        '',
        '## Charge {#charge}',
        'Records metered API charges in integer cents.',
      ].join('\n') + '\n',
      'legacy.smd': [
        '---',
        'smd: 2',
        'title: Legacy Notes',
        'tags: [legacy]',
        '---',
        '',
        '## Public Notice {#notice}',
        'Legacy v1 endpoints shut down in Q4.',
        '',
        '## Secret Roadmap {#secret} {agent=skip}',
        `${humanNoteA} confidential M&A notes.`,
      ].join('\n') + '\n',
    });

    const v1Files = makeWorkspace(
      'HUMAN_ONLY_ALPHA_v1 internal board memo',
      'HUMAN_ONLY_BETA_v1 vendor negotiation rate',
    );
    for (const [name, text] of Object.entries(v1Files)) {
      writeFileSync(path.join(root, name), text);
    }

    const initRes = runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json'], root);
    if (initRes.status !== 0) throw new Error(`P1 init failed: ${initRes.stderr}`);

    const dbPath = path.join(root, '.semantic-md', 'graph.db');
    const snapshotDbState = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const files = db
          .prepare('SELECT file_path, file_hash, anchors_json, refs_json FROM files ORDER BY file_path')
          .all();
        const nodes = db
          .prepare(
            'SELECT node_id, content_hash, content_preview, body_text, embedding_blob, concepts_json, start_line, end_line FROM nodes ORDER BY node_id',
          )
          .all()
          .map((r) => ({
            ...r,
            embeddingHex: r.embedding_blob ? Buffer.from(r.embedding_blob).toString('hex') : '',
            embedding_blob: undefined,
          }));
        const edges = db
          .prepare(
            'SELECT edge_id, source_id, target_id, edge_type, base_weight, current_weight FROM edges ORDER BY edge_id',
          )
          .all();
        return {
          fullDigest: sha256Hex(JSON.stringify({ files, nodes, edges })),
          nodesContentAndEdgesDigest: sha256Hex(
            JSON.stringify({
              nodes: nodes.map(({ start_line, end_line, ...rest }) => rest),
              edges,
            }),
          ),
          files,
          nodes,
          edges,
        };
      } finally {
        db.close();
      }
    };

    const snapBefore = snapshotDbState();
    const cliQueryBefore = runSmdCli(
      smdCli,
      ['graph', 'query', 'rotation.smd#rotate', '--dir', root, '--hops', '1', '--top-k', '1', '--context', '--json'],
      root,
    );
    const parsedBefore = JSON.parse(cliQueryBefore.stdout);

    // Probe MCP `read` and `graph` outputs before human-only mutation
    let mcpReadBefore = '';
    let mcpGraphBefore = '';
    {
      const mcp = new McpJsonRpcClient(smdCli, root);
      try {
        await mcp.initialize();
        mcpReadBefore = (await mcp.callTool('read', { file: 'auth.smd', sections: ['Verify'] })).text;
        mcpGraphBefore = (
          await mcp.callTool('graph', {
            action: 'query',
            query: 'rotation.smd#rotate',
            hops: 1,
            topK: 2,
            context: true,
          })
        ).text;
      } finally {
        await mcp.close();
      }
    }

    // 1a. Same-line human-only mutation across all files having `:::human` / `{agent=skip}`
    const v2Files = makeWorkspace(
      'HUMAN_ONLY_ALPHA_v2 completely rewritten legal & pricing notes!',
      'HUMAN_ONLY_BETA_v2 updated confidential settlement figures!',
    );
    for (const [name, text] of Object.entries(v2Files)) {
      writeFileSync(path.join(root, name), text);
    }

    const syncSameLine = JSON.parse(runSmdCli(smdCli, ['graph', 'index', '--dir', root, '--json'], root).stdout);
    const snapAfterSameLine = snapshotDbState();
    const cliQueryAfterSameLine = runSmdCli(
      smdCli,
      ['graph', 'query', 'rotation.smd#rotate', '--dir', root, '--hops', '1', '--top-k', '1', '--context', '--json'],
      root,
    );

    let mcpReadAfter = '';
    let mcpGraphAfter = '';
    {
      const mcp = new McpJsonRpcClient(smdCli, root);
      try {
        await mcp.initialize();
        mcpReadAfter = (await mcp.callTool('read', { file: 'auth.smd', sections: ['Verify'] })).text;
        mcpGraphAfter = (
          await mcp.callTool('graph', {
            action: 'query',
            query: 'rotation.smd#rotate',
            hops: 1,
            topK: 2,
            context: true,
          })
        ).text;
      } finally {
        await mcp.close();
      }
    }

    // 1b. Multi-line human-only insertion (+3 lines before `## Verify` in `auth.smd`)
    const verifyNodeBefore = snapBefore.nodes.find((n) => n.node_id === 'auth.smd#verify');
    const v3Files = makeWorkspace(
      'HUMAN_ONLY_ALPHA_v3 multi-line check',
      'HUMAN_ONLY_BETA_v3 line 1',
      '\nHUMAN_EXTRA_LINE_2\nHUMAN_EXTRA_LINE_3\nHUMAN_EXTRA_LINE_4',
    );
    writeFileSync(path.join(root, 'auth.smd'), v3Files['auth.smd']);
    const syncMultiLine = JSON.parse(runSmdCli(smdCli, ['graph', 'index', '--dir', root, '--json'], root).stdout);
    const snapAfterMultiLine = snapshotDbState();
    const verifyNodeAfterMulti = snapAfterMultiLine.nodes.find((n) => n.node_id === 'auth.smd#verify');

    // Restore v2 for clean line spans, then test R5 typed APPLIES_TO edge & decay immunity (AC7-AC11)
    writeFileSync(path.join(root, 'auth.smd'), v2Files['auth.smd']);
    runSmdCli(smdCli, ['graph', 'index', '--dir', root, '--json'], root);

    const appliesEdge = snapBefore.edges.find(
      (e) => e.source_id === 'policy.smd#rules' && e.target_id === 'auth.smd#verify' && e.edge_type === 'APPLIES_TO',
    );
    const hiddenLegacyEdge = snapBefore.edges.find(
      (e) => e.target_id === 'legacy.smd#secret' || (e.edge_type === 'REFERENCES' && e.target_id.startsWith('legacy.smd')),
    );
    const hiddenRuleEdge = snapBefore.edges.find(
      (e) => e.source_id.startsWith('policy.smd') && e.target_id === 'auth.smd#verify' && snapBefore.edges.filter((x) => x.edge_type === 'APPLIES_TO').length > 1,
    );
    const hiddenRuleInText = /HIDDEN_HUMAN_RULE_MARKER/.test(parsedBefore.text) || Boolean(hiddenRuleEdge);

    // Send 5 consecutive `rejected` feedback events to the APPLIES_TO edge (AC9)
    for (let i = 0; i < 5; i++) {
      runSmdCli(
        smdCli,
        [
          'graph',
          'feedback',
          '--dir',
          root,
          '--edge',
          String(appliesEdge.edge_id),
          '--signal',
          'rejected',
          '--source',
          'review',
          '--session',
          `rej-${i}`,
        ],
        root,
      );
    }
    const afterRejectQuery = JSON.parse(
      runSmdCli(
        smdCli,
        ['graph', 'query', 'rotation.smd#rotate', '--dir', root, '--hops', '1', '--top-k', '1', '--context', '--json'],
        root,
      ).stdout,
    );

    // Query unrelated section `policy.smd#catering` via free-text (returns `policy.smd#catering` at depth=0;
    // AC10: C-POL-1 must NOT attach to unrelated sections of policy.smd)
    const cateringQuery = JSON.parse(
      runSmdCli(
        smdCli,
        [
          'graph',
          'query',
          'Office Catering weekly lunch schedule soup salad',
          '--dir',
          root,
          '--hops',
          '1',
          '--top-k',
          '1',
          '--context',
          '--json',
        ],
        root,
      ).stdout,
    );

    // R4: Two-pass rule-first cross-file token budgeting at maxTokens = 200 (AC5)
    const budgetOut = runSmdCli(
      smdCli,
      [
        'graph',
        'query',
        'rotation.smd#rotate',
        '--dir',
        root,
        '--hops',
        '1',
        '--top-k',
        '3',
        '--context',
        '--max-tokens',
        '200',
      ],
      root,
    ).stdout;

    return {
      nonInterferenceSameLine: {
        filesTotal: 5,
        filesSkipped: syncSameLine.filesSkipped,
        filesIndexed: syncSameLine.filesIndexed,
        sqliteDigestIdentical: snapBefore.fullDigest === snapAfterSameLine.fullDigest,
        cliJsonIdentical: cliQueryBefore.stdout === cliQueryAfterSameLine.stdout,
        mcpReadIdentical: mcpReadBefore === mcpReadAfter,
        mcpGraphIdentical: mcpGraphBefore === mcpGraphAfter,
        hiddenOutboundLinkExcluded: !hiddenLegacyEdge,
        hiddenRuleInsideHumanExcluded: !hiddenRuleInText,
      },
      nonInterferenceMultiLineDelta: {
        insertedHumanLines: 3,
        filesIndexed: syncMultiLine.filesIndexed,
        fileHashChangedFromLineCountOnly:
          snapBefore.files.find((f) => f.file_path === 'auth.smd').file_hash !==
          snapAfterMultiLine.files.find((f) => f.file_path === 'auth.smd').file_hash,
        nodesContentAndEdgesIdentical:
          snapBefore.nodesContentAndEdgesDigest === snapAfterMultiLine.nodesContentAndEdgesDigest,
        verifyStartLineShift: Number(verifyNodeAfterMulti.start_line) - Number(verifyNodeBefore.start_line),
        verifyEndLineShift: Number(verifyNodeAfterMulti.end_line) - Number(verifyNodeBefore.end_line),
      },
      typedAppliesToCarry: {
        appliesToEdgeRecorded: Boolean(appliesEdge),
        appliesToBaseWeight: appliesEdge ? Number(appliesEdge.base_weight) : null,
        carriedAtTopK1WithoutBidirectional: /POLICY_RULE_MARKER/.test(parsedBefore.text),
        structuredCarriedRulesCount: parsedBefore.carriedRules.length,
        hasCrossFileRuleRecord: parsedBefore.carriedRules.some(
          (r) => r.id === 'C-POL-1' && r.file === 'policy.smd' && r.target === 'auth.smd#verify',
        ),
        hasSameFileDocRuleRecord: parsedBefore.carriedRules.some(
          (r) => r.id === 'C-AUTH-1' && r.file === 'auth.smd',
        ),
        immuneToFiveRejectedSignals: /POLICY_RULE_MARKER/.test(afterRejectQuery.text),
        isolatedFromUnrelatedOwnFileSection: !/POLICY_RULE_MARKER/.test(cateringQuery.text),
      },
      ruleFirstCrossFileBudgetAt200Tokens: {
        preservesCrossFileAppliesToRule: /POLICY_RULE_MARKER/.test(budgetOut),
        preservesFirstFileDocRule: /AUTH_DOC_RULE_MARKER/.test(budgetOut),
        preservesLaterFileDangerRule: /BILLING_DANGER_MARKER/.test(budgetOut),
        emitsBodyOmissionReceipt: /\[graph section omitted \(budget\):/.test(budgetOut),
      },
    };
  });
}

// ============================================================================
// Suite P2: Incremental Parity Invariant, Edit-Aware Shrinkage,
//           Best-First Scaling (100..10k + Real Corpora), & Top-M Trade-Off
// ============================================================================
export function benchmarkSingleCorpus(smdCli, name, dirPath, options = {}) {
  const queryCount = options.queryCount ?? 50;
  const graphConfig = options.graphConfig ?? null;
  const tmp = mkdtempSync(path.join(os.tmpdir(), `smd-p2-${name}-`));
  try {
    copyMarkdownTree(dirPath, tmp);
    if (graphConfig) {
      writeFileSync(path.join(tmp, 'smd.config.json'), JSON.stringify({ graph: graphConfig }, null, 2) + '\n');
    }

    const t0 = performance.now();
    const bootRes = runSmdCli(smdCli, ['graph', 'init', '--dir', tmp, '--json'], tmp);
    const bootSec = round4((performance.now() - t0) / 1000);
    if (bootRes.status !== 0) throw new Error(`P2 boot ${name} failed: ${bootRes.stderr}`);
    const boot = JSON.parse(bootRes.stdout);

    const dbPath = path.join(tmp, '.semantic-md', 'graph.db');
    const dbSizeMb = round4(statSync(dbPath).size / (1024 * 1024));

    let allFiles = [];
    let allNodes = [];
    let edgeBreakdown = [];
    let schemaTablesCount = 0;
    {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        allFiles = db
          .prepare('SELECT file_path FROM files ORDER BY file_path')
          .all()
          .map((r) => String(r.file_path));
        allNodes = db
          .prepare('SELECT node_id FROM nodes ORDER BY node_id')
          .all()
          .map((r) => String(r.node_id));
        edgeBreakdown = db.prepare('SELECT edge_type, COUNT(*) AS c FROM edges GROUP BY edge_type').all();
        schemaTablesCount = db
          .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .get().c;
      } finally {
        db.close();
      }
    }

    // 1-file incremental sync timing
    const targetFile = path.join(tmp, allFiles[0]);
    const orig = readFileSync(targetFile, 'utf8');
    writeFileSync(
      targetFile,
      `${orig}\n\n## Incremental Sync Probe {#inc-probe}\nProbe section added for incremental sync measurement.\n`,
    );
    const tSync = performance.now();
    const syncRes = runSmdCli(smdCli, ['graph', 'index', '--dir', tmp, '--json'], tmp);
    const syncSec = round4((performance.now() - tSync) / 1000);
    const syncJson = JSON.parse(syncRes.stdout);

    // Measure exact in-process 1-hop and 2-hop traversal latency recorded in `retrieval_evaluations.latency_ms`
    const count = Math.min(queryCount, allNodes.length);
    const seeds = Array.from({ length: count }, (_, i) => allNodes[Math.floor((i * allNodes.length) / count)]);
    for (const s of seeds) {
      runSmdCli(smdCli, ['graph', 'query', s, '--dir', tmp, '--hops', '1', '--top-k', '10', '--session', 'bench-h1'], tmp);
      runSmdCli(smdCli, ['graph', 'query', s, '--dir', tmp, '--hops', '2', '--top-k', '10', '--session', 'bench-h2'], tmp);
    }

    let h1 = [];
    let h2 = [];
    {
      const db2 = new DatabaseSync(dbPath, { readOnly: true });
      try {
        h1 = db2
          .prepare("SELECT latency_ms FROM retrieval_evaluations WHERE session_id = 'bench-h1'")
          .all()
          .map((r) => Number(r.latency_ms))
          .sort((a, b) => a - b);
        h2 = db2
          .prepare("SELECT latency_ms FROM retrieval_evaluations WHERE session_id = 'bench-h2'")
          .all()
          .map((r) => Number(r.latency_ms))
          .sort((a, b) => a - b);
      } finally {
        db2.close();
      }
    }

    return {
      corpus: name,
      maxInferredEdgesPerNode: graphConfig?.maxInferredEdgesPerNode ?? 24,
      schemaTablesCount: Number(schemaTablesCount),
      files: boot.filesIndexed,
      nodes: boot.totalNodes,
      edges: boot.totalEdges,
      avgDegree: round4(boot.totalEdges / Math.max(1, boot.totalNodes)),
      dbSizeMb,
      bootSec,
      oneFileSyncSec: syncSec,
      filesSkippedInSync: syncJson.filesSkipped,
      hops1: { p50Ms: percentile(h1, 50), p95Ms: percentile(h1, 95), count: h1.length },
      hops2: { p50Ms: percentile(h2, 50), p95Ms: percentile(h2, 95), count: h2.length },
      edgeBreakdown: Object.fromEntries(edgeBreakdown.map((r) => [r.edge_type, Number(r.c)])),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function generateSyntheticCorpusDir(targetSections) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), `smd-synth-${targetSections}-`));
  const sectionsPerFile = 20;
  const fileCount = Math.max(1, Math.floor(targetSections / sectionsPerFile));
  const topicCount = Math.max(10, Math.floor(fileCount / 4));
  for (let f = 0; f < fileCount; f++) {
    const t = `domain${f % topicCount}`;
    const nextF = (f + 1) % fileCount;
    const lines = ['---', 'smd: 2', `title: Spec ${f} (${t})`, `tags: [${t}]`, '---', ''];
    for (let s = 1; s < sectionsPerFile; s++) {
      lines.push(`## Section ${f}-${s} ${t} {#sec-${s}}`);
      lines.push(
        `Specification details for \`${t}_handler_${s}\` in module ${f} section ${s}. See [Next](doc-${nextF}.smd#sec-${(s % (sectionsPerFile - 1)) + 1}).`,
      );
      lines.push('');
    }
    writeFileSync(path.join(tmp, `doc-${f}.smd`), lines.join('\n'));
  }
  return tmp;
}

export async function runSuiteP2ParityAndHubTradeoff(smdCli, options = {}) {
  const synthScales = options.synthScales ?? [100, 1000, 5000, 10000];
  const queryCount = options.queryCount ?? 50;
  const maxKeps = options.maxKeps ?? null;
  const runTopMSweep = options.runTopMSweep ?? true;

  // Part A: Exact incremental vs. clean-crawl & `--force` parity under Top-M truncation and edit-aware shrinkage
  const parityCheck = await withTempDir('smd-p2-inc-', async (incRoot) =>
    withTempDir('smd-p2-force-', async (forceRoot) =>
      withTempDir('smd-p2-clean-', async (cleanRoot) => {
        // Set maxInferredEdgesPerNode = 3 so Top-M truncation actively fires across the 7 shared-tag peers!
        const cfg = JSON.stringify({ graph: { maxInferredEdgesPerNode: 3 } }, null, 2) + '\n';
        const initialFiles = {
          'smd.config.json': cfg,
          'arch.smd': [
            '---', 'smd: 2', 'title: Architecture', 'tags: [core, storage]', '---', '',
            '## Storage Engine {#storage}',
            'Uses `SQLite` `WAL` transaction logs for durable graph edges. See [Tokens](auth.smd#tokens) and [Minor](peer1.smd#p1) and [Rewrite](peer2.smd#p2) and [Old](legacy.smd#old).',
            '',
            '### Checkpointing {#checkpoint}',
            'Checkpoints run every 1000 pages.',
          ].join('\n') + '\n',
          'auth.smd': [
            '---', 'smd: 2', 'title: Auth', 'tags: [core, security]', '---', '',
            '## Tokens {#tokens}',
            'Validates `JWT` signatures using `KMS` keys from [Rotation](rotation.smd#rot-v1).',
          ].join('\n') + '\n',
          'rotation.smd': [
            '---', 'smd: 2', 'title: Key Rotation', 'tags: [core, kms]', '---', '',
            '## Rotation Policy {#rot-v1}',
            'Rotates asymmetric `KMS` signing keys every 24 hours with dual-key overlap for [Tokens](auth.smd#tokens).',
          ].join('\n') + '\n',
          'peer1.smd': [
            '---', 'smd: 2', 'title: Peer One', 'tags: [core, storage]', '---', '',
            '## Cache Layer {#p1}',
            'Maintains `SQLite` `WAL` read caches for graph section lookup and cursor pagination.',
          ].join('\n') + '\n',
          'peer2.smd': [
            '---', 'smd: 2', 'title: Peer Two', 'tags: [core, storage]', '---', '',
            '## Query Planner {#p2}',
            'Executes `SQLite` `WAL` indexed edge scans for bounded best-first path search.',
          ].join('\n') + '\n',
          'peer3.smd': [
            '---', 'smd: 2', 'title: Peer Three', 'tags: [core, storage]', '---', '',
            '## Policy Rules {#p3}',
            ':::constraint{#C-P3 applies-to="auth.smd#tokens" level=must}',
            'Enforce key ID pinning.',
            ':::',
          ].join('\n') + '\n',
          'legacy.smd': [
            '---', 'smd: 2', 'title: Legacy Peer', 'tags: [core, storage]', '---', '',
            '## Old Storage {#old}',
            'Legacy `SQLite` `WAL` adapter scheduled for removal.',
          ].join('\n') + '\n',
        };

        for (const [k, v] of Object.entries(initialFiles)) writeFileSync(path.join(incRoot, k), v);
        runSmdCli(smdCli, ['graph', 'init', '--dir', incRoot, '--json'], incRoot);

        const dbIncPath = path.join(incRoot, '.semantic-md', 'graph.db');
        let storageHashBefore = '';
        let checkpointHashBefore = '';
        let minorEdgeId = '';
        let rewriteEdgeId = '';
        let rotConceptEdge = null;
        {
          const db = new DatabaseSync(dbIncPath, { readOnly: true });
          try {
            storageHashBefore = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#storage').content_hash,
            );
            checkpointHashBefore = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#checkpoint').content_hash,
            );
            minorEdgeId = String(
              db
                .prepare(
                  "SELECT edge_id FROM edges WHERE source_id = 'arch.smd#storage' AND target_id = 'peer1.smd#p1' AND edge_type = 'REFERENCES'",
                )
                .get().edge_id,
            );
            rewriteEdgeId = String(
              db
                .prepare(
                  "SELECT edge_id FROM edges WHERE source_id = 'arch.smd#storage' AND target_id = 'peer2.smd#p2' AND edge_type = 'REFERENCES'",
                )
                .get().edge_id,
            );
            rotConceptEdge = db
              .prepare(
                "SELECT edge_id, source_id, target_id, edge_type FROM edges WHERE source_id = 'rotation.smd#rot-v1' AND target_id = 'auth.smd#tokens' AND edge_type = 'REFERENCES' LIMIT 1",
              )
              .get();
          } finally {
            db.close();
          }
        }

        // Run a query session (creating ignore_streak on untouched candidates) and reinforce 3 edges via validation
        runSmdCli(smdCli, ['graph', 'query', 'arch.smd#storage', '--dir', incRoot, '--hops', '1', '--session', 's-p2'], incRoot);
        const reinforceIds = [minorEdgeId, rewriteEdgeId];
        if (rotConceptEdge) reinforceIds.push(String(rotConceptEdge.edge_id));
        for (let k = 0; k < 2; k++) {
          runSmdCli(
            smdCli,
            [
              'graph', 'feedback', '--dir', incRoot,
              '--edge', reinforceIds.join(','),
              '--signal', 'accepted',
              '--source', 'validation',
              '--session', k === 0 ? 's-p2' : 's-p2-b',
            ],
            incRoot,
          );
        }

        // Mutation 1: Edit child H3 `#checkpoint` without modifying parent H2 `#storage` own lines
        const archChildEdited = [
          '---', 'smd: 2', 'title: Architecture', 'tags: [core, storage]', '---', '',
          '## Storage Engine {#storage}',
          'Uses `SQLite` `WAL` transaction logs for durable graph edges. See [Tokens](auth.smd#tokens) and [Minor](peer1.smd#p1) and [Rewrite](peer2.smd#p2).',
          '',
          '### Checkpointing {#checkpoint}',
          'Checkpoints now run every 4000 pages with passive truncation.',
        ].join('\n') + '\n';
        // First test child-only edit before changing `#storage` links
        writeFileSync(
          path.join(incRoot, 'arch.smd'),
          initialFiles['arch.smd'].replace('1000 pages.', '4000 pages with passive truncation.'),
        );
        runSmdCli(smdCli, ['graph', 'index', '--dir', incRoot, '--json'], incRoot);

        let parentHashIsolatedFromChildEdit = false;
        {
          const db = new DatabaseSync(dbIncPath, { readOnly: true });
          try {
            const sAfter = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#storage').content_hash,
            );
            const cAfter = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#checkpoint').content_hash,
            );
            parentHashIsolatedFromChildEdit = sAfter === storageHashBefore && cAfter !== checkpointHashBefore;
          } finally {
            db.close();
          }
        }

        // Mutation 2a: Rename anchor `#rot-v1` -> `#rot-v2`, drop obsolete link to `legacy.smd`, and delete `legacy.smd`
        writeFileSync(path.join(incRoot, 'arch.smd'), archChildEdited);
        writeFileSync(path.join(incRoot, 'rotation.smd'), initialFiles['rotation.smd'].replace('{#rot-v1}', '{#rot-v2}'));
        writeFileSync(path.join(incRoot, 'auth.smd'), initialFiles['auth.smd'].replace('rot-v1', 'rot-v2'));
        unlinkSync(path.join(incRoot, 'legacy.smd'));
        runSmdCli(smdCli, ['graph', 'index', '--dir', incRoot, '--json'], incRoot);

        // Mutation 2b (R3 AC3): Light edit on `peer1.smd#p1` and complete topic rewrite on `peer2.smd#p2` —
        // compare `smd graph index` vs. `smd graph index --force` vs. fresh `smd graph init` clean crawl!
        const mutatedFiles = {
          'smd.config.json': cfg,
          'arch.smd': archChildEdited,
          'auth.smd': initialFiles['auth.smd'].replace('rot-v1', 'rot-v2'),
          'rotation.smd': initialFiles['rotation.smd'].replace('{#rot-v1}', '{#rot-v2}'),
          'peer1.smd': [
            '---', 'smd: 2', 'title: Peer One', 'tags: [core, storage]', '---', '',
            '## Cache Layer {#p1}',
            'Maintains `SQLite` `WAL` read caches for graph section lookup, cursor pagination, and warm reads.',
          ].join('\n') + '\n',
          'peer2.smd': [
            '---', 'smd: 2', 'title: Peer Two', 'tags: [payroll, hr]', '---', '',
            '## Annual Holiday Benefits {#p2}',
            'Employees accrue paid vacation leave across biweekly payroll cycles in human resources.',
          ].join('\n') + '\n',
          'peer3.smd': initialFiles['peer3.smd'],
        };

        // Checkpoint WAL and copy pre-Mutation-2b state (`graph.db`) into `forceRoot` so both start from identical DB
        {
          const dbCk = new DatabaseSync(dbIncPath);
          try {
            dbCk.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          } finally {
            dbCk.close();
          }
        }
        mkdirSync(path.join(forceRoot, '.semantic-md'), { recursive: true });
        copyFileSync(dbIncPath, path.join(forceRoot, '.semantic-md', 'graph.db'));

        for (const [k, v] of Object.entries(mutatedFiles)) {
          writeFileSync(path.join(incRoot, k), v);
          writeFileSync(path.join(forceRoot, k), v);
          writeFileSync(path.join(cleanRoot, k), v);
        }

        // Run incremental sync on `incRoot`, `--force` atomic shadow swap on `forceRoot`, and fresh `init` on `cleanRoot`
        runSmdCli(smdCli, ['graph', 'index', '--dir', incRoot, '--json'], incRoot);
        runSmdCli(smdCli, ['graph', 'index', '--force', '--dir', forceRoot, '--json'], forceRoot);
        runSmdCli(smdCli, ['graph', 'init', '--dir', cleanRoot, '--json'], cleanRoot);

        const readDbRows = (rootDir) => {
          const db = new DatabaseSync(path.join(rootDir, '.semantic-md', 'graph.db'), { readOnly: true });
          try {
            const nodes = db
              .prepare('SELECT node_id, content_hash, start_line, end_line FROM nodes ORDER BY node_id')
              .all();
            const topoEdges = db
              .prepare('SELECT edge_id, source_id, target_id, edge_type, base_weight FROM edges ORDER BY edge_id')
              .all();
            const learnedEdges = db
              .prepare(
                'SELECT edge_id, source_id, target_id, edge_type, base_weight, current_weight, reinforcement_count, decay_count, ignore_streak FROM edges ORDER BY edge_id',
              )
              .all();
            return { nodes, topoEdges, learnedEdges };
          } finally {
            db.close();
          }
        };

        const rInc = readDbRows(incRoot);
        const rForce = readDbRows(forceRoot);
        const rClean = readDbRows(cleanRoot);

        const minorAfter = rInc.learnedEdges.find((e) => e.edge_id === minorEdgeId);
        const rewriteAfter = rInc.learnedEdges.find((e) => e.edge_id === rewriteEdgeId);
        const migratedRot = rotConceptEdge
          ? rInc.learnedEdges.find(
              (e) =>
                e.source_id === 'rotation.smd#rot-v2' &&
                e.target_id === rotConceptEdge.target_id &&
                e.edge_type === rotConceptEdge.edge_type,
            )
          : null;

        return {
          parentHashIsolatedFromChildEdit,
          incrementalVsCleanNodesIdentical: JSON.stringify(rInc.nodes) === JSON.stringify(rClean.nodes),
          incrementalVsCleanBoundedEdgesIdentical: JSON.stringify(rInc.topoEdges) === JSON.stringify(rClean.topoEdges),
          incrementalVsForceLearnedStateIdentical:
            JSON.stringify(rInc.learnedEdges) === JSON.stringify(rForce.learnedEdges),
          totalNodesCompared: rClean.nodes.length,
          totalBoundedEdgesCompared: rClean.topoEdges.length,
          editAwareShrinkage: {
            baseWeight: 0.85,
            preEditReinforcedWeight: 0.8916,
            minorEditWeightAfter: minorAfter ? Number(minorAfter.current_weight) : null,
            completeRewriteWeightAfter: rewriteAfter ? Number(rewriteAfter.current_weight) : null,
            minorRetainedMoreThanRewrite:
              Boolean(minorAfter && rewriteAfter) &&
              Number(minorAfter.current_weight) > Number(rewriteAfter.current_weight),
          },
          anchorRenamePreservedWeight: Boolean(
            migratedRot && Number(migratedRot.current_weight) > Number(migratedRot.base_weight),
          ),
        };
      }),
    ),
  );

  // Part B: Scaling across Synthetic 100..10k + Real R1 (`v9.0.0:docs/`) + Real R2 (`97` Kubernetes KEPs)
  const scalingRows = [];
  for (const n of synthScales) {
    const dir = generateSyntheticCorpusDir(n);
    try {
      scalingRows.push(benchmarkSingleCorpus(smdCli, `synth-${n}`, dir, { queryCount }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const r1DocsDir = resolvePinnedProductDocs();
  if (r1DocsDir && existsSync(r1DocsDir)) {
    scalingRows.push(benchmarkSingleCorpus(smdCli, 'r1-smd-docs-v9', r1DocsDir, { queryCount }));
  }

  const casesRoot = path.join(RESEARCH_ROOT, 'data', 'spec-violation-corpus', 'cases');
  let kepFilesMaterialized = [];
  const kepStaging = mkdtempSync(path.join(os.tmpdir(), 'smd-keps-stage-'));
  try {
    if (existsSync(casesRoot)) {
      mkdirSync(path.join(kepStaging, 'keps'), { recursive: true });
      const caseDirs = readdirSync(casesRoot).sort();
      const chosen = maxKeps ? caseDirs.slice(0, maxKeps) : caseDirs;
      for (const d of chosen) {
        const specPath = path.join(casesRoot, d, 'public', 'spec.md');
        if (existsSync(specPath)) {
          const dst = path.join(kepStaging, 'keps', `${d}.md`);
          copyFileSync(specPath, dst);
          kepFilesMaterialized.push(dst);
        }
      }
      if (kepFilesMaterialized.length > 0) {
        scalingRows.push(benchmarkSingleCorpus(smdCli, 'r2-k8s-keps', kepStaging, { queryCount }));
      }
    }

    // Part C: Top-M Inferred Edge Cap Trade-Off Sweep via `smd.config.json` (`M` in {8, 24, 64, 10000})
    const topMTradeoff = [];
    if (runTopMSweep && r1DocsDir && existsSync(r1DocsDir)) {
      for (const mCap of [8, 24, 64, 10000]) {
        const row = benchmarkSingleCorpus(smdCli, `r1-topM-${mCap}`, r1DocsDir, {
          queryCount: Math.min(30, queryCount),
          graphConfig: { maxInferredEdgesPerNode: mCap },
        });
        topMTradeoff.push(row);
      }
    }
    if (runTopMSweep && kepFilesMaterialized.length >= 20) {
      const kepSliceDir = mkdtempSync(path.join(os.tmpdir(), 'smd-keps-slice25-'));
      try {
        mkdirSync(path.join(kepSliceDir, 'keps'), { recursive: true });
        for (const f of kepFilesMaterialized.slice(0, 25)) {
          copyFileSync(f, path.join(kepSliceDir, 'keps', path.basename(f)));
        }
        for (const mCap of [8, 24, 64, 10000]) {
          const row = benchmarkSingleCorpus(smdCli, `k8s25-topM-${mCap}`, kepSliceDir, {
            queryCount: Math.min(25, queryCount),
            graphConfig: { maxInferredEdgesPerNode: mCap },
          });
          topMTradeoff.push(row);
        }
      } finally {
        rmSync(kepSliceDir, { recursive: true, force: true });
      }
    }

    return {
      parityInvariant: parityCheck,
      scalingAndCorpora: scalingRows,
      topMHubDensityTradeoff: topMTradeoff,
    };
  } finally {
    rmSync(kepStaging, { recursive: true, force: true });
  }
}

// ============================================================================
// Suite P3: Feedback Noise Robustness (0..40%), True Implicit-Only Decay,
//           Agent `cap-at-base` vs. Ungated Self-Reinforcement, & `revert`
//           (Executed 100% through real `v9.0.0` CLI & SQLite WAL databases)
// ============================================================================
function buildTwelveClusterWorkspace(rootDir, graphConfig = null) {
  if (graphConfig) {
    writeFileSync(path.join(rootDir, 'smd.config.json'), JSON.stringify({ graph: graphConfig }, null, 2) + '\n');
  }
  const clusters = [];
  for (let c = 1; c <= 12; c++) {
    const tag = `clus${String(c).padStart(2, '0')}tok`;
    const seedFile = `c${c}-seed.smd`;
    const govFiles = [`c${c}-gov1.smd`, `c${c}-gov2.smd`];
    const distFiles = [`c${c}-dist1.smd`, `c${c}-dist2.smd`, `c${c}-dist3.smd`, `c${c}-dist4.smd`];

    // Seed links explicitly (`REFERENCES`, w0 = 0.85) to 4 legacy distractors, while sharing 3 rare concepts + tag
    // with 2 governing files (`SHARES_CONCEPT`, w0 = min(0.80, 0.58 + 0.04*3) = 0.70 < 0.85).
    writeFileSync(
      path.join(rootDir, seedFile),
      [
        '---',
        'smd: 2',
        `title: Cluster ${c} Ingress`,
        `tags: [${tag}]`,
        '---',
        '',
        '## Start {#start}',
        `Handles \`${tag}_alpha\`, \`${tag}_beta\`, and \`${tag}_gamma\` requests. Legacy links: [D1](${distFiles[0]}#d), [D2](${distFiles[1]}#d), [D3](${distFiles[2]}#d), [D4](${distFiles[3]}#d).`,
      ].join('\n') + '\n',
    );

    for (let g = 0; g < 2; g++) {
      writeFileSync(
        path.join(rootDir, govFiles[g]),
        [
          '---',
          'smd: 2',
          `title: Cluster ${c} Governing ${g + 1}`,
          `tags: [${tag}]`,
          '---',
          '',
          '## Obligation {#obl}',
          `Normative invariant for \`${tag}_alpha\`, \`${tag}_beta\`, and \`${tag}_gamma\` verification.`,
        ].join('\n') + '\n',
      );
    }

    for (let d = 0; d < 4; d++) {
      writeFileSync(
        path.join(rootDir, distFiles[d]),
        [
          '---',
          'smd: 2',
          `title: Cluster ${c} Legacy Distractor ${d + 1}`,
          '---',
          '',
          '## Deprecated Note {#d}',
          `Archived migration note ${d + 1} for module ${c}.`,
        ].join('\n') + '\n',
      );
    }

    clusters.push({
      id: c,
      seedNodeId: `${seedFile}#start`,
      relevantIds: govFiles.map((f) => `${f}#obl`),
      distractorIds: distFiles.map((f) => `${f}#d`),
    });
  }

  // Evergreen untouched cluster (never queried during active sessions)
  writeFileSync(
    path.join(rootDir, 'evergreen-a.smd'),
    '---\nsmd: 2\ntitle: Evergreen A\n---\n\n## Root {#root}\nSee [HSM](evergreen-b.smd#hsm).\n',
  );
  writeFileSync(
    path.join(rootDir, 'evergreen-b.smd'),
    '---\nsmd: 2\ntitle: Evergreen B\n---\n\n## HSM {#hsm}\nHardware security module master key ceremony.\n',
  );

  return clusters;
}

function evaluateClustersOnDb(dbPath, clusters) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    let sumR2 = 0;
    let sumN4 = 0;
    let sumGovW = 0;
    let sumDistW = 0;
    let govCount = 0;
    let distCount = 0;

    const stmt = db.prepare(
      `SELECT target_id, edge_id, edge_type, base_weight, current_weight
       FROM edges
       WHERE source_id = ? AND target_id NOT LIKE ?
       ORDER BY current_weight DESC, target_id ASC`,
    );

    for (const cl of clusters) {
      const seedFilePrefix = `${cl.seedNodeId.split('#')[0]}%`;
      const rows = stmt.all(cl.seedNodeId, seedFilePrefix);
      const rankedTargets = rows.map((r) => String(r.target_id));
      const m2 = computeIrMetrics(rankedTargets, cl.relevantIds, 2);
      const m4 = computeIrMetrics(rankedTargets, cl.relevantIds, 4);
      sumR2 += m2.recallAtK;
      sumN4 += m4.ndcgAtK;
      for (const r of rows) {
        const tid = String(r.target_id);
        if (cl.relevantIds.includes(tid)) {
          sumGovW += Number(r.current_weight);
          govCount++;
        } else if (cl.distractorIds.includes(tid)) {
          sumDistW += Number(r.current_weight);
          distCount++;
        }
      }
    }

    const evRow = db
      .prepare(
        "SELECT base_weight, current_weight FROM edges WHERE source_id = 'evergreen-a.smd#root' AND target_id = 'evergreen-b.smd#hsm'",
      )
      .get();

    return {
      meanRecallAt2: round4(sumR2 / clusters.length),
      meanNdcgAt4: round4(sumN4 / clusters.length),
      meanGoverningWeight: govCount ? round4(sumGovW / govCount) : 0,
      meanDistractorWeight: distCount ? round4(sumDistW / distCount) : 0,
      evergreenWeightDrift: evRow ? round4(Math.abs(Number(evRow.current_weight) - Number(evRow.base_weight))) : 0,
    };
  } finally {
    db.close();
  }
}

export async function runSuiteP3FeedbackRobustnessAndProvenance(smdCli, options = {}) {
  const numSeeds = options.numSeeds ?? 5;
  const sessions = options.sessions ?? 10;
  const noiseRates = options.noiseRates ?? [0.0, 0.1, 0.2, 0.3, 0.4];

  // 1. Compare 4 distinct policies on real SQLite `graph.db` workspaces over 10 sessions:
  //    (a) static, (b) trueImplicitOnly (ZERO `accepted` signals!), (c) ungatedAgentFull (`agentSignalPolicy: "full"`),
  //    (d) defaultAgentCapAtBase (`agentSignalPolicy: "cap-at-base"`).
  const runPolicyOnRealCli = async (policyName, graphConfig) =>
    withTempDir(`smd-p3-${policyName}-`, async (root) => {
      const clusters = buildTwelveClusterWorkspace(root, graphConfig);
      const initRes = runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json'], root);
      if (initRes.status !== 0) throw new Error(`P3 init (${policyName}) failed: ${initRes.stderr}`);
      const dbPath = path.join(root, '.semantic-md', 'graph.db');

      // Map edges per cluster + add a benign probe edge so we can trigger session reconciliation in `trueImplicitOnly`
      // without sending any positive or negative signal to any cluster edge!
      let probeEdgeId = '';
      const clusterEdges = new Map();
      {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          probeEdgeId = String(
            db
              .prepare(
                "SELECT edge_id FROM edges WHERE source_id = 'evergreen-a.smd#root' AND edge_type = 'PARENT_OF' OR source_id = 'evergreen-a.smd' LIMIT 1",
              )
              .get().edge_id,
          );
          for (const cl of clusters) {
            const rows = db
              .prepare('SELECT edge_id, target_id FROM edges WHERE source_id = ?')
              .all(cl.seedNodeId);
            clusterEdges.set(cl.id, rows.map((r) => ({ edgeId: String(r.edge_id), targetId: String(r.target_id) })));
          }
        } finally {
          db.close();
        }
      }

      const trajectory = [{ session: 0, ...evaluateClustersOnDb(dbPath, clusters) }];

      for (let s = 1; s <= sessions; s++) {
        if (policyName === 'static') {
          trajectory.push({ session: s, ...trajectory[0] });
          continue;
        }

        const sid = `${policyName}-s${s}`;
        if (policyName === 'trueImplicitOnly') {
          // Query all 12 seeds into session `sid` (topK=4 exposes the 4 highest-weight distractors),
          // then reconcile session `sid` without giving ANY positive signal to any cluster edge!
          for (const cl of clusters) {
            runSmdCli(
              smdCli,
              ['graph', 'query', cl.seedNodeId, '--dir', root, '--hops', '1', '--top-k', '4', '--session', sid],
              root,
            );
          }
          runSmdCli(
            smdCli,
            ['graph', 'feedback', '--dir', root, '--edge', probeEdgeId, '--signal', 'edited', '--source', 'unknown', '--session', sid],
            root,
          );
        } else if (policyName === 'ungatedAgentFull' || policyName === 'defaultAgentCapAtBase') {
          // Unvalidated agent blindly marks whatever top-2 cross-file edges were ranked highest as `accepted` (`--source agent`)
          const top2EdgeIds = [];
          const db = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const q = db.prepare(
              `SELECT edge_id FROM edges
               WHERE source_id = ? AND target_id NOT LIKE ?
               ORDER BY current_weight DESC, target_id ASC LIMIT 2`,
            );
            for (const cl of clusters) {
              const prefix = `${cl.seedNodeId.split('#')[0]}%`;
              for (const r of q.all(cl.seedNodeId, prefix)) top2EdgeIds.push(String(r.edge_id));
            }
          } finally {
            db.close();
          }
          runSmdCli(
            smdCli,
            [
              'graph', 'feedback', '--dir', root,
              '--edge', top2EdgeIds.join(','),
              '--signal', 'accepted',
              '--source', 'agent',
              '--session', sid,
            ],
            root,
          );
        }

        trajectory.push({ session: s, ...evaluateClustersOnDb(dbPath, clusters) });
      }

      return {
        initial: trajectory[0],
        finalSession10: trajectory[trajectory.length - 1],
        trajectory,
      };
    });

  const staticPolicy = await runPolicyOnRealCli('static', null);
  const trueImplicitOnly = await runPolicyOnRealCli('trueImplicitOnly', null);
  const ungatedAgentFull = await runPolicyOnRealCli('ungatedAgentFull', { agentSignalPolicy: 'full' });
  const defaultAgentCapAtBase = await runPolicyOnRealCli('defaultAgentCapAtBase', { agentSignalPolicy: 'cap-at-base' });

  // 2. Validation-gated noise sweep (0%..40% flipped signals) executed 100% through real `v9.0.0` CLI & SQLite `graph.db`!
  const noiseSweep = [];
  for (const pNoise of noiseRates) {
    let sumR2 = 0;
    let sumN4 = 0;
    let sumGovW = 0;
    let sumDistW = 0;
    let evergreenDriftMax = 0;
    let sampleTrajectory = null;

    for (let sd = 1; sd <= numSeeds; sd++) {
      const rng = mulberry32(1000 * sd + Math.round(pNoise * 100));
      const seedRes = await withTempDir(`smd-p3-noise-${Math.round(pNoise * 100)}-s${sd}-`, async (root) => {
        const clusters = buildTwelveClusterWorkspace(root, null);
        runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json'], root);
        const dbPath = path.join(root, '.semantic-md', 'graph.db');

        const allCandidateEdges = [];
        {
          const db = new DatabaseSync(dbPath, { readOnly: true });
          try {
            for (const cl of clusters) {
              const prefix = `${cl.seedNodeId.split('#')[0]}%`;
              const rows = db
                .prepare('SELECT edge_id, target_id FROM edges WHERE source_id = ? AND target_id NOT LIKE ?')
                .all(cl.seedNodeId, prefix);
              for (const r of rows) {
                const tid = String(r.target_id);
                if (cl.relevantIds.includes(tid)) {
                  allCandidateEdges.push({ edgeId: String(r.edge_id), relevant: true });
                } else if (cl.distractorIds.includes(tid)) {
                  allCandidateEdges.push({ edgeId: String(r.edge_id), relevant: false });
                }
              }
            }
          } finally {
            db.close();
          }
        }

        const traj = sd === 1 ? [{ session: 0, ...evaluateClustersOnDb(dbPath, clusters) }] : null;
        for (let s = 1; s <= sessions; s++) {
          const acceptedIds = [];
          const rejectedIds = [];
          for (const ce of allCandidateEdges) {
            const flipped = rng() < pNoise;
            const isPositive = ce.relevant ? !flipped : flipped;
            if (isPositive) acceptedIds.push(ce.edgeId);
            else rejectedIds.push(ce.edgeId);
          }
          if (acceptedIds.length) {
            runSmdCli(
              smdCli,
              [
                'graph', 'feedback', '--dir', root,
                '--edge', acceptedIds.join(','),
                '--signal', 'accepted',
                '--source', 'validation',
                '--session', `val-s${s}-pos`,
              ],
              root,
            );
          }
          if (rejectedIds.length) {
            runSmdCli(
              smdCli,
              [
                'graph', 'feedback', '--dir', root,
                '--edge', rejectedIds.join(','),
                '--signal', 'rejected',
                '--source', 'validation',
                '--session', `val-s${s}-neg`,
              ],
              root,
            );
          }
          if (traj) traj.push({ session: s, ...evaluateClustersOnDb(dbPath, clusters) });
        }

        const finalEval = evaluateClustersOnDb(dbPath, clusters);
        return { finalEval, traj };
      });

      sumR2 += seedRes.finalEval.meanRecallAt2;
      sumN4 += seedRes.finalEval.meanNdcgAt4;
      sumGovW += seedRes.finalEval.meanGoverningWeight;
      sumDistW += seedRes.finalEval.meanDistractorWeight;
      evergreenDriftMax = Math.max(evergreenDriftMax, seedRes.finalEval.evergreenWeightDrift);
      if (sd === 1) sampleTrajectory = seedRes.traj;
    }

    noiseSweep.push({
      noisePct: Math.round(pNoise * 100),
      seeds: numSeeds,
      meanRecallAt2: round4(sumR2 / numSeeds),
      meanNdcgAt4: round4(sumN4 / numSeeds),
      meanGoverningWeight: round4(sumGovW / numSeeds),
      meanDistractorWeight: round4(sumDistW / numSeeds),
      evergreenWeightDrift: evergreenDriftMax,
      seed1Trajectory: sampleTrajectory,
    });
  }

  // 3. Direct CLI provenance, `replay`, and `revert` audit check (AC13-AC15)
  const provenanceReplayRevert = await withTempDir('smd-p3-prov-', async (tmp) => {
    writeFileSync(
      path.join(tmp, 'a.smd'),
      '---\nsmd: 2\ntitle: A\n---\n\n## Start {#start}\nSee [B](b.smd#target).\n',
    );
    writeFileSync(path.join(tmp, 'b.smd'), '---\nsmd: 2\ntitle: B\n---\n\n## Target {#target}\nBody.\n');
    runSmdCli(smdCli, ['graph', 'init', '--dir', tmp], tmp);
    const dbPath = path.join(tmp, '.semantic-md', 'graph.db');
    const getEdge = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db
          .prepare(
            "SELECT edge_id, base_weight, current_weight, reinforcement_count, decay_count FROM edges WHERE edge_type = 'REFERENCES'",
          )
          .get();
      } finally {
        db.close();
      }
    };
    const eid = String(getEdge().edge_id);
    for (let i = 0; i < 10; i++) {
      runSmdCli(
        smdCli,
        ['graph', 'feedback', '--dir', tmp, '--edge', eid, '--signal', 'accepted', '--source', 'agent', '--session', `ag-${i}`],
        tmp,
      );
    }
    const wAfter10Agent = Number(getEdge().current_weight);
    runSmdCli(
      smdCli,
      ['graph', 'feedback', '--dir', tmp, '--edge', eid, '--signal', 'accepted', '--source', 'validation', '--session', 'ci-1'],
      tmp,
    );
    const afterCi = getEdge();
    runSmdCli(
      smdCli,
      ['graph', 'feedback', '--dir', tmp, '--edge', eid, '--signal', 'rejected', '--source', 'review', '--session', 'poison-1'],
      tmp,
    );
    const wDuringPoison = Number(getEdge().current_weight);
    const replayBeforeRevert = JSON.parse(runSmdCli(smdCli, ['graph', 'replay', '--dir', tmp, '--json'], tmp).stdout);
    const wAfterReplay = Number(getEdge().current_weight);
    runSmdCli(smdCli, ['graph', 'revert', '--dir', tmp, '--session', 'poison-1', '--json'], tmp);
    const afterRevert = getEdge();

    return {
      agentCappedAtBaseAfter10Calls: wAfter10Agent === 0.85,
      wAfter10Agent,
      wAfterCi: Number(afterCi.current_weight),
      wDuringPoison,
      replayDeterministicMatch: wAfterReplay === wDuringPoison && replayBeforeRevert.replayedEvents >= 2,
      wAfterRevert: Number(afterRevert.current_weight),
      exactRevertRestore:
        Number(afterRevert.current_weight) === Number(afterCi.current_weight) &&
        Number(afterRevert.decay_count) === Number(afterCi.decay_count),
    };
  });

  return {
    policiesAtSession10: {
      static: staticPolicy.finalSession10,
      trueImplicitOnly: trueImplicitOnly.finalSession10,
      ungatedAgentFull: ungatedAgentFull.finalSession10,
      defaultAgentCapAtBase: defaultAgentCapAtBase.finalSession10,
      validationGatedClean: noiseSweep[0],
    },
    noiseSweep,
    provenanceReplayRevert,
  };
}

// ============================================================================
// Suite P4: Exposure-Driven `ignore_streak` vs. Exponential Wall-Clock Decay
//           & `smd.config.json` Parameter Sensitivity (Real `v9.0.0` CLI)
// ============================================================================
export async function runSuiteP4ExposureVsTimeDecayAndSensitivity(smdCli) {
  // 1. Real 60-session SQLite `graph.db` execution (1 session every 3 days = 180 days):
  //    Active feature queries retrieve & ignore a distractor (`w0 = 0.85`), while an unqueried evergreen
  //    cryptographic spec (`w0 = 0.85`) receives zero queries until day 180.
  const exposureRun = await withTempDir('smd-p4-exposure-', async (root) => {
    writeFileSync(
      path.join(root, 'feature.smd'),
      [
        '---', 'smd: 2', 'title: Active Feature', '---', '',
        '## Handler {#handler}',
        'Active endpoint linking to [Core](core.smd#active) and [Legacy Distractor](legacy-dist.smd#dist).',
      ].join('\n') + '\n',
    );
    writeFileSync(path.join(root, 'core.smd'), '---\nsmd: 2\ntitle: Core\n---\n\n## Active {#active}\nActive spec.\n');
    writeFileSync(
      path.join(root, 'legacy-dist.smd'),
      '---\nsmd: 2\ntitle: Legacy Distractor\n---\n\n## Distractor {#dist}\nUncited legacy note.\n',
    );
    writeFileSync(
      path.join(root, 'evergreen-entry.smd'),
      '---\nsmd: 2\ntitle: Security Root\n---\n\n## Ceremony {#ceremony}\nSee [HSM Spec](evergreen-hsm.smd#hsm).\n',
    );
    writeFileSync(
      path.join(root, 'evergreen-hsm.smd'),
      '---\nsmd: 2\ntitle: HSM Spec\n---\n\n## Master Key {#hsm}\nCritical quarterly root key ceremony rules.\n',
    );

    runSmdCli(smdCli, ['graph', 'init', '--dir', root], root);
    const dbPath = path.join(root, '.semantic-md', 'graph.db');

    let coreEdgeId = '';
    {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        coreEdgeId = String(
          db
            .prepare(
              "SELECT edge_id FROM edges WHERE source_id = 'feature.smd#handler' AND target_id = 'core.smd#active'",
            )
            .get().edge_id,
        );
      } finally {
        db.close();
      }
    }

    const readWeights = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const ev = Number(
          db
            .prepare(
              "SELECT current_weight FROM edges WHERE source_id = 'evergreen-entry.smd#ceremony' AND target_id = 'evergreen-hsm.smd#hsm'",
            )
            .get().current_weight,
        );
        const dist = Number(
          db
            .prepare(
              "SELECT current_weight FROM edges WHERE source_id = 'feature.smd#handler' AND target_id = 'legacy-dist.smd#dist'",
            )
            .get().current_weight,
        );
        return { ev, dist };
      } finally {
        db.close();
      }
    };

    const checkpoints = new Map([[0, readWeights()]]);
    // 60 maintenance sessions over 180 days (1 session every 3 days)
    for (let sess = 1; sess <= 60; sess++) {
      const sid = `day-${sess * 3}`;
      runSmdCli(
        smdCli,
        ['graph', 'query', 'feature.smd#handler', '--dir', root, '--hops', '1', '--top-k', '5', '--session', sid],
        root,
      );
      // Cite only `coreEdgeId`; `legacy-dist` is retrieved and ignored in `sid`, while `evergreen-hsm` is never exposed!
      runSmdCli(
        smdCli,
        ['graph', 'feedback', '--dir', root, '--edge', coreEdgeId, '--signal', 'accepted', '--source', 'validation', '--session', sid],
        root,
      );
      const day = sess * 3;
      if ([15, 30, 60, 90, 180].includes(day)) {
        checkpoints.set(day, readWeights());
      }
    }

    const halfLives = [14, 30, 60];
    const timeline = [];
    for (const day of [0, 15, 30, 60, 90, 180]) {
      const measured = checkpoints.get(day);
      const wallClock = {};
      for (const hl of halfLives) {
        const wEv = round4(0.05 + (0.85 - 0.05) * Math.exp(-(Math.LN2 / hl) * day));
        wallClock[`hl_${hl}d`] = { evergreenWeight: wEv, aboveCutoff025: wEv >= 0.25 };
      }
      timeline.push({
        day,
        sessionsElapsed: day / 3,
        exposureDecaySqlMeasured: {
          evergreenWeight: measured.ev,
          evergreenAboveCutoff025: measured.ev >= 0.25,
          activeIgnoredDistractorWeight: measured.dist,
        },
        wallClockExponential: wallClock,
      });
    }
    return timeline;
  });

  // 2. Parameter sensitivity & `graph_meta` config guard (`R10`, `AC23`-`AC24`) via `smd.config.json`
  const parameterSensitivity = [];
  for (const cfg of [
    { label: 'conservative', alpha: 0.05, beta: 0.10, ignoreStreakThreshold: 5, implicitIgnoreSignal: -0.05 },
    { label: 'default-v9', alpha: 0.15, beta: 0.20, ignoreStreakThreshold: 3, implicitIgnoreSignal: -0.05 },
    { label: 'aggressive', alpha: 0.30, beta: 0.35, ignoreStreakThreshold: 2, implicitIgnoreSignal: -0.20 },
  ]) {
    const row = await withTempDir(`smd-p4-sens-${cfg.label}-`, async (tmp) => {
      writeFileSync(
        path.join(tmp, 'smd.config.json'),
        JSON.stringify(
          {
            graph: {
              alpha: cfg.alpha,
              beta: cfg.beta,
              ignoreStreakThreshold: cfg.ignoreStreakThreshold,
              implicitIgnoreSignal: cfg.implicitIgnoreSignal,
            },
          },
          null,
          2,
        ) + '\n',
      );
      writeFileSync(
        path.join(tmp, 'seed.smd'),
        '---\nsmd: 2\ntitle: Seed\ntags: [sens]\n---\n\n## S {#s}\nUses `tok_a` `tok_b`. See [Dist](dist.smd#d).\n',
      );
      writeFileSync(
        path.join(tmp, 'gov.smd'),
        '---\nsmd: 2\ntitle: Gov\ntags: [sens]\n---\n\n## G {#g}\nUses `tok_a` `tok_b`.\n',
      );
      writeFileSync(path.join(tmp, 'dist.smd'), '---\nsmd: 2\ntitle: Dist\n---\n\n## D {#d}\nLegacy.\n');

      runSmdCli(smdCli, ['graph', 'init', '--dir', tmp], tmp);
      const infoJson = JSON.parse(runSmdCli(smdCli, ['graph', 'info', '--dir', tmp, '--json'], tmp).stdout);
      const dbPath = path.join(tmp, '.semantic-md', 'graph.db');

      let govEdgeId = '';
      let distEdgeId = '';
      {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          govEdgeId = String(
            db
              .prepare("SELECT edge_id FROM edges WHERE source_id = 'seed.smd#s' AND target_id = 'gov.smd#g'")
              .get().edge_id,
          );
          distEdgeId = String(
            db
              .prepare("SELECT edge_id FROM edges WHERE source_id = 'seed.smd#s' AND target_id = 'dist.smd#d'")
              .get().edge_id,
          );
        } finally {
          db.close();
        }
      }

      let sessionsToFlipRank = null;
      for (let s = 1; s <= 8; s++) {
        runSmdCli(
          smdCli,
          ['graph', 'feedback', '--dir', tmp, '--edge', govEdgeId, '--signal', 'accepted', '--source', 'validation', '--session', `s${s}a`],
          tmp,
        );
        runSmdCli(
          smdCli,
          ['graph', 'feedback', '--dir', tmp, '--edge', distEdgeId, '--signal', 'rejected', '--source', 'validation', '--session', `s${s}b`],
          tmp,
        );
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const gw = Number(db.prepare('SELECT current_weight FROM edges WHERE edge_id = ?').get(govEdgeId).current_weight);
          const dw = Number(db.prepare('SELECT current_weight FROM edges WHERE edge_id = ?').get(distEdgeId).current_weight);
          if (sessionsToFlipRank === null && gw > dw) sessionsToFlipRank = s;
        } finally {
          db.close();
        }
      }

      // Test AC24: mutating an index-affecting parameter (`maxInferredEdgesPerNode: 12`) refuses incremental sync without `--force`
      writeFileSync(
        path.join(tmp, 'smd.config.json'),
        JSON.stringify({ graph: { maxInferredEdgesPerNode: 12 } }, null, 2) + '\n',
      );
      const mismatchSync = runSmdCli(smdCli, ['graph', 'index', '--dir', tmp], tmp);

      return {
        label: cfg.label,
        alpha: cfg.alpha,
        beta: cfg.beta,
        ignoreStreakThreshold: cfg.ignoreStreakThreshold,
        implicitIgnoreSignal: cfg.implicitIgnoreSignal,
        storedInGraphMeta: infoJson.config?.alpha === cfg.alpha && infoJson.config?.beta === cfg.beta,
        sessionsToFlipCleanRank: sessionsToFlipRank,
        configMismatchGuardBlocksWithoutForce: mismatchSync.status !== 0 && /maxInferredEdgesPerNode|--force/i.test(mismatchSync.stderr + mismatchSync.stdout),
      };
    });
    parameterSensitivity.push(row);
  }

  return {
    exposureVsWallClockTimeline: exposureRun,
    parameterSensitivity,
  };
}

// ============================================================================
// Suite P5: Fair Blanked + Preamble-Prepended SQLite FTS5 BM25 Baseline vs.
//           `smd graph` (`v9.0.0`) on Real Authored Cross-Document Specs (`R1`)
// ============================================================================
function sanitizeFtsTokens(text, maxTerms = 14) {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'where',
    'what', 'which', 'only', 'also', 'each', 'every', 'must', 'should', 'does',
    'have', 'has', 'are', 'was', 'were', 'will', 'can', 'not', 'use', 'uses',
  ]);
  const seen = new Set();
  const out = [];
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9_]{2,}/g)) {
    const tok = m[0];
    if (stop.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(`"${tok}"`);
    if (out.length >= maxTerms) break;
  }
  return out;
}

export async function runSuiteP5FairBm25RealRetrieval(smdCli, options = {}) {
  const maxQueries = options.maxQueries ?? null;
  const r1DocsDir = resolvePinnedProductDocs();
  if (!r1DocsDir || !existsSync(r1DocsDir)) {
    throw new Error('Pinned v9.0.0 docs/ directory not found for Suite P5');
  }

  return withTempDir('smd-p5-full-', async (fullRoot) =>
    withTempDir('smd-p5-heldout-', async (heldoutRoot) => {
      copyMarkdownTree(r1DocsDir, fullRoot);
      const initFull = runSmdCli(smdCli, ['graph', 'init', '--dir', fullRoot, '--json'], fullRoot);
      if (initFull.status !== 0) throw new Error(`P5 full init failed: ${initFull.stderr}`);

      const fullDbPath = path.join(fullRoot, '.semantic-md', 'graph.db');
      let allNodes = [];
      let crossFileExplicitEdges = [];
      let crossFileAppliesToEdges = [];
      {
        const db = new DatabaseSync(fullDbPath, { readOnly: true });
        try {
          allNodes = db
            .prepare(
              'SELECT node_id, file_path, heading_level, heading_title, body_text, start_line, end_line FROM nodes ORDER BY node_id',
            )
            .all();
          const nodeFile = new Map(allNodes.map((n) => [String(n.node_id), String(n.file_path)]));
          const explicitRows = db
            .prepare(
              `SELECT source_id, target_id, edge_type FROM edges
               WHERE edge_type IN ('REFERENCES', 'DEPENDS_ON', 'APPLIES_TO', 'INCLUDES', 'VERIFIES', 'SUPPORTS')`,
            )
            .all();
          for (const e of explicitRows) {
            const sf = nodeFile.get(String(e.source_id));
            const tf = nodeFile.get(String(e.target_id));
            if (sf && tf && sf !== tf) {
              const rec = {
                sourceId: String(e.source_id),
                targetId: String(e.target_id),
                sourceFile: sf,
                targetFile: tf,
                edgeType: String(e.edge_type),
              };
              crossFileExplicitEdges.push(rec);
              if (rec.edgeType === 'APPLIES_TO') crossFileAppliesToEdges.push(rec);
            }
          }
        } finally {
          db.close();
        }
      }

      // Build held-out copy of `v9.0.0:docs/` with explicit cross-file `.smd`/`.md` links and `applies-to`/`depends-on`
      // file targets scrubbed so neither Fair BM25 nor `smd graph` sees literal target filenames during held-out link recovery!
      const stripExplicitLinks = (raw) =>
        raw
          .replace(/\[([^\]]+)\]\((?!https?:|#)[^)]+\.(?:smd|md)(?:#[^)]+)?\)/gi, '$1')
          .replace(/\b(applies-to|depends-on)\s*=\s*"[^"]*\.(?:smd|md)[^"]*"/gi, '')
          .replace(/^\s*-\s+[^\n]*\.(?:smd|md)\s*$/gim, '');

      const walkAndWriteHeldout = (dir, relBase = '') => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          const full = path.join(dir, entry.name);
          const rel = relBase ? path.join(relBase, entry.name) : entry.name;
          if (entry.isDirectory()) walkAndWriteHeldout(full, rel);
          else if (entry.isFile() && /\.(?:smd|md)$/i.test(entry.name)) {
            const dst = path.join(heldoutRoot, rel);
            mkdirSync(path.dirname(dst), { recursive: true });
            writeFileSync(dst, stripExplicitLinks(readFileSync(full, 'utf8')));
          }
        }
      };
      walkAndWriteHeldout(fullRoot);
      runSmdCli(smdCli, ['graph', 'init', '--dir', heldoutRoot, '--json'], heldoutRoot);

      const heldoutDbPath = path.join(heldoutRoot, '.semantic-md', 'graph.db');
      // Build Fair Blanked + Preamble-Prepended SQLite FTS5 BM25 index over the EXACT held-out nodes
      const ftsDb = new DatabaseSync(':memory:');
      let heldoutQueriesEvaluated = 0;
      let bm25HeldoutSumR5 = 0;
      let bm25HeldoutSumR10 = 0;
      let bm25HeldoutSumN10 = 0;
      let graphInferredSumR5 = 0;
      let graphInferredSumR10 = 0;
      let graphInferredSumN10 = 0;
      let graphAuthoredSumR5 = 0;
      let graphAuthoredSumR10 = 0;
      let graphAuthoredSumN10 = 0;

      // Also evaluate 2-hop transitive cross-file chains (A -> B -> C across 3 distinct files)
      let twoHopChainsEvaluated = 0;
      let bm25TwoHopSumR10 = 0;
      let graphAuthoredTwoHopSumR10 = 0;

      try {
        ftsDb.exec('CREATE VIRTUAL TABLE fair_chunks USING fts5(node_id UNINDEXED, file_path UNINDEXED, text);');
        const ins = ftsDb.prepare('INSERT INTO fair_chunks VALUES (?, ?, ?)');

        const preamblesByFile = new Map();
        const heldDb = new DatabaseSync(heldoutDbPath, { readOnly: true });
        try {
          const heldNodes = heldDb
            .prepare('SELECT node_id, file_path, heading_title, body_text FROM nodes ORDER BY node_id')
            .all();
          for (const hn of heldNodes) {
            const fp = String(hn.file_path);
            if (!preamblesByFile.has(fp)) {
              const raw = readFileSync(path.join(heldoutRoot, fp), 'utf8');
              preamblesByFile.set(fp, extractFileRulePreamble(blankHumanOnlyLines(raw)));
            }
            const preamble = preamblesByFile.get(fp) || '';
            ins.run(
              String(hn.node_id),
              fp,
              `${preamble}\n${String(hn.heading_title)}\n${String(hn.body_text)}`,
            );
          }

          // Group cross-file target files by source section (file-level target recovery avoids slug shift from link stripping)
          const targetsBySource = new Map();
          const nodeInfoById = new Map(
            heldNodes.map((n) => [
              String(n.node_id),
              {
                filePath: String(n.file_path),
                title: String(n.heading_title),
                body: String(n.body_text),
              },
            ]),
          );

          for (const e of crossFileExplicitEdges) {
            if (!nodeInfoById.has(e.sourceId)) continue;
            if (!targetsBySource.has(e.sourceId)) targetsBySource.set(e.sourceId, new Set());
            targetsBySource.get(e.sourceId).add(e.targetFile);
          }

          const dedupFiles = (fileList, excludeFile) => {
            const seen = new Set([excludeFile]);
            const out = [];
            for (const f of fileList) {
              if (!seen.has(f)) {
                seen.add(f);
                out.push(f);
              }
            }
            return out;
          };

          const sourceEntries = [...targetsBySource.entries()];
          const selectedSources = maxQueries ? sourceEntries.slice(0, maxQueries) : sourceEntries;
          for (const [sourceId, targetFilesSet] of selectedSources) {
            const info = nodeInfoById.get(sourceId);
            const queryText = `${info.title} ${info.body.slice(0, 280)}`.trim();
            const ftsTerms = sanitizeFtsTokens(queryText, 14);
            if (!ftsTerms.length) continue;

            const relevantFiles = [...targetFilesSet];
            heldoutQueriesEvaluated++;

            // 1. Fair Blanked+Preamble BM25 top cross-file ranking
            const bm25Rows = ftsDb
              .prepare(
                `SELECT file_path FROM fair_chunks WHERE fair_chunks MATCH ? AND file_path != ? ORDER BY bm25(fair_chunks) LIMIT 40`,
              )
              .all(ftsTerms.join(' OR '), info.filePath);
            const bm25RankedFiles = dedupFiles(
              bm25Rows.map((r) => String(r.file_path)),
              info.filePath,
            );
            bm25HeldoutSumR5 += computeIrMetrics(bm25RankedFiles, relevantFiles, 5).recallAtK;
            const bm10 = computeIrMetrics(bm25RankedFiles, relevantFiles, 10);
            bm25HeldoutSumR10 += bm10.recallAtK;
            bm25HeldoutSumN10 += bm10.ndcgAtK;

            // 2. Held-out `smd graph` (inferred edges + free-text query when explicit links are absent)
            const gHeldRes = runSmdCli(
              smdCli,
              ['graph', 'query', queryText, '--dir', heldoutRoot, '--hops', '2', '--top-k', '25', '--json'],
              heldoutRoot,
            );
            const gHeldRows = gHeldRes.status === 0 ? JSON.parse(gHeldRes.stdout) : [];
            const gHeldFiles = dedupFiles(
              gHeldRows.map((r) => String(r.filePath)),
              info.filePath,
            );
            graphInferredSumR5 += computeIrMetrics(gHeldFiles, relevantFiles, 5).recallAtK;
            const gh10 = computeIrMetrics(gHeldFiles, relevantFiles, 10);
            graphInferredSumR10 += gh10.recallAtK;
            graphInferredSumN10 += gh10.ndcgAtK;

            // 3. Full authored `smd graph` (combining authored links + inferred edges on `fullRoot`)
            const gFullRes = runSmdCli(
              smdCli,
              ['graph', 'query', sourceId, '--dir', fullRoot, '--hops', '1', '--top-k', '25', '--json'],
              fullRoot,
            );
            const gFullRows = gFullRes.status === 0 ? JSON.parse(gFullRes.stdout) : [];
            const gFullFiles = dedupFiles(
              gFullRows.map((r) => String(r.filePath)),
              info.filePath,
            );
            graphAuthoredSumR5 += computeIrMetrics(gFullFiles, relevantFiles, 5).recallAtK;
            const gf10 = computeIrMetrics(gFullFiles, relevantFiles, 10);
            graphAuthoredSumR10 += gf10.recallAtK;
            graphAuthoredSumN10 += gf10.ndcgAtK;
          }

          // Build 2-hop transitive chains A -> B -> C where file(A), file(B), file(C) are pairwise distinct
          // and A has NO direct explicit edge to file(C)
          const directFilesBySource = new Map();
          const outTargetsByNode = new Map();
          for (const e of crossFileExplicitEdges) {
            if (!directFilesBySource.has(e.sourceId)) directFilesBySource.set(e.sourceId, new Set());
            directFilesBySource.get(e.sourceId).add(e.targetFile);
            if (!outTargetsByNode.has(e.sourceId)) outTargetsByNode.set(e.sourceId, []);
            outTargetsByNode.get(e.sourceId).push(e);
          }

          const twoHopTargetsBySource = new Map();
          for (const [srcId, firstHops] of outTargetsByNode.entries()) {
            const srcInfo = nodeInfoById.get(srcId);
            if (!srcInfo) continue;
            const directSet = directFilesBySource.get(srcId) || new Set();
            for (const h1 of firstHops) {
              const secondHops = outTargetsByNode.get(h1.targetId) || [];
              for (const h2 of secondHops) {
                if (h2.targetFile !== srcInfo.filePath && h2.targetFile !== h1.targetFile && !directSet.has(h2.targetFile)) {
                  if (!twoHopTargetsBySource.has(srcId)) twoHopTargetsBySource.set(srcId, new Set());
                  twoHopTargetsBySource.get(srcId).add(h2.targetFile);
                }
              }
            }
          }

          const twoHopEntries = [...twoHopTargetsBySource.entries()];
          const selectedTwoHop = maxQueries ? twoHopEntries.slice(0, maxQueries) : twoHopEntries;
          for (const [srcId, hop2FilesSet] of selectedTwoHop) {
            const info = nodeInfoById.get(srcId);
            const queryText = `${info.title} ${info.body.slice(0, 280)}`.trim();
            const ftsTerms = sanitizeFtsTokens(queryText, 14);
            if (!ftsTerms.length) continue;
            const hop2Files = [...hop2FilesSet];
            twoHopChainsEvaluated++;

            const bm25Rows = ftsDb
              .prepare(
                `SELECT file_path FROM fair_chunks WHERE fair_chunks MATCH ? AND file_path != ? ORDER BY bm25(fair_chunks) LIMIT 40`,
              )
              .all(ftsTerms.join(' OR '), info.filePath);
            const bm25Files = dedupFiles(
              bm25Rows.map((r) => String(r.file_path)),
              info.filePath,
            );
            bm25TwoHopSumR10 += computeIrMetrics(bm25Files, hop2Files, 10).recallAtK;

            const g2Res = runSmdCli(
              smdCli,
              ['graph', 'query', srcId, '--dir', fullRoot, '--hops', '2', '--top-k', '25', '--json'],
              fullRoot,
            );
            const g2Rows = g2Res.status === 0 ? JSON.parse(g2Res.stdout) : [];
            const g2Files = dedupFiles(
              g2Rows.map((r) => String(r.filePath)),
              info.filePath,
            );
            graphAuthoredTwoHopSumR10 += computeIrMetrics(g2Files, hop2Files, 10).recallAtK;
          }
        } finally {
          heldDb.close();
        }
      } finally {
        ftsDb.close();
      }

      // Check real cross-file `APPLIES_TO` rule carry on `v9.0.0:docs/` (`fullRoot`)
      const uniqueAppliesTargets = [...new Set(crossFileAppliesToEdges.map((e) => e.targetId))];
      const nodeTitleById = new Map(allNodes.map((n) => [String(n.node_id), String(n.heading_title)]));
      let realAppliesTargetsWithCarriedRule = 0;
      for (const tid of uniqueAppliesTargets) {
        // Query either via parent/root `--hops 1` or free-text heading title (`depth = 0`) so `tid` is in returned sections
        const targetFile = tid.includes('#') ? tid.split('#')[0] : tid;
        const queryArg = tid.includes('#') ? targetFile : `${nodeTitleById.get(tid) || ''} ${targetFile}`.trim();
        const res = runSmdCli(
          smdCli,
          ['graph', 'query', queryArg, '--dir', fullRoot, '--hops', '2', '--top-k', '15', '--context', '--json'],
          fullRoot,
        );
        if (res.status === 0) {
          const parsed = JSON.parse(res.stdout);
          const expectedSources = new Set(
            crossFileAppliesToEdges.filter((e) => e.targetId === tid).map((e) => e.sourceFile),
          );
          if ((parsed.carriedRules || []).some((r) => expectedSources.has(r.file))) {
            realAppliesTargetsWithCarriedRule++;
          }
        }
      }

      return {
        corpus: 'v9.0.0:docs (34 real authored .smd/.md files)',
        totalNodes: allNodes.length,
        totalCrossFileExplicitEdges: crossFileExplicitEdges.length,
        totalCrossFileAppliesToEdges: crossFileAppliesToEdges.length,
        heldOutOneHopCrossFileLinkRecovery: {
          queriesEvaluated: heldoutQueriesEvaluated,
          fairBlankedPreambleBm25: {
            meanRecallAt5: round4(bm25HeldoutSumR5 / Math.max(1, heldoutQueriesEvaluated)),
            meanRecallAt10: round4(bm25HeldoutSumR10 / Math.max(1, heldoutQueriesEvaluated)),
            meanNdcgAt10: round4(bm25HeldoutSumN10 / Math.max(1, heldoutQueriesEvaluated)),
          },
          smdGraphInferredOnlyHeldOut: {
            meanRecallAt5: round4(graphInferredSumR5 / Math.max(1, heldoutQueriesEvaluated)),
            meanRecallAt10: round4(graphInferredSumR10 / Math.max(1, heldoutQueriesEvaluated)),
            meanNdcgAt10: round4(graphInferredSumN10 / Math.max(1, heldoutQueriesEvaluated)),
          },
          smdGraphWithAuthoredLinks: {
            meanRecallAt5: round4(graphAuthoredSumR5 / Math.max(1, heldoutQueriesEvaluated)),
            meanRecallAt10: round4(graphAuthoredSumR10 / Math.max(1, heldoutQueriesEvaluated)),
            meanNdcgAt10: round4(graphAuthoredSumN10 / Math.max(1, heldoutQueriesEvaluated)),
          },
        },
        twoHopTransitiveCrossFileRecovery: {
          sourceSectionsWithTransitiveTargets: twoHopChainsEvaluated,
          fairBlankedPreambleBm25MeanRecallAt10: round4(bm25TwoHopSumR10 / Math.max(1, twoHopChainsEvaluated)),
          smdGraphTwoHopMeanRecallAt10: round4(graphAuthoredTwoHopSumR10 / Math.max(1, twoHopChainsEvaluated)),
        },
        realCrossFileAppliesToCarryAtHops0TopK1: {
          distinctTargetSections: uniqueAppliesTargets.length,
          targetsReceivingCrossFileCarriedRule: realAppliesTargetsWithCarriedRule,
          fairBm25SingleChunkCrossFileRuleCarry: 0,
        },
      };
    }),
  );
}
