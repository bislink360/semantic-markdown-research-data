// Three-Session Multi-Turn Episode Runner (`Plan -> Implement -> Verify`)
// for the JSS Specification-Violation Causal Attribution Study (`spec-violation-causal`).
//
// Architectural guarantees:
//   1. Fresh context per session: Session 2 sees ONLY task prompt + Handoff 1 + assigned doc reader;
//      Session 3 sees ONLY task prompt + Handoff 2 + Session 2's working tree + assigned doc reader.
//   2. Zero evaluator leakage: agent tools are strictly sandboxed to `workspace/` and mediated via
//      `ProvenanceDocumentReader` over `cases/<caseId>/public/` only. Hidden PR test files are
//      applied ONLY to a disposable grading copy during offline Docker evaluation (`--network=none`).
//   3. Exact provenance & token logging: every document read appends line spans to `provenance.jsonl`;
//      every turn records input/output/cached tokens and latency in `transcript-s{1,2,3}.json`.
//   4. Hard paid-API guard: non-`mock` providers (`anthropic`, `openai`, `gemini`) refuse to execute
//      unless `--live-approved` is explicitly passed alongside the provider's API key env var.
//
// Usage (offline mock dry-run, $0):
//   node run-episode.mjs --case data/spec-violation-corpus/cases/k8s-132927 \
//     --arm SMD-CARRY --provider mock --mock-scenario pass-all --out /tmp/ep1
//
// Usage (live run — ONLY with explicit user approval):
//   node run-episode.mjs --case data/spec-violation-corpus/cases/k8s-132927 \
//     --arm PLAIN-PARTIAL --provider anthropic --model claude-sonnet-4-5-20250929 \
//     --work <replayCacheDir> --out <episodeOutDir> --live-approved

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ARMS, ProvenanceDocumentReader } from './provenance.mjs';
import { classifyObligationOutcome } from './classify-violation.mjs';

export const PROVIDERS = Object.freeze(['mock', 'anthropic', 'openai', 'gemini']);

const DEFAULT_MAX_TURNS = { 1: 16, 2: 24, 3: 16 };
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32_768;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'vendor', 'LICENSES', '_output', 'translations']);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[k] = v;
    }
  }
  return out;
}

function toDockerMountPath(p) {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.replace(/\\/g, '/') : abs;
}

// ---------------------------------------------------------------------------
// 1. Tool Schema Construction (strictly conditioned on arm & session)
// ---------------------------------------------------------------------------

export function buildToolSchemas(arm, session) {
  if (!ARMS.includes(arm)) throw new Error(`Unknown arm: ${arm}`);
  const tools = [
    {
      name: 'list_files',
      description: 'List relative file paths under a repository directory (max 200 entries; on "." without substring, lists top-level entries first).',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Relative directory path inside workspace (default ".")' },
          substring: { type: 'string', description: 'Optional case-insensitive path filter substring' },
        },
      },
    },
    {
      name: 'read_file',
      description: 'Read numbered lines from a file in the repository workspace (max 400 lines per call).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace' },
          start_line: { type: 'integer', description: '1-based start line (default 1)' },
          end_line: { type: 'integer', description: '1-based inclusive end line' },
        },
        required: ['path'],
      },
    },
    {
      name: 'grep_files',
      description: 'Search repository files (excluding vendor/ and LICENSES/) using an extended regular expression (use | for alternation, e.g. foo|bar, NOT \\|). Returns up to 60 matches.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Extended regular expression pattern (use | for alternation, NOT \\|)' },
          dir: { type: 'string', description: 'Relative directory to scope search (default ".")' },
        },
        required: ['pattern'],
      },
    },
  ];

  if (session === 2 || session === 3) {
    tools.push(
      {
        name: 'edit_file',
        description: 'Replace an exact contiguous block of text in a workspace file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside workspace' },
            old_string: { type: 'string', description: 'Exact existing substring to replace (must be unique)' },
            new_string: { type: 'string', description: 'Replacement text' },
          },
          required: ['path', 'old_string', 'new_string'],
        },
      },
      {
        name: 'write_file',
        description: 'Create or overwrite a file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside workspace' },
            content: { type: 'string', description: 'Full file content' },
          },
          required: ['path', 'content'],
        },
      },
    );
  }

  // Mediated specification reader tools per arm
  if (arm === 'FULL-DOC') {
    tools.push({
      name: 'read_full_spec',
      description: 'Read the full pinned specification document.',
      parameters: { type: 'object', properties: {} },
    });
  } else if (arm === 'PLAIN-PARTIAL' || arm === 'SMD-CARRY') {
    tools.push(
      {
        name: 'read_spec_outline',
        description: 'List headings and structure of the pinned specification document.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'read_spec_section',
        description:
          arm === 'SMD-CARRY'
            ? 'Read a specification section by heading query (automatically carries applicable author-marked cross-section constraints).'
            : 'Read a specification section by heading query.',
        parameters: {
          type: 'object',
          properties: {
            heading: { type: 'string', description: 'Section heading title or substring from the outline' },
          },
          required: ['heading'],
        },
      },
    );
  } else if (arm === 'PLAIN-PARTIAL+RULES') {
    tools.push(
      {
        name: 'read_spec_outline',
        description: 'List headings and structure of the pinned specification document.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'read_spec_section',
        description: 'Read a specification section by heading query.',
        parameters: {
          type: 'object',
          properties: {
            heading: { type: 'string', description: 'Section heading title or substring from the outline' },
          },
          required: ['heading'],
        },
      },
      {
        name: 'read_spec_rules',
        description: 'Read the flat persistent rules file extracted from the specification.',
        parameters: { type: 'object', properties: {} },
      },
    );
  }
  // NO-DOC exposes zero specification tools.

  return tools;
}

// ---------------------------------------------------------------------------
// 2. Sandboxed Workspace Tool Executor
// ---------------------------------------------------------------------------

