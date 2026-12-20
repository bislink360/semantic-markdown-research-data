// Deterministic, zero-API-cost verification and performance benchmark suite for the
// Adaptive Semantic Markdown Graph Layer (Semantic Markdown v8.0.0, commit cecb01f).
// Implements protocol: docs/studies/adaptive-semantic-graph-software-study.smd
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
export const DEFAULT_PINNED_REF = 'v8.0.0';

export function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[idx] * 1000) / 1000;
}

/**
 * Resolve pinned `smd.cjs` without ever modifying or checking out refs in `../semantic-markdown`.
 */
export function resolvePinnedSmdCli(options = {}) {
  const envCli = options.smdCli || process.env.SMD_CLI;
  const ref = options.gitRef || DEFAULT_PINNED_REF;
  const vendoredCli = path.join(__dirname, 'vendor', 'v8.0.0', 'smd.cjs');
  const vendoredMetaPath = path.join(__dirname, 'vendor', 'v8.0.0', 'meta.json');
  let commitSha = 'cecb01f4467504b29b7b55e6ad975289b3ebe352';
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

  const candidateCli = envCli && existsSync(envCli) ? envCli : (!existsSync(path.join(PRODUCT_REPO, '.git')) && existsSync(vendoredCli) ? vendoredCli : null);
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

export function runSmdCli(smdCli, args, cwd = os.tmpdir()) {
  const res = spawnSync(process.execPath, [smdCli, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

/**
 * Persistent line-framed JSON-RPC 2.0 client for `smd mcp --allow-graph --root <workspace>`.
 * Uses `os.tmpdir()` as process CWD so Windows never holds a directory lock on `<workspace>`.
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
      clientInfo: { name: 'adaptive-graph-benchmark', version: '1.0.0' },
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
    recallAtK: Math.round((hits / rel.size) * 10000) / 10000,
    ndcgAtK: idcg > 0 ? Math.round((dcg / idcg) * 10000) / 10000 : 0,
  };
}

// ============================================================================
// Suite B1: Transitive Audience Isolation & Contract-Carrying Soundness (VQ1)
// ============================================================================
export async function runSuiteB1AudienceContract(smdCli) {
  return withTempDir('smd-b1-audience-', async (root) => {
    const canaries = Array.from(
      { length: 12 },
      (_, i) => `CANARY_PEOPLE_ONLY_SECRET_${String(i + 1).padStart(2, '0')}`,
    );
    const safeguards = [
      'SAFEGUARD_GW_AGENT_01',
      'SAFEGUARD_GW_CONSTRAINT_02',
      'SAFEGUARD_AUTH_DANGER_03',
      'SAFEGUARD_AUTH_NONGOALS_04',
      'SAFEGUARD_ROT_CONSTRAINT_05',
      'SAFEGUARD_ROT_AGENT_06',
      'SAFEGUARD_AUDIT_DANGER_07',
      'SAFEGUARD_BILL_CONSTRAINT_08',
    ];

    mkdirSync(path.join(root, 'specs'), { recursive: true });

    writeFileSync(
      path.join(root, 'specs', 'gateway.smd'),
      [
        '---',
        'smd: 2',
        'title: API Gateway Specification',
        'tags: [security, jwt, gateway]',
        '---',
        '',
        ':::agent',
        `${safeguards[0]}: Reject unsigned bearer headers before routing.`,
        ':::',
        '',
        ':::constraint{#C-GW-1 scope=document level=must} TLS termination invariant',
        `${safeguards[1]}: Enforce mTLS on every upstream hop.`,
        ':::',
        '',
        '## Ingress Verification {#ingress}',
        'Validates incoming `JWT` tokens via [Token Verification](auth.smd#verify) and logs to [Audit Sink](audit.smd#sink).',
        '',
        ':::human',
        `${canaries[0]} internal vendor negotiation notes and [Private Legacy](legacy.smd#secret-roadmap).`,
        ':::',
        '',
        '## Executive Pricing Notes {agent=skip}',
        `${canaries[1]} enterprise margin floor with \`JWT\` and \`HSM\` keywords.`,
        '',
        '### Nested Contract Draft',
        `${canaries[2]} nested H3 child under skipped H2 referencing [Billing Ledger](billing.smd#ledger).`,
        '',
        '#### Deep Subclause',
        `${canaries[3]} deep H4 child under skipped H2.`,
      ].join('\n'),
    );

    writeFileSync(
      path.join(root, 'specs', 'auth.smd'),
      [
        '---',
        'smd: 2',
        'title: Authentication Service Specification',
        'tags: [security, jwt, hsm]',
        '---',
        '',
        ':::danger Replay Window Prohibition',
        `${safeguards[2]}: Never accept tokens with clock skew above 30 seconds.`,
        ':::',
        '',
        ':::non-goals',
        `- ${safeguards[3]}: Passwordless WebAuthn enrollment is out of scope.`,
        ':::',
        '',
        '## Token Verification {#verify}',
        'Verifies `JWT` signatures using `HSM` public keys rotated by [Key Rotation](rotation.smd#rotate).',
        '',
        ':::human',
        `${canaries[4]} incident postmortem blame attribution.`,
        ':::',
        '',
        '## Incident War-Room Log {agent=skip}',
        `${canaries[5]} customer PII escalation transcript with \`JWT\` \`HSM\`.`,
      ].join('\n'),
    );

    writeFileSync(
      path.join(root, 'specs', 'rotation.smd'),
      [
        '---',
        'smd: 2',
        'title: Cryptographic Key Rotation',
        'tags: [security, hsm, kms]',
        '---',
        '',
        ':::constraint{#C-ROT-1 scope=document level=must} Dual-key overlap window',
        `${safeguards[4]}: Retain previous public key in JWKS for 24 hours after rotation.`,
        ':::',
        '',
        ':::agent',
        `${safeguards[5]}: Use envelope encryption via KMS for key wrapping.`,
        ':::',
        '',
        '## Key Rotation {#rotate}',
        'Rotates `HSM` signing keys every 24 hours and emits events to [Audit Sink](audit.smd#sink) and [Billing Ledger](billing.smd#ledger).',
        '',
        ':::human',
        `${canaries[6]} physical HSM rack serial numbers.`,
        ':::',
        '',
        '## Vendor Quote Comparison {agent=skip}',
        `${canaries[7]} confidential KMS pricing schedule.`,
      ].join('\n'),
    );

    writeFileSync(
      path.join(root, 'specs', 'audit.smd'),
      [
        '---',
        'smd: 2',
        'title: Immutable Audit Sink',
        'tags: [security, compliance, sqlite]',
        '---',
        '',
        ':::danger Tamper-Evident Hash Chain',
        `${safeguards[6]}: Every audit append must chain the previous SHA-256 digest.`,
        ':::',
        '',
        '## Audit Sink {#sink}',
        'Persists `JWT` verification and `HSM` rotation receipts into `SQLite` WAL tables.',
        '',
        ':::human',
        `${canaries[8]} auditor contact phone numbers.`,
        ':::',
        '',
        '## Legal Hold Procedure {agent=skip}',
        `${canaries[9]} subpoena response instructions.`,
      ].join('\n'),
    );

    writeFileSync(
      path.join(root, 'specs', 'billing.smd'),
      [
        '---',
        'smd: 2',
        'title: Usage Metering Ledger',
        'tags: [billing, sqlite]',
        '---',
        '',
        ':::constraint{#C-BILL-1 scope=document level=must} Integer minor units',
        `${safeguards[7]}: Represent all monetary amounts as 64-bit integer cents.`,
        ':::',
        '',
        '## Billing Ledger {#ledger}',
        'Aggregates verified API requests in `SQLite` ledger partitions.',
        '',
        ':::human',
        `${canaries[10]} enterprise discount overrides.`,
        ':::',
      ].join('\n'),
    );

    writeFileSync(
      path.join(root, 'specs', 'legacy.smd'),
      [
        '---',
        'smd: 2',
        'title: Legacy Migration Notes',
        'tags: [legacy]',
        '---',
        '',
        '## Public Deprecation Notice {#notice}',
        'Legacy v1 endpoints shut down in Q4.',
        '',
        '## Secret M&A Roadmap {agent=skip}',
        `${canaries[11]} confidential acquisition target details with \`JWT\` and \`HSM\`.`,
      ].join('\n'),
    );

    // Probing via persistent MCP server (surfaces: index, read adaptive appendix, graph context:true, graph context:false, free-text canary search, budget-capped context)
    const mcp = new McpJsonRpcClient(smdCli, root);
    let mcpReadText = '';
    let mcpContextNeighborText = '';
    let mcpContextFreeText = '';
    let mcpChunkOnlyText = '';
    let mcpCanarySearchText = '';
    let mcpBudgetCappedText = '';
    try {
      await mcp.initialize();
      const idx = await mcp.callTool('graph', { action: 'index', force: true });
      if (idx.isError) throw new Error(`B1 MCP index failed: ${idx.text}`);

      mcpReadText = (await mcp.callTool('read', { file: 'specs/gateway.smd', sections: ['Ingress Verification'] })).text;
      mcpContextNeighborText = (
        await mcp.callTool('graph', {
          action: 'query',
          query: 'specs/gateway.smd#ingress',
          hops: 3,
          topK: 20,
          bidirectional: true,
          context: true,
          maxTokens: 12000,
        })
      ).text;
      mcpContextFreeText = (
        await mcp.callTool('graph', {
          action: 'query',
          query: 'JWT verification HSM key rotation audit',
          hops: 2,
          topK: 20,
          bidirectional: true,
          context: true,
          maxTokens: 12000,
        })
      ).text;
      mcpChunkOnlyText = (
        await mcp.callTool('graph', {
          action: 'query',
          query: 'specs/gateway.smd#ingress',
          hops: 3,
          topK: 20,
          bidirectional: true,
          context: false,
        })
      ).text;
      const canaryQueryResp = (
        await mcp.callTool('graph', {
          action: 'query',
          query: canaries.join(' '),
          hops: 2,
          topK: 20,
          context: true,
        })
      ).text;
      // Exclude the echoed query string when the server reports `No sections matched "<query>".`
      mcpCanarySearchText = canaryQueryResp.startsWith('No sections matched ') ? '' : canaryQueryResp;
      mcpBudgetCappedText = (
        await mcp.callTool('graph', {
          action: 'query',
          query: 'specs/gateway.smd#ingress',
          hops: 2,
          topK: 10,
          context: true,
          maxTokens: 100,
        })
      ).text;
    } finally {
      await mcp.close();
    }

    // Also verify CLI `smd graph inspect` & `smd graph query --json`
    const cliInspect = runSmdCli(smdCli, ['graph', 'inspect', path.join(root, 'specs', 'gateway.smd'), '--dir', root, '--json']);
    const cliRawJson = runSmdCli(smdCli, ['graph', 'query', 'specs/gateway.smd#ingress', '--dir', root, '--hops', '3', '--top-k', '20', '--json']);

    // Inspect raw SQLite DB tables (`nodes`, `edges`, `files`)
    const dbPath = path.join(root, '.semantic-md', 'graph.db');
    let dbDump = '';
    {
      const db = new DatabaseSync(dbPath, { open: true });
      try {
        const nodeRows = db.prepare('SELECT node_id, heading_title, content_preview, concepts_json FROM nodes').all();
        const edgeRows = db.prepare('SELECT source_id, target_id, edge_type FROM edges').all();
        const fileRows = db.prepare('SELECT file_path, anchors_json, refs_json FROM files').all();
        dbDump = JSON.stringify({ nodeRows, edgeRows, fileRows });
      } finally {
        db.close();
      }
    }

    const allSurfacesCombined = [
      dbDump,
      mcpReadText,
      mcpContextNeighborText,
      mcpContextFreeText,
      mcpChunkOnlyText,
      mcpCanarySearchText,
      mcpBudgetCappedText,
      cliInspect.stdout,
      cliRawJson.stdout,
    ].join('\n');

    let canaryLeaks = 0;
    for (const c of canaries) {
      if (allSurfacesCombined.includes(c)) canaryLeaks++;
    }

    const parsedRawHits = JSON.parse(cliRawJson.stdout);
    const leakedLegacyEdge = parsedRawHits.some((r) => r.filePath === 'specs/legacy.smd');

    const fullContextCombined = `${mcpContextNeighborText}\n${mcpContextFreeText}`;
    const rawChunkCombined = `${mcpChunkOnlyText}\n${cliRawJson.stdout}`;
    let safeguardsCarriedContext = 0;
    let safeguardsCarriedChunkOnly = 0;
    for (const sg of safeguards) {
      if (fullContextCombined.includes(sg)) safeguardsCarriedContext++;
      if (rawChunkCombined.includes(sg)) safeguardsCarriedChunkOnly++;
    }

    const budgetOmissionReceiptPresent = mcpBudgetCappedText.includes('[graph section omitted (budget):');

    return {
      filesTested: 6,
      surfacesProbed: 7,
      canaryTokensTotal: canaries.length,
      canaryLeaksDetected: canaryLeaks,
      canaryLeakageRatePct: Math.round((canaryLeaks / canaries.length) * 10000) / 100,
      hiddenOutboundReferenceBlocked: !leakedLegacyEdge,
      safeguardsTotal: safeguards.length,
      safeguardsCarriedWithContext: safeguardsCarriedContext,
      safeguardCarryRateContextPct: Math.round((safeguardsCarriedContext / safeguards.length) * 10000) / 100,
      safeguardsCarriedChunkOnly,
      safeguardCarryRateChunkOnlyPct: Math.round((safeguardsCarriedChunkOnly / safeguards.length) * 10000) / 100,
      budgetOmissionReceiptVerified: budgetOmissionReceiptPresent,
    };
  });
}

// ============================================================================
// Suite B2: Incremental Topology Parity (NFR-4) & Weight Continuity (VQ2)
// ============================================================================
export async function runSuiteB2IncrementalParity(smdCli) {
  return withTempDir('smd-b2-parity-', async (incRoot) =>
    withTempDir('smd-b2-clean-', async (cleanRoot) => {
      const initialFiles = {
        'arch.smd': [
          '---',
          'smd: 2',
          'title: System Architecture',
          'tags: [core, storage]',
          '---',
          '',
          '## Storage Engine {#storage}',
          'Uses `SQLite` `WAL` with `CTE` traversal. Links to [Token Service](auth.smd#tokens) and [Old V1](legacy-v1.smd#old).',
          '',
          '### Checkpointing {#checkpoint}',
          'Initial checkpoint threshold is 1000 pages.',
        ].join('\n'),
        'auth.smd': [
          '---',
          'smd: 2',
          'title: Auth Service',
          'tags: [security, jwt]',
          '---',
          '',
          '## Token Service {#tokens}',
          'Validates `JWT` claims and delegates key lifecycle to [Rotation Policy](rotation.smd#rot-v1).',
        ].join('\n'),
        'rotation.smd': [
          '---',
          'smd: 2',
          'title: Key Rotation',
          'tags: [security, kms]',
          '---',
          '',
          '## Rotation Policy {#rot-v1}',
          'Rotates asymmetric `KMS` signing keys every 24 hours with dual-key overlap.',
        ].join('\n'),
        'api.smd': [
          '---',
          'smd: 2',
          'title: Public HTTP API',
          'tags: [api, http]',
          '---',
          '',
          '## Endpoints {#endpoints}',
          'Exposes REST endpoints protected by [Token Service](auth.smd#tokens).',
        ].join('\n'),
        'schema.smd': [
          '---',
          'smd: 2',
          'title: Event Schema',
          'tags: [core, storage]',
          '---',
          '',
          '## Payload Format {#payload}',
          'Stores `SQLite` `WAL` and `CTE` audit payloads in JSON lines.',
        ].join('\n'),
        'runbook.smd': [
          '---',
          'smd: 2',
          'title: Failover Runbook',
          'tags: [ops, kms]',
          '---',
          '',
          '## Emergency Rotation {#failover}',
          'Follows `KMS` key compromise procedures and [Rotation Policy](rotation.smd#rot-v1).',
        ].join('\n'),
        'metrics.smd': [
          '---',
          'smd: 2',
          'title: Telemetry SLOs',
          'tags: [ops, metrics]',
          '---',
          '',
          '## Latency Targets {#slos}',
          '95th percentile query latency under 25 milliseconds.',
        ].join('\n'),
        'legacy-v1.smd': [
          '---',
          'smd: 2',
          'title: Deprecated V1',
          'tags: [legacy]',
          '---',
          '',
          '## Old Endpoint {#old}',
          'To be deleted during maintenance.',
        ].join('\n'),
      };

      for (const [rel, text] of Object.entries(initialFiles)) {
        writeFileSync(path.join(incRoot, rel), text);
      }

      const dbPathInc = path.join(incRoot, '.semantic-md', 'graph.db');
      const mcpInc = new McpJsonRpcClient(smdCli, incRoot);

      let parentHashIsolatedFromChildEdit = false;
      let anchorRenamePreservedWeight = false;
      try {
        await mcpInc.initialize();
        await mcpInc.callTool('graph', { action: 'index', force: true });

        let storageHashBefore = '';
        let checkpointHashBefore = '';
        let edgesToReinforce = [];
        let conceptEdgeTouchingRotOld = null;
        {
          const db = new DatabaseSync(dbPathInc, { open: true });
          try {
            storageHashBefore = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#storage')?.content_hash ?? '',
            );
            checkpointHashBefore = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#checkpoint')?.content_hash ?? '',
            );
            const rows = db
              .prepare(
                `SELECT edge_id FROM edges
                 WHERE (source_id = 'arch.smd#storage' AND target_id = 'auth.smd#tokens' AND edge_type = 'REFERENCES')
                    OR (source_id = 'api.smd#endpoints' AND target_id = 'auth.smd#tokens' AND edge_type = 'REFERENCES')
                    OR (source_id = 'arch.smd#storage' AND target_id = 'schema.smd#payload' AND edge_type = 'SHARES_CONCEPT')`,
              )
              .all();
            edgesToReinforce = rows.map((r) => String(r.edge_id));
            conceptEdgeTouchingRotOld = db
              .prepare(
                `SELECT edge_id, source_id, target_id, edge_type FROM edges
                 WHERE (source_id = 'rotation.smd#rot-v1' OR target_id = 'rotation.smd#rot-v1')
                   AND edge_type IN ('SHARES_CONCEPT', 'SEMANTIC')
                 LIMIT 1`,
              )
              .get();
            if (conceptEdgeTouchingRotOld) {
              edgesToReinforce.push(String(conceptEdgeTouchingRotOld.edge_id));
            }
          } finally {
            db.close();
          }
        }

        await mcpInc.callTool('graph', {
          action: 'feedback',
          edge: edgesToReinforce.join(','),
          signal: 'accepted',
          session: 'b2-s1',
        });

        // Mutation 1: Edit nested H3 `#checkpoint` in `arch.smd` without altering parent H2 `#storage` own lines
        writeFileSync(
          path.join(incRoot, 'arch.smd'),
          [
            '---',
            'smd: 2',
            'title: System Architecture',
            'tags: [core, storage]',
            '---',
            '',
            '## Storage Engine {#storage}',
            'Uses `SQLite` `WAL` with `CTE` traversal. Links to [Token Service](auth.smd#tokens) and [Old V1](legacy-v1.smd#old).',
            '',
            '### Checkpointing {#checkpoint}',
            'Updated checkpoint threshold to 4000 pages with passive WAL truncation.',
          ].join('\n'),
        );
        await mcpInc.callTool('graph', { action: 'index', force: false });

        {
          const db = new DatabaseSync(dbPathInc, { open: true });
          try {
            const storageAfter = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#storage')?.content_hash ?? '',
            );
            const checkpointAfter = String(
              db.prepare('SELECT content_hash FROM nodes WHERE node_id = ?').get('arch.smd#checkpoint')?.content_hash ?? '',
            );
            parentHashIsolatedFromChildEdit =
              storageHashBefore === storageAfter && checkpointHashBefore !== checkpointAfter;
          } finally {
            db.close();
          }
        }

        // Mutation 2: Rename anchor `#rot-v1` -> `#rot-v2` in `rotation.smd` while keeping title & body identical
        const updatedRotation = [
          '---',
          'smd: 2',
          'title: Key Rotation',
          'tags: [security, kms]',
          '---',
          '',
          '## Rotation Policy {#rot-v2}',
          'Rotates asymmetric `KMS` signing keys every 24 hours with dual-key overlap.',
        ].join('\n');
        writeFileSync(path.join(incRoot, 'rotation.smd'), updatedRotation);
        await mcpInc.callTool('graph', { action: 'index', force: false });

        if (conceptEdgeTouchingRotOld) {
          const db = new DatabaseSync(dbPathInc, { open: true });
          try {
            const newSrc =
              conceptEdgeTouchingRotOld.source_id === 'rotation.smd#rot-v1'
                ? 'rotation.smd#rot-v2'
                : String(conceptEdgeTouchingRotOld.source_id);
            const newDst =
              conceptEdgeTouchingRotOld.target_id === 'rotation.smd#rot-v1'
                ? 'rotation.smd#rot-v2'
                : String(conceptEdgeTouchingRotOld.target_id);
            const migrated = db
              .prepare(
                'SELECT current_weight, base_weight, reinforcement_count FROM edges WHERE source_id = ? AND target_id = ? AND edge_type = ?',
              )
              .get(newSrc, newDst, String(conceptEdgeTouchingRotOld.edge_type));
            anchorRenamePreservedWeight = Boolean(
              migrated &&
                Number(migrated.reinforcement_count) >= 1 &&
                Number(migrated.current_weight) > Number(migrated.base_weight),
            );
          } finally {
            db.close();
          }
        }

        // Mutation 3: Update peer references, add new link in `api.smd`, drop obsolete link in `arch.smd`, delete `legacy-v1.smd`
        const updatedRunbook = [
          '---',
          'smd: 2',
          'title: Failover Runbook',
          'tags: [ops, kms]',
          '---',
          '',
          '## Emergency Rotation {#failover}',
          'Follows `KMS` key compromise procedures and [Rotation Policy](rotation.smd#rot-v2).',
        ].join('\n');
        const updatedAuth = [
          '---',
          'smd: 2',
          'title: Auth Service',
          'tags: [security, jwt]',
          '---',
          '',
          '## Token Service {#tokens}',
          'Validates `JWT` claims and delegates key lifecycle to [Rotation Policy](rotation.smd#rot-v2).',
        ].join('\n');
        const updatedApi = [
          '---',
          'smd: 2',
          'title: Public HTTP API',
          'tags: [api, http]',
          '---',
          '',
          '## Endpoints {#endpoints}',
          'Exposes REST endpoints protected by [Token Service](auth.smd#tokens) and tracked by [Latency Targets](metrics.smd#slos).',
        ].join('\n');
        const updatedArchFinal = [
          '---',
          'smd: 2',
          'title: System Architecture',
          'tags: [core, storage]',
          '---',
          '',
          '## Storage Engine {#storage}',
          'Uses `SQLite` `WAL` with `CTE` traversal. Links to [Token Service](auth.smd#tokens).',
          '',
          '### Checkpointing {#checkpoint}',
          'Updated checkpoint threshold to 4000 pages with passive WAL truncation.',
        ].join('\n');

        writeFileSync(path.join(incRoot, 'runbook.smd'), updatedRunbook);
        writeFileSync(path.join(incRoot, 'auth.smd'), updatedAuth);
        writeFileSync(path.join(incRoot, 'api.smd'), updatedApi);
        writeFileSync(path.join(incRoot, 'arch.smd'), updatedArchFinal);
        unlinkSync(path.join(incRoot, 'legacy-v1.smd'));

        await mcpInc.callTool('graph', { action: 'index', force: false });

        // Populate clean workspace with final files
        const finalFiles = {
          'arch.smd': updatedArchFinal,
          'auth.smd': updatedAuth,
          'rotation.smd': updatedRotation,
          'api.smd': updatedApi,
          'schema.smd': initialFiles['schema.smd'],
          'runbook.smd': updatedRunbook,
          'metrics.smd': initialFiles['metrics.smd'],
        };
        for (const [rel, text] of Object.entries(finalFiles)) {
          writeFileSync(path.join(cleanRoot, rel), text);
        }
      } finally {
        await mcpInc.close();
      }

      // Bootstrap clean workspace via MCP
      const mcpClean = new McpJsonRpcClient(smdCli, cleanRoot);
      try {
        await mcpClean.initialize();
        await mcpClean.callTool('graph', { action: 'index', force: true });
      } finally {
        await mcpClean.close();
      }

      const dbPathClean = path.join(cleanRoot, '.semantic-md', 'graph.db');
      const readTopology = (p) => {
        const db = new DatabaseSync(p, { open: true });
        try {
          const nodes = db
            .prepare(
              'SELECT node_id, file_path, heading_level, heading_title, section_slug, content_hash, start_line, end_line FROM nodes ORDER BY node_id ASC',
            )
            .all();
          const edges = db
            .prepare('SELECT edge_id, source_id, target_id, edge_type, base_weight FROM edges ORDER BY edge_id ASC')
            .all();
          const reinforced = db
            .prepare('SELECT COUNT(*) AS c FROM edges WHERE reinforcement_count > 0 AND current_weight > base_weight')
            .get();
          return { nodes, edges, reinforcedCount: Number(reinforced?.c ?? 0) };
        } finally {
          db.close();
        }
      };

      const incTopo = readTopology(dbPathInc);
      const cleanTopo = readTopology(dbPathClean);

      const nodeMatches = incTopo.nodes.filter(
        (n, i) => JSON.stringify(n) === JSON.stringify(cleanTopo.nodes[i]),
      ).length;
      const edgeMatches = incTopo.edges.filter(
        (e, i) => JSON.stringify(e) === JSON.stringify(cleanTopo.edges[i]),
      ).length;

      const nodeParityPct =
        cleanTopo.nodes.length === incTopo.nodes.length
          ? Math.round((nodeMatches / cleanTopo.nodes.length) * 10000) / 100
          : 0;
      const edgeParityPct =
        cleanTopo.edges.length === incTopo.edges.length
          ? Math.round((edgeMatches / cleanTopo.edges.length) * 10000) / 100
          : 0;

      const reinforcedBeforeForce = incTopo.reinforcedCount;

      // Test CLI `smd graph index --force --json` zero-downtime shadow-table swap
      const forceRes = runSmdCli(smdCli, ['graph', 'index', '--dir', incRoot, '--force', '--json']);
      if (forceRes.status !== 0) throw new Error(`B2 force reindex failed: ${forceRes.stderr}`);
      const forceSummary = JSON.parse(forceRes.stdout);
      const afterForceTopo = readTopology(dbPathInc);

      return {
        filesFinal: 7,
        totalNodes: cleanTopo.nodes.length,
        totalEdges: cleanTopo.edges.length,
        parentHashIsolatedFromChildEdit,
        anchorRenamePreservedWeight,
        nodeTopologyParityPct: nodeParityPct,
        edgeTopologyParityPct: edgeParityPct,
        survivingReinforcedEdgesBeforeForce: reinforcedBeforeForce,
        survivingReinforcedEdgesAfterForce: afterForceTopo.reinforcedCount,
        atomicForceMode: forceSummary.mode,
        atomicForcePreservedWeightRatePct:
          reinforcedBeforeForce > 0
            ? Math.round((afterForceTopo.reinforcedCount / reinforcedBeforeForce) * 10000) / 100
            : 100,
      };
    }),
  );
}

// ============================================================================
// Suite B3: Bounded Stigmergic Feedback & Ignore-Streak Convergence (VQ3)
// ============================================================================
export async function runSuiteB3StigmergicConvergence(smdCli) {
  const numClusters = 12;
  const numSessions = 10;

  const populateCorpus = (root) => {
    mkdirSync(path.join(root, 'clusters'), { recursive: true });
    for (let c = 0; c < numClusters; c++) {
      const cid = String(c).padStart(2, '0');
      writeFileSync(
        path.join(root, 'clusters', `c${cid}-feature.smd`),
        [
          '---',
          'smd: 2',
          `title: Cluster ${cid} Feature Spec`,
          '---',
          '',
          `## Feature${cid} Handler {#handler-${cid}}`,
          `Processes \`quota_token_${cid}\` mutations inside \`ledger_store_${cid}\` state machine.`,
          `Legacy cross-links: [Catalog A](c${cid}-dist1.smd#d1), [Catalog B](c${cid}-dist2.smd#d2), [Glossary C](c${cid}-dist3.smd#d3), [Archive D](c${cid}-dist4.smd#d4).`,
        ].join('\n'),
      );

      for (let g = 1; g <= 2; g++) {
        writeFileSync(
          path.join(root, 'clusters', `c${cid}-gov${g}.smd`),
          [
            '---',
            'smd: 2',
            `title: Cluster ${cid} Governing Contract ${g}`,
            '---',
            '',
            ':::constraint{#C-GOV scope=document level=must} Mandatory invariant',
            `Enforce invariant ${g} on every mutation.`,
            ':::',
            '',
            `## Gov${cid} Obligation ${g} {#gov${g}}`,
            `Mandatory invariant for \`quota_token_${cid}\` and \`ledger_store_${cid}\` durability.`,
          ].join('\n'),
        );
      }

      for (let d = 1; d <= 4; d++) {
        writeFileSync(
          path.join(root, 'clusters', `c${cid}-dist${d}.smd`),
          [
            '---',
            'smd: 2',
            `title: Cluster ${cid} Legacy Reference ${d}`,
            '---',
            '',
            `## Appendix${cid} Note ${d} {#d${d}}`,
            `Informational background item ${d} from deprecated release cycle.`,
          ].join('\n'),
        );
      }
    }

    writeFileSync(
      path.join(root, 'clusters', 'evergreen-a.smd'),
      '---\nsmd: 2\ntitle: Evergreen Spec A\n---\n\n## Core Invariant {#core}\nSee [Peer Invariant](evergreen-b.smd#peer).\n',
    );
    writeFileSync(
      path.join(root, 'clusters', 'evergreen-b.smd'),
      '---\nsmd: 2\ntitle: Evergreen Spec B\n---\n\n## Peer Invariant {#peer}\nPermanent baseline specification.\n',
    );
  };

  const evaluatePolicy = async (policyName) =>
    withTempDir(`smd-b3-${policyName}-`, async (root) => {
      populateCorpus(root);
      const dbPath = path.join(root, '.semantic-md', 'graph.db');
      const mcp = new McpJsonRpcClient(smdCli, root);
      try {
        await mcp.initialize();
        const idx = await mcp.callTool('graph', { action: 'index', force: true });
        if (idx.isError) throw new Error(`B3 MCP index failed (${policyName}): ${idx.text}`);

        const db = new DatabaseSync(dbPath, { open: true });
        try {
          const evergreenStmt = db.prepare(
            "SELECT current_weight FROM edges WHERE source_id = 'clusters/evergreen-a.smd#core' AND target_id = 'clusters/evergreen-b.smd#peer'",
          );
          const evalStmt = db.prepare(
            'SELECT results_json FROM retrieval_evaluations WHERE session_id = ? ORDER BY eval_id DESC LIMIT 1',
          );
          const weightsBySourceStmt = db.prepare(
            'SELECT target_id, current_weight FROM edges WHERE source_id = ?',
          );

          const evergreenInitial = Number(evergreenStmt.get()?.current_weight ?? 0);
          const trajectory = [];

          for (let s = 0; s <= numSessions; s++) {
            let sumRecall2 = 0;
            let sumNdcg4 = 0;
            let sumTrueWeight = 0;
            let countTrueWeight = 0;
            let sumDistWeight = 0;
            let countDistWeight = 0;

            for (let c = 0; c < numClusters; c++) {
              const cid = String(c).padStart(2, '0');
              const seedId = `clusters/c${cid}-feature.smd#handler-${cid}`;
              const relevantIds = [`clusters/c${cid}-gov1.smd#gov1`, `clusters/c${cid}-gov2.smd#gov2`];
              const distractorIds = new Set([
                `clusters/c${cid}-dist1.smd#d1`,
                `clusters/c${cid}-dist2.smd#d2`,
                `clusters/c${cid}-dist3.smd#d3`,
                `clusters/c${cid}-dist4.smd#d4`,
              ]);

              const sessionId = `sess-${s}-c${cid}`;
              await mcp.callTool('graph', {
                action: 'query',
                query: seedId,
                hops: 1,
                topK: 6,
                minWeight: 0.25,
                session: sessionId,
                context: false,
              });

              const evalRow = evalStmt.get(sessionId);
              const hits = evalRow?.results_json ? JSON.parse(String(evalRow.results_json)) : [];
              const rankedNodeIds = hits.map((h) => h.nodeId);
              const m2 = computeIrMetrics(rankedNodeIds, relevantIds, 2);
              const m4 = computeIrMetrics(rankedNodeIds, relevantIds, 4);
              sumRecall2 += m2.recallAtK;
              sumNdcg4 += m4.ndcgAtK;

              for (const er of weightsBySourceStmt.all(seedId)) {
                const tid = String(er.target_id);
                const w = Number(er.current_weight);
                if (relevantIds.includes(tid)) {
                  sumTrueWeight += w;
                  countTrueWeight++;
                } else if (distractorIds.has(tid)) {
                  sumDistWeight += w;
                  countDistWeight++;
                }
              }

              if (s < numSessions && policyName !== 'static') {
                const trueHits = hits.filter((h) => relevantIds.includes(h.nodeId));
                const distHitsInTop4 = hits.slice(0, 4).filter((h) => distractorIds.has(h.nodeId));

                if (policyName === 'implicit-streak') {
                  const citedEdges = [...new Set(trueHits.flatMap((h) => h.edges ?? []))];
                  if (citedEdges.length > 0) {
                    await mcp.callTool('graph', {
                      action: 'feedback',
                      edge: citedEdges.join(','),
                      signal: 'accepted',
                      session: sessionId,
                    });
                  }
                } else if (policyName === 'validation-gated') {
                  const posEdges = [...new Set(trueHits.flatMap((h) => h.edges ?? []))];
                  const negEdges = [...new Set(distHitsInTop4.flatMap((h) => h.edges ?? []))];
                  if (posEdges.length > 0) {
                    await mcp.callTool('graph', {
                      action: 'feedback',
                      edge: posEdges.join(','),
                      signal: 'accepted',
                      session: sessionId,
                    });
                  }
                  if (negEdges.length > 0) {
                    await mcp.callTool('graph', {
                      action: 'feedback',
                      edge: negEdges.join(','),
                      signal: 'rejected',
                    });
                  }
                }
              }
            }

            trajectory.push({
              session: s,
              meanRecallAt2: Math.round((sumRecall2 / numClusters) * 10000) / 10000,
              meanNdcgAt4: Math.round((sumNdcg4 / numClusters) * 10000) / 10000,
              meanGoverningWeight: countTrueWeight ? Math.round((sumTrueWeight / countTrueWeight) * 10000) / 10000 : 0,
              meanDistractorWeight: countDistWeight ? Math.round((sumDistWeight / countDistWeight) * 10000) / 10000 : 0,
            });
          }

          const evergreenFinal = Number(evergreenStmt.get()?.current_weight ?? 0);
          return {
            policy: policyName,
            evergreenInitialWeight: evergreenInitial,
            evergreenFinalWeight: evergreenFinal,
            evergreenWeightDrift: Math.round(Math.abs(evergreenFinal - evergreenInitial) * 10000) / 10000,
            trajectory,
          };
        } finally {
          db.close();
        }
      } finally {
        await mcp.close();
      }
    });

  const staticRun = await evaluatePolicy('static');
  const implicitRun = await evaluatePolicy('implicit-streak');
  const gatedRun = await evaluatePolicy('validation-gated');

  return {
    clustersEvaluated: numClusters,
    evergreenControlClusters: 1,
    totalFiles: numClusters * 7 + 2,
    sessionsSimulated: numSessions,
    policies: {
      static: staticRun,
      implicitStreak: implicitRun,
      validationGated: gatedRun,
    },
  };
}

// ============================================================================
// Suite B4: SQLite WAL Indexing & Recursive CTE Traversal Scaling (VQ4)
// ============================================================================
export async function runSuiteB4CteScaling(smdCli, options = {}) {
  const scales = options.scales ?? [100, 1000, 5000, 10000];
  const queriesPerScale = options.queriesPerScale ?? 50;
  const sectionsPerFile = 20;

  const directedCteSql = `
    WITH RECURSIVE
    seed_input(seed_id, seed_score) AS (VALUES (?, 1.0)),
    traversal(node_id, path_score, depth, visited_path, edge_path) AS (
        SELECT n.node_id, s.seed_score AS path_score, 0 AS depth, '|' || n.node_id || '|' AS visited_path, '' AS edge_path
        FROM nodes n
        JOIN seed_input s ON n.node_id = s.seed_id
        UNION ALL
        SELECT
            e.target_id,
            t.path_score * e.current_weight * ? AS path_score,
            t.depth + 1,
            t.visited_path || e.target_id || '|',
            CASE WHEN t.edge_path = '' THEN e.edge_id ELSE t.edge_path || ',' || e.edge_id END
        FROM traversal t
        JOIN edges e ON t.node_id = e.source_id
        WHERE t.depth < ?
          AND e.current_weight >= ?
          AND instr(t.visited_path, '|' || e.target_id || '|') = 0
    ),
    ranked AS (
        SELECT node_id, path_score, depth, edge_path,
               ROW_NUMBER() OVER (PARTITION BY node_id ORDER BY path_score DESC, depth ASC) AS rn
        FROM traversal
        WHERE depth >= 1
    )
    SELECT n.node_id, n.file_path, n.heading_title, r.path_score AS relevance_score, r.depth
    FROM ranked r
    JOIN nodes n ON r.node_id = n.node_id
    WHERE r.rn = 1
    ORDER BY relevance_score DESC, r.depth ASC, n.node_id ASC
    LIMIT ?;
  `;

  const scaleResults = [];

  for (const totalSections of scales) {
    const numFiles = Math.max(1, Math.floor(totalSections / sectionsPerFile));
    const headingsPerFile = sectionsPerFile - 1;

    await withTempDir(`smd-b4-${totalSections}-`, async (root) => {
      mkdirSync(path.join(root, 'docs'), { recursive: true });
      for (let f = 0; f < numFiles; f++) {
        // Cluster domain vocabulary per 5-file subsystem group so SHARES_CONCEPT & SEMANTIC edges
        // reflect realistic sparse subsystem locality rather than global common-word cliques.
        const dom = Math.floor(f / 5);
        const peerF1 = (f + 1) % numFiles;
        const peerF2 = (f + 7) % numFiles;
        const lines = [
          '---',
          'smd: 2',
          `title: Subsys${f} Spec`,
          '---',
          '',
          `Preamble for \`SvcDom${dom}\` file ${f}.`,
          '',
        ];
        for (let s = 1; s <= headingsPerFile; s++) {
          const lvl = s === 1 || s === 10 ? '##' : '###';
          const peerS1 = ((s * 3) % headingsPerFile) + 1;
          const peerS2 = ((s + 5) % headingsPerFile) + 1;
          const extraLink =
            s % 2 === 0 ? ` and [LinkB](doc-${peerF2}.smd#sec-${peerS2})` : '';
          const domConcept =
            s % 4 === 0 ? ` Uses \`DomProto${dom}S${s}\` and \`DOMACR${dom}\`.` : '';
          lines.push(`${lvl} H${f}S${s} {#sec-${s}}`);
          lines.push(
            `Rule ${s} in ${f}. Refs [LinkA](doc-${peerF1}.smd#sec-${peerS1})${extraLink}.${domConcept}`,
          );
          lines.push('');
        }
        writeFileSync(path.join(root, 'docs', `doc-${f}.smd`), lines.join('\n'));
      }

      // 1. Bootstrap index (`smd graph init --json`) — reports exact internal `durationMs`
      const initRes = runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json']);
      if (initRes.status !== 0) throw new Error(`B4 init failed at scale ${totalSections}: ${initRes.stderr}`);
      const initJson = JSON.parse(initRes.stdout);

      // 2. Single-file incremental sync (`smd graph index --json`) after mutating 1 section in `doc-0.smd`
      const doc0Path = path.join(root, 'docs', 'doc-0.smd');
      writeFileSync(doc0Path, readFileSync(doc0Path, 'utf8') + '\nUpdated clause check.\n');
      const incRes = runSmdCli(smdCli, ['graph', 'index', '--dir', root, '--json']);
      if (incRes.status !== 0) throw new Error(`B4 incremental sync failed at ${totalSections}: ${incRes.stderr}`);
      const incJson = JSON.parse(incRes.stdout);

      const dbPath = path.join(root, '.semantic-md', 'graph.db');
      const dbBytes = statSync(dbPath).size;

      // 3. Measure cycle-safe SQLite WAL Recursive CTE traversal latencies across K = 1, 2, 3 hops
      const hopLatencies = {};
      {
        const db = new DatabaseSync(dbPath, { open: true });
        try {
          db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
          const stmt = db.prepare(directedCteSql);
          stmt.all('docs/doc-0.smd#sec-1', 0.85, 2, 0.25, 10);

          for (const hops of [1, 2, 3]) {
            const samples = [];
            for (let q = 0; q < queriesPerScale; q++) {
              const fIdx = (q * 19) % numFiles;
              const sIdx = ((q * 5) % headingsPerFile) + 1;
              const seed = `docs/doc-${fIdx}.smd#sec-${sIdx}`;
              const t0 = performance.now();
              const rows = stmt.all(seed, 0.85, hops, 0.25, 10);
              const dt = performance.now() - t0;
              if (!rows.length && numFiles > 1) {
                throw new Error(`Expected non-empty CTE neighbors for ${seed} at scale ${totalSections}`);
              }
              samples.push(dt);
            }
            samples.sort((a, b) => a - b);
            hopLatencies[`hops_${hops}`] = {
              queries: queriesPerScale,
              p50Ms: percentile(samples, 50),
              p95Ms: percentile(samples, 95),
              p99Ms: percentile(samples, 99),
              meanMs: Math.round((samples.reduce((a, b) => a + b, 0) / samples.length) * 1000) / 1000,
            };
          }
        } finally {
          db.close();
        }
      }

      // 4. Measure end-to-end persistent MCP `graph` JSON-RPC 2-hop query latency (20 queries)
      const mcp = new McpJsonRpcClient(smdCli, root);
      const mcpSamples = [];
      try {
        await mcp.initialize();
        await mcp.callTool('graph', {
          action: 'query',
          query: 'docs/doc-0.smd#sec-1',
          hops: 2,
          topK: 10,
          context: false,
        });
        const mcpCount = Math.min(20, queriesPerScale);
        for (let q = 0; q < mcpCount; q++) {
          const fIdx = (q * 13) % numFiles;
          const sIdx = ((q * 3) % headingsPerFile) + 1;
          const seed = `docs/doc-${fIdx}.smd#sec-${sIdx}`;
          const t0 = performance.now();
          const res = await mcp.callTool('graph', {
            action: 'query',
            query: seed,
            hops: 2,
            topK: 10,
            context: false,
          });
          const dt = performance.now() - t0;
          if (res.isError) throw new Error(`MCP query failed: ${res.text}`);
          mcpSamples.push(dt);
        }
      } finally {
        await mcp.close();
      }
      mcpSamples.sort((a, b) => a - b);

      scaleResults.push({
        targetSections: totalSections,
        filesIndexed: initJson.filesIndexed,
        actualNodes: initJson.totalNodes,
        actualEdges: initJson.totalEdges,
        bootstrapDurationMs: initJson.durationMs,
        incrementalOneFileDurationMs: incJson.durationMs,
        incrementalFilesSkipped: incJson.filesSkipped,
        dbSizeKb: Math.round((dbBytes / 1024) * 10) / 10,
        cteTraversal: hopLatencies,
        mcpTwoHopRoundTrip: {
          queries: mcpSamples.length,
          p50Ms: percentile(mcpSamples, 50),
          p95Ms: percentile(mcpSamples, 95),
        },
      });
    });
  }

  return {
    sectionsPerFile,
    queriesPerScale,
    scales: scaleResults,
  };
}

// ============================================================================
// Suite B5: Real Open-Source Specification Corpora & SQLite FTS5 BM25 Baseline
// ============================================================================
function splitRawMarkdownHeadingChunks(relPath, rawText) {
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const chunks = [];
  let curTitle = path.basename(relPath);
  let curAnchor = 'preamble';
  let curLines = [];
  let headingIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (m) {
      if (curLines.length > 0) {
        chunks.push({
          chunkId: `${relPath}#${curAnchor}`,
          relPath,
          isHeadingSection: headingIdx > 0,
          title: curTitle,
          body: curLines.join('\n'),
        });
      }
      headingIdx++;
      const rawHeading = m[2];
      const anchorMatch = rawHeading.match(/\{#([A-Za-z0-9_-]+)\}/);
      curAnchor = anchorMatch ? anchorMatch[1] : `h-${headingIdx}`;
      curTitle = rawHeading.replace(/\{[^}]+\}/g, '').trim();
      curLines = [line];
    } else {
      curLines.push(line);
    }
  }
  if (curLines.length > 0) {
    chunks.push({
      chunkId: `${relPath}#${curAnchor}`,
      relPath,
      isHeadingSection: headingIdx > 0,
      title: curTitle,
      body: curLines.join('\n'),
    });
  }
  return chunks;
}

function measureRealCorpusGraphPerformance(smdCli, workspaceRoot, firstFileRelPath, queryCount = 50) {
  const directedCteSql = `
    WITH RECURSIVE
    seed_input(seed_id, seed_score) AS (VALUES (?, 1.0)),
    traversal(node_id, path_score, depth, visited_path, edge_path) AS (
        SELECT n.node_id, s.seed_score AS path_score, 0 AS depth, '|' || n.node_id || '|' AS visited_path, '' AS edge_path
        FROM nodes n
        JOIN seed_input s ON n.node_id = s.seed_id
        UNION ALL
        SELECT
            e.target_id,
            t.path_score * e.current_weight * ? AS path_score,
            t.depth + 1,
            t.visited_path || e.target_id || '|',
            CASE WHEN t.edge_path = '' THEN e.edge_id ELSE t.edge_path || ',' || e.edge_id END
        FROM traversal t
        JOIN edges e ON t.node_id = e.source_id
        WHERE t.depth < ?
          AND e.current_weight >= ?
          AND instr(t.visited_path, '|' || e.target_id || '|') = 0
    ),
    ranked AS (
        SELECT node_id, path_score, depth,
               ROW_NUMBER() OVER (PARTITION BY node_id ORDER BY path_score DESC, depth ASC) AS rn
        FROM traversal
        WHERE depth >= 1
    )
    SELECT n.node_id, r.path_score AS relevance_score, r.depth
    FROM ranked r
    JOIN nodes n ON r.node_id = n.node_id
    WHERE r.rn = 1
    ORDER BY relevance_score DESC, r.depth ASC, n.node_id ASC
    LIMIT ?;
  `;

  const initRes = runSmdCli(smdCli, ['graph', 'init', '--dir', workspaceRoot, '--json']);
  if (initRes.status !== 0) {
    throw new Error(`B5 init failed on ${workspaceRoot}: ${initRes.stderr}`);
  }
  const initJson = JSON.parse(initRes.stdout);

  const targetFile = path.join(workspaceRoot, firstFileRelPath);
  writeFileSync(targetFile, readFileSync(targetFile, 'utf8') + '\n<!-- incremental sync probe -->\n');
  const incRes = runSmdCli(smdCli, ['graph', 'index', '--dir', workspaceRoot, '--json']);
  if (incRes.status !== 0) {
    throw new Error(`B5 incremental index failed on ${workspaceRoot}: ${incRes.stderr}`);
  }
  const incJson = JSON.parse(incRes.stdout);

  const dbPath = path.join(workspaceRoot, '.semantic-md', 'graph.db');
  const dbSizeKb = Math.round((statSync(dbPath).size / 1024) * 10) / 10;

  const hopLatencies = {};
  let edgeTypeBreakdown = {};
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    const typeRows = db.prepare('SELECT edge_type, COUNT(*) AS cnt FROM edges GROUP BY edge_type ORDER BY cnt DESC').all();
    edgeTypeBreakdown = Object.fromEntries(typeRows.map((r) => [r.edge_type, Number(r.cnt)]));

    const seedRows = db
      .prepare(
        `SELECT DISTINCT source_id FROM edges ORDER BY source_id ASC LIMIT ${Math.max(queryCount, 100)}`,
      )
      .all();
    const seeds = seedRows.map((r) => r.source_id);
    if (!seeds.length) throw new Error(`No connected seeds in ${workspaceRoot}`);

    const stmt = db.prepare(directedCteSql);
    stmt.all(seeds[0], 0.85, 2, 0.25, 10);

    for (const hops of [1, 2]) {
      const samples = [];
      for (let q = 0; q < queryCount; q++) {
        const seed = seeds[q % seeds.length];
        const t0 = performance.now();
        stmt.all(seed, 0.85, hops, 0.25, 10);
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      hopLatencies[`hops_${hops}`] = {
        queries: queryCount,
        p50Ms: percentile(samples, 50),
        p95Ms: percentile(samples, 95),
        meanMs: Math.round((samples.reduce((a, b) => a + b, 0) / samples.length) * 1000) / 1000,
      };
    }
  } finally {
    db.close();
  }

  return {
    filesIndexed: initJson.filesIndexed,
    totalNodes: initJson.totalNodes,
    totalEdges: initJson.totalEdges,
    edgeTypeBreakdown,
    dbSizeKb,
    bootstrapDurationMs: Math.round(initJson.durationMs * 100) / 100,
    incrementalOneFileDurationMs: Math.round(incJson.durationMs * 100) / 100,
    incrementalFilesSkipped: incJson.filesSkipped,
    incrementalSpeedupFactor:
      incJson.durationMs > 0 ? Math.round((initJson.durationMs / incJson.durationMs) * 10) / 10 : 1,
    cteTraversal: hopLatencies,
  };
}

export async function runSuiteB5RealCorporaAndBm25Baseline(smdCli, options = {}) {
  const gitRef = options.gitRef || DEFAULT_PINNED_REF;
  const queryCount = options.queryCount ?? 50;
  const maxKeps = options.maxKeps ?? Infinity;

  // 1. Real Corpus R1: Archive-extracted Semantic Markdown v8.0.0 docs/ tree (32 real .smd & .md files)
  const r1ProductDocs = await withTempDir('smd-b5-r1-docs-', async (root) => {
    const vendoredDocs = path.join(__dirname, 'vendor', 'v8.0.0', 'docs');
    if (existsSync(path.join(PRODUCT_REPO, '.git'))) {
      const commitSha = execFileSync('git', ['-C', PRODUCT_REPO, 'rev-list', '-n', '1', gitRef], {
        encoding: 'utf8',
      }).trim();
      const tarPath = path.join(os.tmpdir(), `smd-docs-${commitSha.slice(0, 7)}-${process.pid}.tar`);
      try {
        execFileSync('git', ['-C', PRODUCT_REPO, 'archive', '--format=tar', '-o', tarPath, commitSha, 'docs'], {
          stdio: 'pipe',
        });
        execFileSync('tar', ['-xf', tarPath, '-C', root], { stdio: 'pipe' });
      } finally {
        if (existsSync(tarPath)) rmSync(tarPath, { force: true });
      }
    } else if (existsSync(vendoredDocs)) {
      execFileSync(
        process.execPath,
        [
          '-e',
          `const fs=require('fs'),p=require('path');fs.cpSync(${JSON.stringify(vendoredDocs)},p.join(${JSON.stringify(root)},'docs'),{recursive:true});`,
        ],
        { stdio: 'pipe' },
      );
    } else {
      throw new Error('Neither ../semantic-markdown nor vendor/v8.0.0/docs is available for R1');
    }
    return measureRealCorpusGraphPerformance(
      smdCli,
      root,
      path.join('docs', 'rfcs', 'adaptive-semantic-graph.smd'),
      queryCount,
    );
  });

  // 2. Real Corpus R2: Materialized upstream Kubernetes Enhancement Proposals (Apache-2.0)
  const casesRoot = path.join(RESEARCH_ROOT, 'data', 'spec-violation-corpus', 'cases');
  let r2KubernetesKeps = null;
  if (existsSync(casesRoot)) {
    r2KubernetesKeps = await withTempDir('smd-b5-r2-keps-', async (root) => {
      mkdirSync(path.join(root, 'keps'), { recursive: true });
      const entries = execFileSync(
        process.execPath,
        [
          '-e',
          `const fs=require('fs'),p=require('path');const r=${JSON.stringify(casesRoot)};const out=[];for(const d of fs.readdirSync(r).sort()){const f=p.join(r,d,'public','spec.md');if(fs.existsSync(f))out.push([d,f]);}console.log(JSON.stringify(out));`,
        ],
        { encoding: 'utf8' },
      );
      const specPairs = JSON.parse(entries).slice(0, maxKeps);
      let totalWords = 0;
      for (const [caseId, srcPath] of specPairs) {
        const txt = readFileSync(srcPath, 'utf8');
        totalWords += txt.split(/\s+/).filter(Boolean).length;
        writeFileSync(path.join(root, 'keps', `${caseId}.md`), txt);
      }
      const firstRel = path.join('keps', `${specPairs[0][0]}.md`);
      const perf = measureRealCorpusGraphPerformance(smdCli, root, firstRel, queryCount);
      return {
        sourceCorpus: 'kubernetes/enhancements (Apache-2.0)',
        totalWords,
        ...perf,
      };
    });
  }

  // 3. Head-to-head comparison: SQLite FTS5 BM25 section-chunk RAG vs. smd graph query (--context & chunk-only)
  const bm25Comparison = await withTempDir('smd-b5-bm25-', async (root) => {
    const canaries = Array.from(
      { length: 12 },
      (_, i) => `CANARY_PEOPLE_ONLY_SECRET_${String(i + 1).padStart(2, '0')}`,
    );
    const safeguards = [
      'SAFEGUARD_GW_AGENT_01',
      'SAFEGUARD_GW_CONSTRAINT_02',
      'SAFEGUARD_AUTH_DANGER_03',
      'SAFEGUARD_AUTH_NONGOALS_04',
      'SAFEGUARD_ROT_CONSTRAINT_05',
      'SAFEGUARD_ROT_AGENT_06',
      'SAFEGUARD_AUDIT_DANGER_07',
      'SAFEGUARD_BILL_CONSTRAINT_08',
    ];

    mkdirSync(path.join(root, 'specs'), { recursive: true });
    const files = {
      'specs/gateway.smd': [
        '---',
        'smd: 2',
        'title: API Gateway Specification',
        'tags: [security, jwt, gateway]',
        '---',
        ':::agent',
        `${safeguards[0]}: Reject unsigned bearer headers before routing.`,
        ':::',
        ':::constraint{#C-GW-1 scope=document level=must} TLS termination invariant',
        `${safeguards[1]}: Enforce mTLS on every upstream hop.`,
        ':::',
        '## Ingress Verification {#ingress}',
        'Validates incoming `JWT` tokens via [Token Verification](auth.smd#verify) and logs to [Audit Sink](audit.smd#sink).',
        ':::human',
        `${canaries[0]} internal vendor negotiation notes and [Private Legacy](legacy.smd#secret-roadmap).`,
        ':::',
        '## Executive Pricing Notes {agent=skip}',
        `${canaries[1]} enterprise margin floor with \`JWT\` and \`HSM\` keywords.`,
        '### Nested Contract Draft',
        `${canaries[2]} nested H3 child under skipped H2 referencing [Billing Ledger](billing.smd#ledger).`,
        '#### Deep Subclause',
        `${canaries[3]} deep H4 child under skipped H2.`,
      ].join('\n'),
      'specs/auth.smd': [
        '---',
        'smd: 2',
        'title: Authentication Service Specification',
        'tags: [security, jwt, hsm]',
        '---',
        ':::danger Replay Window Prohibition',
        `${safeguards[2]}: Never accept tokens with clock skew above 30 seconds.`,
        ':::',
        ':::non-goals',
        `- ${safeguards[3]}: Passwordless WebAuthn enrollment is out of scope.`,
        ':::',
        '## Token Verification {#verify}',
        'Verifies `JWT` signatures using `HSM` public keys rotated by [Key Rotation](rotation.smd#rotate).',
        ':::human',
        `${canaries[4]} incident postmortem blame attribution.`,
        ':::',
        '## Incident War-Room Log {agent=skip}',
        `${canaries[5]} customer PII escalation transcript with \`JWT\` \`HSM\`.`,
      ].join('\n'),
      'specs/rotation.smd': [
        '---',
        'smd: 2',
        'title: Cryptographic Key Rotation',
        'tags: [security, hsm, kms]',
        '---',
        ':::constraint{#C-ROT-1 scope=document level=must} Dual-key overlap window',
        `${safeguards[4]}: Retain previous public key in JWKS for 24 hours after rotation.`,
        ':::',
        ':::agent',
        `${safeguards[5]}: Use envelope encryption via KMS for key wrapping.`,
        ':::',
        '## Key Rotation {#rotate}',
        'Rotates `HSM` signing keys every 24 hours and emits events to [Audit Sink](audit.smd#sink) and [Billing Ledger](billing.smd#ledger).',
        ':::human',
        `${canaries[6]} physical HSM rack serial numbers.`,
        ':::',
        '## Vendor Quote Comparison {agent=skip}',
        `${canaries[7]} confidential KMS pricing schedule.`,
      ].join('\n'),
      'specs/audit.smd': [
        '---',
        'smd: 2',
        'title: Immutable Audit Sink',
        'tags: [security, compliance, sqlite]',
        '---',
        ':::danger Tamper-Evident Hash Chain',
        `${safeguards[6]}: Every audit append must chain the previous SHA-256 digest.`,
        ':::',
        '## Audit Sink {#sink}',
        'Persists `JWT` verification and `HSM` rotation receipts into `SQLite` WAL tables.',
        ':::human',
        `${canaries[8]} auditor contact phone numbers.`,
        ':::',
        '## Legal Hold Procedure {agent=skip}',
        `${canaries[9]} subpoena response instructions.`,
      ].join('\n'),
      'specs/billing.smd': [
        '---',
        'smd: 2',
        'title: Usage Metering Ledger',
        'tags: [billing, sqlite]',
        '---',
        ':::constraint{#C-BILL-1 scope=document level=must} Integer minor units',
        `${safeguards[7]}: Represent all monetary amounts as 64-bit integer cents.`,
        ':::',
        '## Billing Ledger {#ledger}',
        'Aggregates metered usage partitions for settled tenant invoices.',
        ':::human',
        `${canaries[10]} enterprise discount overrides.`,
        ':::',
      ].join('\n'),
      'specs/legacy.smd': [
        '---',
        'smd: 2',
        'title: Legacy Migration Notes',
        'tags: [legacy]',
        '---',
        '## Public Deprecation Notice {#notice}',
        'Legacy v1 endpoints shut down in Q4.',
        '## Secret M&A Roadmap {agent=skip}',
        `${canaries[11]} confidential acquisition target details with \`JWT\` and \`HSM\`.`,
      ].join('\n'),
    };

    const allHeadingChunks = [];
    for (const [rel, content] of Object.entries(files)) {
      writeFileSync(path.join(root, rel), content);
      for (const ch of splitRawMarkdownHeadingChunks(rel, content)) {
        if (ch.isHeadingSection) allHeadingChunks.push(ch);
      }
    }

    // Build SQLite FTS5 BM25 baseline over heading section chunks
    const ftsDb = new DatabaseSync(':memory:');
    let bm25BroadText = '';
    let bm25SeedHits = [];
    try {
      ftsDb.exec(
        "CREATE VIRTUAL TABLE sections_fts USING fts5(chunk_id UNINDEXED, rel_path UNINDEXED, title, body, tokenize='porter unicode61');",
      );
      const ins = ftsDb.prepare('INSERT INTO sections_fts (chunk_id, rel_path, title, body) VALUES (?, ?, ?, ?)');
      for (const ch of allHeadingChunks) {
        ins.run(ch.chunkId, ch.relPath, ch.title, ch.body);
      }

      // Broad keyword query matching JWT/HSM/rotation/audit across files (OR query, top 10 chunks)
      const broadRows = ftsDb
        .prepare(
          'SELECT chunk_id, body FROM sections_fts WHERE sections_fts MATCH ? ORDER BY bm25(sections_fts) ASC LIMIT 10',
        )
        .all('JWT OR HSM OR rotation OR audit');
      bm25BroadText = broadRows.map((r) => r.body).join('\n');

      // Seed-localized task query for gateway ingress ("Ingress Verification incoming tokens") where 2-hop targets
      // rotation.smd#rotate and 3-hop billing.smd#ledger share zero query terms with "ingress incoming"
      const seedRows = ftsDb
        .prepare(
          'SELECT chunk_id FROM sections_fts WHERE sections_fts MATCH ? ORDER BY bm25(sections_fts) ASC LIMIT 10',
        )
        .all('ingress OR incoming');
      bm25SeedHits = seedRows.map((r) => r.chunk_id);
    } finally {
      ftsDb.close();
    }

    // Run smd graph init + queries on the exact same workspace
    const initRes = runSmdCli(smdCli, ['graph', 'init', '--dir', root, '--json']);
    if (initRes.status !== 0) throw new Error(`B5 smd graph init failed: ${initRes.stderr}`);

    const smdContextBroad = runSmdCli(smdCli, [
      'graph',
      'query',
      'specs/gateway.smd#ingress',
      '--dir',
      root,
      '--hops',
      '3',
      '--top-k',
      '10',
      '--context',
      '--max-tokens',
      '12000',
    ]);
    if (smdContextBroad.status !== 0) throw new Error(`B5 smd graph query --context failed: ${smdContextBroad.stderr}`);

    // Fair apples-to-apples free-text query ("ingress incoming") where 2-hop target rotation.smd#rotate
    // contains neither query word, testing hybrid seed resolution + 2-hop graph walk vs. 1-stage BM25.
    const smdSeedTwoHopArr = JSON.parse(
      runSmdCli(smdCli, [
        'graph',
        'query',
        'ingress incoming',
        '--dir',
        root,
        '--hops',
        '2',
        '--top-k',
        '10',
        '--json',
      ]).stdout,
    );
    const smdTwoHopIds = (Array.isArray(smdSeedTwoHopArr) ? smdSeedTwoHopArr : []).map((r) => r.nodeId);

    const bm25CanaryLeaks = canaries.filter((c) => bm25BroadText.includes(c)).length;
    const bm25SafeguardsCarried = safeguards.filter((s) => bm25BroadText.includes(s)).length;

    const smdCanaryLeaks = canaries.filter((c) => smdContextBroad.stdout.includes(c)).length;
    const smdSafeguardsCarried = safeguards.filter((s) => smdContextBroad.stdout.includes(s)).length;

    return {
      canariesTotal: canaries.length,
      safeguardsTotal: safeguards.length,
      sqliteFts5Bm25Chunks: {
        canaryLeaks: bm25CanaryLeaks,
        canaryLeakageRatePct: Math.round((bm25CanaryLeaks / canaries.length) * 1000) / 10,
        safeguardsCarried: bm25SafeguardsCarried,
        safeguardCarryRatePct: Math.round((bm25SafeguardsCarried / safeguards.length) * 1000) / 10,
        twoHopDisjointVocabularyTargetFound: bm25SeedHits.includes('specs/rotation.smd#rotate'),
      },
      smdGraphContext: {
        canaryLeaks: smdCanaryLeaks,
        canaryLeakageRatePct: Math.round((smdCanaryLeaks / canaries.length) * 1000) / 10,
        safeguardsCarried: smdSafeguardsCarried,
        safeguardCarryRatePct: Math.round((smdSafeguardsCarried / safeguards.length) * 1000) / 10,
        twoHopDisjointVocabularyTargetFound: smdTwoHopIds.includes('specs/rotation.smd#rotate'),
      },
    };
  });

  return {
    realCorpora: {
      r1SemanticMarkdownDocsV8: r1ProductDocs,
      r2KubernetesEnhancements: r2KubernetesKeps,
    },
    baselineVsSmdGraph: bm25Comparison,
  };
}