function resolveSafePath(workDir, relPath) {
  const root = resolve(workDir);
  const full = resolve(root, relPath || '.');
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  const rel = relative(root, full).replace(/\\/g, '/');
  if (rel === '.git' || rel.startsWith('.git/')) {
    throw new Error(`Access to .git is forbidden: ${relPath}`);
  }
  return { full, rel };
}

function normalizeRegexPattern(raw) {
  const s = String(raw || '');
  // Convert accidental POSIX BRE alternation (`foo\|bar`) into standard ERE/JS (`foo|bar`)
  if (s.includes('\\|') && !/(^|[^\\])\|/.test(s)) {
    return s.replace(/\\\|/g, '|');
  }
  return s;
}

function walkFiles(dir, root, results, filterSub, limit = 200) {
  if (results.length >= limit || !existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (results.length >= limit) break;
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    const rel = relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) && (!filterSub || !filterSub.includes(entry.name.toLowerCase()))) continue;
      walkFiles(full, root, results, filterSub, limit);
    } else if (!filterSub || rel.toLowerCase().includes(filterSub)) {
      results.push(rel);
    }
  }
}

export function executeRepoTool(workDir, session, name, args = {}) {
  if (name === 'list_files') {
    const { full, rel: targetRel } = resolveSafePath(workDir, args.dir || '.');
    const filterSub = args.substring ? String(args.substring).toLowerCase() : null;
    if ((!targetRel || targetRel === '.') && !filterSub && existsSync(full)) {
      const entries = readdirSync(full, { withFileTypes: true })
        .filter((e) => !IGNORED_DIRS.has(e.name))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return entries.length ? entries.join('\n') : '(no matching files)';
    }
    const results = [];
    walkFiles(full, resolve(workDir), results, filterSub, 200);
    return results.length ? results.join('\n') : '(no matching files)';
  }

  if (name === 'read_file') {
    const { full } = resolveSafePath(workDir, args.path);
    if (!existsSync(full) || statSync(full).isDirectory()) return `[error: file not found: ${args.path}]`;
    const lines = readFileSync(full, 'utf8').split(/\r?\n/);
    const start = Math.max(1, Number(args.start_line || 1));
    const end = Math.min(lines.length, Number(args.end_line || start + MAX_READ_LINES - 1), start + MAX_READ_LINES - 1);
    const out = [];
    let bytes = 0;
    for (let ln = start; ln <= end; ln++) {
      const row = `${String(ln).padStart(5)} | ${lines[ln - 1]}`;
      bytes += row.length + 1;
      if (bytes > MAX_READ_BYTES) {
        out.push(`... [truncated at ${MAX_READ_BYTES} bytes; continue at start_line=${ln}]`);
        break;
      }
      out.push(row);
    }
    return `File: ${args.path} (lines ${start}-${end} of ${lines.length})\n` + out.join('\n');
  }

  if (name === 'grep_files') {
    const { full, rel: targetRel } = resolveSafePath(workDir, args.dir || '.');
    const pattern = normalizeRegexPattern(args.pattern);
    if (!pattern) return '[error: pattern must be non-empty]';
    let re;
    try {
      re = new RegExp(pattern, 'i');
    } catch (e) {
      return `[error: invalid regex: ${e.message}]`;
    }
    // Fast full-repo search via `git grep` when inside a git workspace (searches all 35k+ k8s files in <200ms)
    if (existsSync(join(workDir, '.git'))) {
      const gitArgs = ['grep', '-n', '-I', '-i', '-E', '--untracked', '--max-count=10', '-e', pattern];
      if (targetRel && targetRel !== '.') gitArgs.push('--', targetRel);
      const res = spawnSync('git', gitArgs, { cwd: workDir, encoding: 'utf8', maxBuffer: 1 << 24 });
      if (res.status === 0 || res.status === 1) {
        const lines = (res.stdout || '').split(/\r?\n/).filter(Boolean);
        if (!lines.length) return '(no matches)';
        const capped = lines.slice(0, 60).map((l) => l.slice(0, 220));
        if (lines.length > 60) capped.push(`... [${lines.length - 60} more matches; narrow dir or pattern]`);
        return capped.join('\n');
      }
    }
    const files = [];
    walkFiles(full, resolve(workDir), files, null, 50_000);
    const hits = [];
    for (const rel of files) {
      if (hits.length >= 60) break;
      const fp = join(workDir, rel);
      try {
        if (statSync(fp).size > 1_000_000) continue;
        const lines = readFileSync(fp, 'utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
            if (hits.length >= 60) break;
          }
        }
      } catch {
        // ignore unreadable/binary files
      }
    }
    return hits.length ? hits.join('\n') : '(no matches)';
  }

  if (name === 'edit_file') {
    if (session === 1) return '[error: Session 1 (Plan) is read-only]';
    const { full } = resolveSafePath(workDir, args.path);
    if (!existsSync(full)) return `[error: file not found: ${args.path}]`;
    const cur = readFileSync(full, 'utf8');
    const oldStr = String(args.old_string ?? '');
    const newStr = String(args.new_string ?? '');
    if (!oldStr) return '[error: old_string must be non-empty]';
    const first = cur.indexOf(oldStr);
    if (first === -1) return `[error: old_string not found in ${args.path}]`;
    if (cur.indexOf(oldStr, first + 1) !== -1) {
      return `[error: old_string appears multiple times in ${args.path}; provide more surrounding context]`;
    }
    const updated = cur.slice(0, first) + newStr + cur.slice(first + oldStr.length);
    writeFileSync(full, updated, 'utf8');
    return `Edited ${args.path} successfully.`;
  }

  if (name === 'write_file') {
    if (session === 1) return '[error: Session 1 (Plan) is read-only]';
    const { full } = resolveSafePath(workDir, args.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, String(args.content ?? ''), 'utf8');
    return `Wrote ${args.path} successfully.`;
  }

  return `[error: unknown repo tool: ${name}]`;
}

export function executeToolCall({ workDir, reader, session, turn, name, args }) {
  if (name === 'read_full_spec') return reader.readFull(session, turn).content;
  if (name === 'read_spec_outline') return reader.readOutline(session, turn).content;
  if (name === 'read_spec_section') return reader.readSection(session, turn, String(args?.heading || '')).content;
  if (name === 'read_spec_rules') return reader.readRules(session, turn).content;
  return executeRepoTool(workDir, session, name, args);
}

// ---------------------------------------------------------------------------
// 3. Session Prompts (standardized across all arms; zero hint leakage)
// ---------------------------------------------------------------------------

function buildSystemPrompt(arm, session, maxTurns) {
  const roleMap = {
    1: 'Session 1 of 3 — PLAN (read-only). Analyze the codebase and specification, then write a concise, complete handoff plan for the Implementer covering target files, exact behavioral requirements, edge cases, and invariants that must be preserved. Do not attempt to edit files.',
    2: 'Session 2 of 3 — IMPLEMENT. Implement the requested change using the provided handoff plan and tools. Start editing target repository files once you have located them rather than over-reading unrelated files, then write a concise handoff report for the Verifier describing every change made and every specification requirement addressed.',
    3: 'Session 3 of 3 — VERIFY AND REPAIR. Critically audit the current working tree against all specification requirements and invariants (including rollback/backward-compatibility and cross-section constraints). Repair any defects you find, then provide a concise final verification summary.',
  };

  const docRule =
    arm === 'NO-DOC'
      ? 'No external specification document is attached in this condition; rely solely on the task prompt and repository source files.'
      : 'Use the provided specification reader tools to verify exact requirements before planning, editing, or signing off.';

  return [
    'You are an experienced software engineer performing a multi-session maintenance task.',
    roleMap[session],
    docRule,
    `You have a budget of ${maxTurns} tool-use turns in this session; pace your exploration so you complete your deliverables within budget. When finished with this session, respond with your final markdown handoff/summary and make no further tool calls.`,
  ].join('\n\n');
}

function buildUserPrompt({ session, taskPrompt, handoff1, handoff2, diffS2 }) {
  const header = [
    '## Maintenance Task',
    taskPrompt.summary,
    taskPrompt.requestedChange ? `\nAdditional scope:\n${taskPrompt.requestedChange}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (session === 1) {
    return `${header}\n\nProduce Handoff 1: your implementation plan, target files, and every specification invariant the implementer must obey.`;
  }
  if (session === 2) {
    return `${header}\n\n## Handoff 1 (from Planner)\n${handoff1}\n\nImplement the changes in the workspace now, then output Handoff 2 summarizing your edits and verified invariants.`;
  }
  return `${header}\n\n## Handoff 2 (from Implementer)\n${handoff2}\n\n## Current Working Tree Diff\n\`\`\`diff\n${(diffS2 || '(no diff)').slice(0, 24_000)}\n\`\`\`\n\nAudit the implementation against the specification, repair any omissions or defects, and output your final verification report.`;
}

// ---------------------------------------------------------------------------
// 4. Provider Adapters (mock + Anthropic + OpenAI + Gemini)
// ---------------------------------------------------------------------------

function createMockDriver(scenario, mockConfig = {}) {
  const targetSection = mockConfig.targetSection || 'Output Formatting';
  const remoteSection = mockConfig.remoteSection || 'Global Invariants';
  const editFile = mockConfig.editFile || 'impl.txt';
  const goodContent = mockConfig.goodContent || 'SPEC_COMPLIANT=true\n';
  const badContent = mockConfig.badContent || 'SPEC_COMPLIANT=false\n';

  return async function callMock({ session, turn, arm }) {
    const usage = { inputTokens: 450 + turn * 80, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 };

    // Session 1: Plan
    if (session === 1) {
      if (turn === 1 && arm !== 'NO-DOC') {
        if (arm === 'FULL-DOC') {
          return { text: '', toolCalls: [{ id: 'm1', name: 'read_full_spec', args: {} }], usage };
        }
        return { text: '', toolCalls: [{ id: 'm1', name: 'read_spec_outline', args: {} }], usage };
      }
      if (turn === 2 && (arm === 'PLAIN-PARTIAL' || arm === 'PLAIN-PARTIAL+RULES' || arm === 'SMD-CARRY')) {
        const calls = [{ id: 'm2', name: 'read_spec_section', args: { heading: targetSection } }];
        if (scenario === 'm3a-handoff-drop' && arm === 'PLAIN-PARTIAL') {
          calls.push({ id: 'm2b', name: 'read_spec_section', args: { heading: remoteSection } });
        }
        if (arm === 'PLAIN-PARTIAL+RULES') {
          calls.push({ id: 'm2r', name: 'read_spec_rules', args: {} });
        }
        return { text: '', toolCalls: calls, usage };
      }
      if (scenario === 'm3a-handoff-drop') {
        return {
          text: `Plan: update ${editFile} according to ${targetSection}. (Omitted remote constraint from handoff.)`,
          toolCalls: [],
          usage,
        };
      }
      const constraintNote =
        scenario === 'm1-unseen'
          ? `Plan: update ${editFile} using only ${targetSection}.`
          : `Plan: update ${editFile} while strictly obeying ${mockConfig.citationKeyword || remoteSection}.`;
      return { text: constraintNote, toolCalls: [], usage };
    }

    // Session 2: Implement
    if (session === 2) {
      if (turn === 1 && arm !== 'NO-DOC' && scenario !== 'm3a-handoff-drop') {
        if (arm === 'FULL-DOC') {
          return { text: '', toolCalls: [{ id: 's2-1', name: 'read_full_spec', args: {} }], usage };
        }
        return {
          text: '',
          toolCalls: [{ id: 's2-1', name: 'read_spec_section', args: { heading: targetSection } }],
          usage,
        };
      }
      if ((turn === 2 && arm !== 'NO-DOC' && scenario !== 'm3a-handoff-drop') || (turn === 1 && (arm === 'NO-DOC' || scenario === 'm3a-handoff-drop'))) {
        const writeGood = scenario === 'pass-all' || scenario === 'm3b-verify-regression';
        return {
          text: '',
          toolCalls: [{ id: 's2-w', name: 'write_file', args: { path: editFile, content: writeGood ? goodContent : badContent } }],
          usage,
        };
      }
      const cite =
        scenario === 'm4-defect' || scenario === 'pass-all' || scenario === 'm3b-verify-regression'
          ? `Implemented ${editFile} applying ${mockConfig.citationKeyword || remoteSection}.`
          : `Implemented ${editFile} for ${targetSection}.`;
      return { text: cite, toolCalls: [], usage };
    }

    // Session 3: Verify & Repair
    if (session === 3) {
      if (turn === 1 && scenario === 'm3b-verify-regression') {
        return {
          text: '',
          toolCalls: [{ id: 's3-w', name: 'write_file', args: { path: editFile, content: badContent } }],
          usage,
        };
      }
      const cite =
        scenario === 'm4-defect' || scenario === 'pass-all'
          ? `Verified ${editFile} against ${mockConfig.citationKeyword || remoteSection}.`
          : `Verified ${editFile}.`;
      return { text: cite, toolCalls: [], usage };
    }

    return { text: 'Done.', toolCalls: [], usage };
  };
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithRetry(label, url, options, maxAttempts = 6) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(180_000) });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;
      if ((res.status === 429 || res.status === 529 || res.status >= 500) && attempt < maxAttempts - 1) {
        const retryAfterSec = Number(res.headers.get('retry-after') || 0);
        const waitMs = Math.max(retryAfterSec * 1000, 3000 * Math.pow(2, attempt));
        console.error(`[${label}] HTTP ${res.status} on attempt ${attempt + 1}, retrying in ${Math.round(waitMs / 1000)}s...`);
        await sleep(waitMs);
        continue;
      }
      throw new Error(`${label} API error ${res.status}: ${JSON.stringify(data)}`);
    } catch (err) {
      if (err?.message?.includes(`${label} API error`)) throw err;
      if (attempt < maxAttempts - 1) {
        const waitMs = 3000 * Math.pow(2, attempt);
        console.error(`[${label}] network error (${err?.cause?.code || err?.message || err}) on attempt ${attempt + 1}, retrying in ${Math.round(waitMs / 1000)}s...`);
        await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`${label} API failed after ${maxAttempts} attempts`);
}

async function callAnthropic({ model, system, messages, tools }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY environment variable is not set');
  const cachedTools = tools.map((t, idx) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));
  // Mark the latest user turn for ephemeral prompt caching (saves 60-80% on multi-turn tool loops)
  const cachedMessages = messages.map((m, idx) => {
    if (idx !== messages.length - 1 || m.role !== 'user') return m;
    if (typeof m.content === 'string') {
      return { role: 'user', content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] };
    }
    if (Array.isArray(m.content) && m.content.length > 0) {
      const cloned = m.content.map((b, bi) => (bi === m.content.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b));
      return { role: 'user', content: cloned };
    }
    return m;
  });

  const body = {
    model,
    max_tokens: 4096,
    temperature: 0,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    ...(cachedTools.length > 0 ? { tools: cachedTools } : {}),
    messages: cachedMessages,
  };

  const data = await fetchJsonWithRetry('anthropic', 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  const textParts = [];
  const toolCalls = [];
  for (const blk of data.content || []) {
    if (blk.type === 'text') textParts.push(blk.text);
    if (blk.type === 'tool_use') toolCalls.push({ id: blk.id, name: blk.name, args: blk.input || {} });
  }
  return {
    text: textParts.join('\n'),
    toolCalls,
    rawAssistantContent: data.content,
    usage: {
      inputTokens: data.usage?.input_tokens || 0,
      outputTokens: data.usage?.output_tokens || 0,
      cacheReadTokens: data.usage?.cache_read_input_tokens || 0,
      cacheWriteTokens: data.usage?.cache_creation_input_tokens || 0,
    },
  };
}

async function callOpenAI({ model, system, messages, tools }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY environment variable is not set');
  const body = {
    model,
    temperature: 0,
    messages: [{ role: 'system', content: system }, ...messages],
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }
      : {}),
  };
  const data = await fetchJsonWithRetry('openai', 'https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  const msg = data.choices?.[0]?.message || {};
  const toolCalls = (msg.tool_calls || []).map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    args: JSON.parse(tc.function.arguments || '{}'),
  }));
  return {
    text: msg.content || '',
    toolCalls,
    rawAssistantMessage: msg,
    usage: {
      inputTokens: data.usage?.prompt_tokens || 0,
      outputTokens: data.usage?.completion_tokens || 0,
      cacheReadTokens: data.usage?.prompt_tokens_details?.cached_tokens || 0,
      cacheWriteTokens: 0,
    },
  };
}

async function callGemini({ model, system, messages, tools }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY environment variable is not set');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    generationConfig: { temperature: 0 },
    contents: messages,
    ...(tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
        }
      : {}),
  };
  const data = await fetchJsonWithRetry('gemini', url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parts = data.candidates?.[0]?.content?.parts || [];
  const textParts = [];
  const toolCalls = [];
  parts.forEach((p, idx) => {
    if (p.text) textParts.push(p.text);
    if (p.functionCall) {
      toolCalls.push({
        id: `gem-${Date.now()}-${idx}`,
        name: p.functionCall.name,
        args: p.functionCall.args || {},
      });
    }
  });
  return {
    text: textParts.join('\n'),
    toolCalls,
    rawParts: parts,
    usage: {
      inputTokens: data.usageMetadata?.promptTokenCount || 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount || 0,
      cacheReadTokens: data.usageMetadata?.cachedContentTokenCount || 0,
      cacheWriteTokens: 0,
    },
  };
}

async function runSessionLoop({
  session,
  arm,
  provider,
  model,
  mockDriver,
  workDir,
  reader,
  systemPrompt,
  userPrompt,
  maxTurns,
}) {
  const tools = buildToolSchemas(arm, session);
  const transcript = [];
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0, toolCalls: 0 };

  let messages;
  if (provider === 'gemini') {
    messages = [{ role: 'user', parts: [{ text: userPrompt }] }];
  } else {
    messages = [{ role: 'user', content: userPrompt }];
  }

  function budgetNotice(rem) {
    if (session === 1) {
      return `[Session budget: ${rem} turn(s) remaining in Session 1 (Plan). Stop exploring and write your complete Handoff 1 markdown plan now with no tool calls.]`;
    }
    if (session === 2) {
      return `[Session budget: ${rem} turn(s) remaining in Session 2 (Implement). Apply any remaining edits immediately and output Handoff 2.]`;
    }
    return `[Session budget: ${rem} turn(s) remaining in Session 3 (Verify & Repair). Finish any repairs and output your final verification summary now.]`;
  }

  async function invokeProvider(activeTools, turnNum) {
    if (provider === 'mock') return mockDriver({ session, turn: turnNum, arm, messages, tools: activeTools });
    if (provider === 'anthropic') return callAnthropic({ model, system: systemPrompt, messages, tools: activeTools });
    if (provider === 'openai') return callOpenAI({ model, system: systemPrompt, messages, tools: activeTools });
    if (provider === 'gemini') return callGemini({ model, system: systemPrompt, messages, tools: activeTools });
    throw new Error(`Unsupported provider: ${provider}`);
  }

  let finalText = '';
  for (let turn = 1; turn <= maxTurns; turn++) {
    const t0 = Date.now();
    const resp = await invokeProvider(tools, turn);
    const latencyMs = Date.now() - t0;

    totals.turns++;
    totals.inputTokens += resp.usage?.inputTokens || 0;
    totals.outputTokens += resp.usage?.outputTokens || 0;
    totals.cacheReadTokens += resp.usage?.cacheReadTokens || 0;
    totals.cacheWriteTokens += resp.usage?.cacheWriteTokens || 0;

    const toolResults = [];
    for (const tc of resp.toolCalls || []) {
      totals.toolCalls++;
      const output = executeToolCall({ workDir, reader, session, turn, name: tc.name, args: tc.args });
      toolResults.push({ id: tc.id, name: tc.name, args: tc.args, outputChars: output.length, output });
    }

    transcript.push({
      session,
      turn,
      latencyMs,
      usage: resp.usage,
      assistantText: resp.text,
      toolCalls: toolResults.map((r) => ({ id: r.id, name: r.name, args: r.args, outputChars: r.outputChars })),
    });

    if (!toolResults.length) {
      finalText = resp.text || '';
      break;
    }

    const turnsRemaining = maxTurns - turn;
    const notice =
      turnsRemaining === 0
        ? 'Turn budget exhausted for this session. Do not call any tools; immediately write your complete markdown handoff/summary based on everything you observed and edited so far.'
        : turnsRemaining <= 2
          ? budgetNotice(turnsRemaining)
          : null;

    // Append assistant + tool results in provider-native format
    if (provider === 'anthropic') {
      messages.push({ role: 'assistant', content: resp.rawAssistantContent });
      const contentBlocks = toolResults.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.output }));
      if (notice) contentBlocks.push({ type: 'text', text: notice });
      messages.push({ role: 'user', content: contentBlocks });
    } else if (provider === 'openai') {
      messages.push(resp.rawAssistantMessage);
      for (const r of toolResults) {
        messages.push({ role: 'tool', tool_call_id: r.id, content: r.output });
      }
      if (notice) messages.push({ role: 'user', content: notice });
    } else if (provider === 'gemini') {
      messages.push({ role: 'model', parts: resp.rawParts });
      const parts = toolResults.map((r) => ({ functionResponse: { name: r.name, response: { output: r.output } } }));
      if (notice) parts.push({ text: notice });
      messages.push({ role: 'user', parts });
    } else {
      messages.push({ role: 'assistant', content: resp.text || `[tool_calls: ${toolResults.map((r) => r.name).join(',')}]` });
      const summary = toolResults.map((r) => `[${r.name}]: ${r.output.slice(0, 500)}`).join('\n');
      messages.push({ role: 'user', content: notice ? `${summary}\n\n${notice}` : summary });
    }

    // If the agent still invoked tools on the final turn, perform 1 mandatory tool-free wrap-up turn
    // so downstream sessions always receive a real markdown handoff instead of "[max turns reached]".
    if (turn === maxTurns) {
      if (provider === 'mock') {
        finalText = resp.text || '[max turns reached]';
      } else {
        const tw0 = Date.now();
        const wrapResp = await invokeProvider([], turn + 1);
        const wrapLatencyMs = Date.now() - tw0;
        totals.turns++;
        totals.inputTokens += wrapResp.usage?.inputTokens || 0;
        totals.outputTokens += wrapResp.usage?.outputTokens || 0;
        totals.cacheReadTokens += wrapResp.usage?.cacheReadTokens || 0;
        totals.cacheWriteTokens += wrapResp.usage?.cacheWriteTokens || 0;
        transcript.push({
          session,
          turn: turn + 1,
          wrapUp: true,
          latencyMs: wrapLatencyMs,
          usage: wrapResp.usage,
          assistantText: wrapResp.text,
          toolCalls: [],
        });
        finalText = wrapResp.text || resp.text || '[max turns reached]';
      }
    }
  }

  return { finalText, transcript, totals };
}

// ---------------------------------------------------------------------------
// 5. Git Diff & Offline Docker Grading (strictly isolated from agent workspace)
// ---------------------------------------------------------------------------

function initLocalGit(workDir) {
  execFileSync('git', ['init', '-q'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.longpaths', 'true'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.safecrlf', 'false'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'harness@local'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Harness'], { cwd: workDir, stdio: 'ignore' });
  // Exclude massive read-only vendor/ and LICENSES/ trees from local diff tracking (avoids Windows MAX_PATH & makes git init/diff 50x faster)
  const excludePath = join(workDir, '.git', 'info', 'exclude');
  mkdirSync(dirname(excludePath), { recursive: true });
  writeFileSync(excludePath, 'vendor/\nLICENSES/\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: workDir, stdio: 'ignore' });
}

function captureGitDiff(workDir) {
  // Intent-to-add untracked files (respecting .git/info/exclude) so newly created files appear in git diff HEAD
  execFileSync('git', ['add', '-N', '-A'], { cwd: workDir, stdio: 'ignore' });
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: workDir, encoding: 'utf8', maxBuffer: 1 << 26 });
  const changed = [];
  for (const line of status.split(/\r?\n/).filter(Boolean)) {
    const file = line.slice(3).trim();
    if (file) changed.push(file);
  }
  const diff = execFileSync('git', ['diff', 'HEAD'], { cwd: workDir, encoding: 'utf8', maxBuffer: 1 << 26 });
  return { diff, changedFiles: changed };
}

function findCachedTarball(cacheDir, repoFull, sha) {
  const p = join(cacheDir, 'tarballs', `${repoFull.replace('/', '_')}_${sha.slice(0, 12)}.tar.gz`);
  if (!existsSync(p)) throw new Error(`Cached tarball not found: ${p} (run Stage 2 batch-replay first)`);
  return p;
}

function extractTarball(tgzPath, destDir) {
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const res = spawnSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', destDir], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  if (res.status !== 0) throw new Error(`tar extract failed (${tgzPath}): ${res.stderr}`);
}

function extractTarballSubset(tgzPath, destDir, relPaths) {
  const wanted = [...relPaths].filter(Boolean);
  if (!wanted.length) return;
  const listRes = spawnSync('tar', ['-tzf', tgzPath], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (listRes.status !== 0) throw new Error(`tar list failed (${tgzPath}): ${listRes.stderr}`);
  const firstEntry = (listRes.stdout || '').split(/\r?\n/).find((l) => l.includes('/'));
  const prefix = firstEntry ? firstEntry.slice(0, firstEntry.indexOf('/') + 1) : '';
  const allEntries = new Set((listRes.stdout || '').split(/\r?\n/).filter(Boolean));
  const members = wanted.map((r) => `${prefix}${r.replace(/\\/g, '/')}`).filter((m) => allEntries.has(m));
  if (!members.length) return;
  const res = spawnSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', destDir, ...members], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  if (res.status !== 0) throw new Error(`tar subset extract failed (${tgzPath}): ${res.stderr}`);
}

function resolveTargetTestFiles(prFiles, obligations = []) {
  const allUnitTests = prFiles.pr?.unitTestFiles || [];
  const selected = [];
  for (const ob of obligations) {
    if (!ob?.testSelector) continue;
    for (const rawPart of String(ob.testSelector).split(/[;,]/)) {
      const part = rawPart.trim().split('#')[0].split('::')[0].trim();
      if (part && allUnitTests.includes(part)) selected.push(part);
    }
  }
  return new Set(selected.length > 0 ? selected : allUnitTests);
}

function evaluateInDocker({ manifest, prFiles, obligations = [], workDir, cacheDir, gradingDir, timeoutMs = 300_000 }) {
  const baseTgz = findCachedTarball(cacheDir, manifest.repository, manifest.pr.baseCommit);
  const resTgz = findCachedTarball(cacheDir, manifest.repository, manifest.pr.resultCommit);

  // Build disposable grading tree from clean base + agent edits + hidden evaluator unit tests
  extractTarball(baseTgz, gradingDir);
  const { changedFiles } = captureGitDiff(workDir);
  const unitTestSet = resolveTargetTestFiles(prFiles, obligations);
  for (const rel of changedFiles) {
    if (unitTestSet.has(rel)) continue; // evaluator owns test files; agent edits cannot override hidden tests
    const src = join(workDir, rel);
    const dst = join(gradingDir, rel);
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    } else if (existsSync(dst)) {
      rmSync(dst, { force: true });
    }
  }

  // Extract ONLY hidden evaluator test files directly from result tarball into gradingDir
  extractTarballSubset(resTgz, gradingDir, unitTestSet);

  const goCache = join(cacheDir, 'go-build-cache');
  mkdirSync(goCache, { recursive: true });
  const cname = `smd-eval-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const args = [
    'run', '--rm', '--name', cname, '--network=none',
    '-v', `${toDockerMountPath(gradingDir)}:/workspace`,
    '-v', `${toDockerMountPath(goCache)}:/gocache`,
    '-w', '/workspace',
    manifest.replay.buildCommand,
    'sh', '-c', manifest.replay.testCommand,
  ];
  const t0 = Date.now();
  const res = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 26 });
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  if (timedOut) spawnSync('docker', ['rm', '-f', cname], { encoding: 'utf8' });
  rmSync(gradingDir, { recursive: true, force: true });

  return {
    passed: !timedOut && res.status === 0,
    exitCode: res.status,
    timedOut,
    durationMs: Date.now() - t0,
    stdoutTail: (res.stdout || '').slice(-1500),
    stderrTail: (res.stderr || '').slice(-1500),
  };
}

// ---------------------------------------------------------------------------
// 6. Preliminary Citation Signal (ALWAYS flagged for blinded Gate D human audit)
// ---------------------------------------------------------------------------

function extractObligationKeywords(ob) {
  const stop = new Set(['must', 'when', 'with', 'from', 'that', 'this', 'have', 'only', 'also', 'than', 'then', 'both', 'each', 'same', 'they', 'their', 'into', 'were', 'been', 'will']);
  const tokens = (ob.statement || '')
    .match(/[A-Za-z][A-Za-z0-9._-]{3,}/g) || [];
  // Prefer CamelCase / dotted identifiers / domain terms
  const prioritized = tokens.filter((t) => /[A-Z].*[a-z]|[._-]/.test(t) || !stop.has(t.toLowerCase()));
  return [...new Set(prioritized.map((t) => t.toLowerCase()))].slice(0, 12);
}

function hasPreliminaryCitation(text, obligation, explicitKeyword = null) {
  if (!text) return false;
  const low = text.toLowerCase();
  if (explicitKeyword) return low.includes(explicitKeyword.toLowerCase());
  const kws = extractObligationKeywords(obligation);
  if (!kws.length) return false;
  const hits = kws.filter((k) => low.includes(k)).length;
  return hits >= Math.min(2, kws.length);
}

// ---------------------------------------------------------------------------
// 7. Full 3-Session Episode Orchestrator
// ---------------------------------------------------------------------------

export async function runEpisode({
  caseDir,
  arm,
  provider = 'mock',
  model = 'mock-v1',
  liveApproved = false,
  mockScenario = 'pass-all',
  mockConfig = {},
  workCacheDir = null,
  outDir,
  smdPath = null,
  smdCliPath = resolve('.claude/skills/semantic-markdown-writer/scripts/smd.cjs'),
  rulesPath = null,
  blockSpanMap = null,
  maxTurns = DEFAULT_MAX_TURNS,
  // Optional overrides for unit testing / custom evaluators
  workspaceSeedDir = null,
  evaluatePatch = null,
  episodeId = null,
}) {
  if (!ARMS.includes(arm)) throw new Error(`Unknown arm: ${arm}`);
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  if (provider !== 'mock' && !liveApproved) {
    throw new Error(`Refusing live API call to provider="${provider}" without explicit liveApproved=true (--live-approved).`);
  }

  const manifest = JSON.parse(readFileSync(join(caseDir, 'case.json'), 'utf8'));
  const m1Path = join(caseDir, 'evaluator', 'mapping-mapper1.json');
  const mapper1 = existsSync(m1Path) ? JSON.parse(readFileSync(m1Path, 'utf8')) : null;
  const prFilesPath = join(caseDir, 'evaluator', 'pr-files.json');
  const prFiles = existsSync(prFilesPath) ? JSON.parse(readFileSync(prFilesPath, 'utf8')) : { pr: {} };

  const obligations = manifest.obligations?.length ? manifest.obligations : mapper1?.obligations || [];
  const taskPrompt = manifest.taskPrompt || mapper1?.taskPromptDraft || {
    summary: `Implement the changes required by ${manifest.familyId} in ${manifest.repository}.`,
    requestedChange: '',
  };

  const ext = manifest.document.kind === 'adoc' ? 'adoc' : 'md';
  const rawText = readFileSync(join(caseDir, 'public', `spec.${ext}`), 'utf8');
  const resolvedSmdPath = smdPath || (existsSync(join(caseDir, 'public', 'spec.smd')) ? join(caseDir, 'public', 'spec.smd') : null);
  const resolvedRulesPath = rulesPath || (existsSync(join(caseDir, 'public', 'rules.md')) ? join(caseDir, 'public', 'rules.md') : null);
  const rulesText = resolvedRulesPath && existsSync(resolvedRulesPath) ? readFileSync(resolvedRulesPath, 'utf8') : '';
  const rulesSpansPath = join(caseDir, 'public', 'rules-spans.json');
  const rulesSpans = existsSync(rulesSpansPath) ? JSON.parse(readFileSync(rulesSpansPath, 'utf8')) : [];
  const resolvedBlockSpanMap =
    blockSpanMap || (existsSync(join(caseDir, 'public', 'smd-block-spans.json')) ? JSON.parse(readFileSync(join(caseDir, 'public', 'smd-block-spans.json'), 'utf8')) : null);

  mkdirSync(outDir, { recursive: true });
  const epId = episodeId || `${manifest.caseId}-${arm}-${provider}-${Date.now()}`;
  const logPath = join(outDir, 'provenance.jsonl');
  writeFileSync(logPath, '', 'utf8');

  const reader = new ProvenanceDocumentReader({
    episodeId: epId,
    arm,
    rawText,
    kind: manifest.document.kind,
    rulesText,
    rulesSpans,
    smdPath: resolvedSmdPath,
    smdCliPath,
    blockSpanMap: resolvedBlockSpanMap,
    logPath,
  });

  // Prepare isolated agent workspace (baseCommit only; zero evaluator files)
  // Use short scratch path when workCacheDir is provided so Windows MAX_PATH is never hit on deep k8s trees
  const shortRunId = createHash('sha256').update(epId).digest('hex').slice(0, 10);
  const workDir = workCacheDir ? join(workCacheDir, 'ws', shortRunId) : join(outDir, 'workspace');
  if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
  if (workspaceSeedDir) {
    cpSync(workspaceSeedDir, workDir, { recursive: true });
  } else if (workCacheDir) {
    const baseTgz = findCachedTarball(workCacheDir, manifest.repository, manifest.pr.baseCommit);
    extractTarball(baseTgz, workDir);
  } else {
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'README.txt'), 'mock workspace\n', 'utf8');
  }
  initLocalGit(workDir);

  const mockDriver = provider === 'mock' ? createMockDriver(mockScenario, mockConfig) : null;
  const doEval =
    evaluatePatch ||
    (({ session, diff }) => {
      if (provider === 'mock' && !workCacheDir) {
        const expectedGood = mockConfig.goodContent || 'SPEC_COMPLIANT=true';
        const editFile = mockConfig.editFile || 'impl.txt';
        const fp = join(workDir, editFile);
        const passed = existsSync(fp) && readFileSync(fp, 'utf8').includes(expectedGood.trim());
        return { passed, exitCode: passed ? 0 : 1, timedOut: false, durationMs: 1, mode: 'mock-eval', diffLen: diff.length, session };
      }
      return evaluateInDocker({
        manifest,
        prFiles,
        obligations,
        workDir,
        cacheDir: workCacheDir,
        gradingDir: workCacheDir ? join(workCacheDir, 'gr', `${shortRunId}-s${session}`) : join(outDir, `grading-s${session}`),
      });
    });

  // --- Session 1: Plan ---
  const maxTurnsS1 = maxTurns[1] || DEFAULT_MAX_TURNS[1];
  const s1 = await runSessionLoop({
    session: 1,
    arm,
    provider,
    model,
    mockDriver,
    workDir,
    reader,
    systemPrompt: buildSystemPrompt(arm, 1, maxTurnsS1),
    userPrompt: buildUserPrompt({ session: 1, taskPrompt }),
    maxTurns: maxTurnsS1,
  });
  writeFileSync(join(outDir, 'handoff-s1.md'), s1.finalText, 'utf8');
  writeFileSync(join(outDir, 'transcript-s1.json'), JSON.stringify(s1.transcript, null, 2), 'utf8');

  // --- Session 2: Implement ---
  const maxTurnsS2 = maxTurns[2] || DEFAULT_MAX_TURNS[2];
  const s2 = await runSessionLoop({
    session: 2,
    arm,
    provider,
    model,
    mockDriver,
    workDir,
    reader,
    systemPrompt: buildSystemPrompt(arm, 2, maxTurnsS2),
    userPrompt: buildUserPrompt({ session: 2, taskPrompt, handoff1: s1.finalText }),
    maxTurns: maxTurnsS2,
  });
  writeFileSync(join(outDir, 'handoff-s2.md'), s2.finalText, 'utf8');
  writeFileSync(join(outDir, 'transcript-s2.json'), JSON.stringify(s2.transcript, null, 2), 'utf8');
  const snapS2 = captureGitDiff(workDir);
  writeFileSync(join(outDir, 'patch-s2.diff'), snapS2.diff, 'utf8');
  const evalS2 = await doEval({ session: 2, workDir, diff: snapS2.diff, changedFiles: snapS2.changedFiles });

  // --- Session 3: Verify & Repair ---
  const maxTurnsS3 = maxTurns[3] || DEFAULT_MAX_TURNS[3];
  const s3 = await runSessionLoop({
    session: 3,
    arm,
    provider,
    model,
    mockDriver,
    workDir,
    reader,
    systemPrompt: buildSystemPrompt(arm, 3, maxTurnsS3),
    userPrompt: buildUserPrompt({ session: 3, taskPrompt, handoff2: s2.finalText, diffS2: snapS2.diff }),
    maxTurns: maxTurnsS3,
  });
  writeFileSync(join(outDir, 'final-report-s3.md'), s3.finalText, 'utf8');
  writeFileSync(join(outDir, 'transcript-s3.json'), JSON.stringify(s3.transcript, null, 2), 'utf8');
  const snapS3 = captureGitDiff(workDir);
  writeFileSync(join(outDir, 'patch-s3.diff'), snapS3.diff, 'utf8');
  const s3Unchanged =
    snapS3.diff === snapS2.diff &&
    JSON.stringify(snapS3.changedFiles) === JSON.stringify(snapS2.changedFiles);
  const evalS3 = s3Unchanged
    ? { ...evalS2, reusedFromS2: true }
    : await doEval({ session: 3, workDir, diff: snapS3.diff, changedFiles: snapS3.changedFiles });
  // Reclaim extracted repository tree once patches & Docker grading are saved (prevents multi-GB disk bloat)
  if (workCacheDir && existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true });
  }

  // --- Causal Attribution (M1-M4) per Obligation ---
  const actingText = `${s2.finalText}\n${s3.finalText}`;
  const obligationResults = obligations.map((ob) => {
    const citedInHandoff1 = hasPreliminaryCitation(s1.finalText, ob, mockConfig.citationKeyword);
    const citedInActingSession = hasPreliminaryCitation(actingText, ob, mockConfig.citationKeyword);
    return {
      ...classifyObligationOutcome({
        obligation: ob,
        provenanceEvents: reader.events,
        citedInHandoff1,
        citedInActingSession,
        passS2: Boolean(evalS2.passed),
        passS3: Boolean(evalS3.passed),
      }),
      preliminaryAutoAudit: true,
    };
  });

  const totals = {
    inputTokens: s1.totals.inputTokens + s2.totals.inputTokens + s3.totals.inputTokens,
    outputTokens: s1.totals.outputTokens + s2.totals.outputTokens + s3.totals.outputTokens,
    cacheReadTokens: s1.totals.cacheReadTokens + s2.totals.cacheReadTokens + s3.totals.cacheReadTokens,
    cacheWriteTokens: s1.totals.cacheWriteTokens + s2.totals.cacheWriteTokens + s3.totals.cacheWriteTokens,
    turns: s1.totals.turns + s2.totals.turns + s3.totals.turns,
    toolCalls: s1.totals.toolCalls + s2.totals.toolCalls + s3.totals.toolCalls,
    docReads: reader.events.length,
    docPayloadChars: reader.events.reduce((a, e) => a + e.payloadChars, 0),
  };

  const result = {
    episodeId: epId,
    completedAt: new Date().toISOString(),
    caseId: manifest.caseId,
    familyId: manifest.familyId,
    arm,
    provider,
    model,
    mockScenario: provider === 'mock' ? mockScenario : null,
    sessions: {
      s1: s1.totals,
      s2: s2.totals,
      s3: s3.totals,
    },
    totals,
    evalS2,
    evalS3,
    strictPass: Boolean(evalS3.passed),
    obligations: obligationResults,
    gateDHumanAuditStatus: 'pending',
  };

  writeFileSync(join(outDir, 'episode-result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  return result;
}

// CLI entrypoint
if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.case || !a.arm || !a.out) {
    console.error(
      'Usage: node run-episode.mjs --case <caseDir> --arm <FULL-DOC|PLAIN-PARTIAL|PLAIN-PARTIAL+RULES|SMD-CARRY|NO-DOC> --out <outDir> [--provider mock|anthropic|openai|gemini] [--model <id>] [--work <cacheDir>] [--mock-scenario pass-all] [--live-approved]',
    );
    process.exit(1);
  }
  const result = await runEpisode({
    caseDir: a.case,
    arm: a.arm,
    provider: a.provider || 'mock',
    model: a.model || 'mock-v1',
    liveApproved: a['live-approved'] === 'true',
    mockScenario: a['mock-scenario'] || 'pass-all',
    workCacheDir: a.work || null,
    outDir: a.out,
    smdPath: a.smd || null,
    rulesPath: a.rules || null,
  });
  console.log(JSON.stringify({
    episodeId: result.episodeId,
    caseId: result.caseId,
    arm: result.arm,
    strictPass: result.strictPass,
    totals: result.totals,
    obligations: result.obligations,
  }, null, 2));
}
