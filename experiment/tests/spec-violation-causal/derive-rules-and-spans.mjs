// Deterministic, zero-leakage deriver of PLAIN-PARTIAL+RULES and SMD-CARRY provenance assets.
// Reads ONLY public/spec.md (or spec.adoc) and public/spec.smd (NEVER touches evaluator/).
// Emits:
//   - public/rules.md            : flat un-scoped list of the exact same normative containers from spec.smd
//                                  (ensuring strict content parity between PLAIN-PARTIAL+RULES and SMD-CARRY)
//   - public/rules-spans.json    : array of { startLine, endLine, id, kind } in native spec.md
//   - public/smd-block-spans.json: map of { [blockId]: { startLine, endLine, kind } } for ProvenanceDocumentReader
//
// Usage:
//   node derive-rules-and-spans.mjs <caseDir>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NORMATIVE_KINDS = new Set(['constraint', 'rule', 'decision', 'warning', 'invariant', 'requirement', 'policy']);

function normalizeText(s) {
  return s.toLowerCase().replace(/[`*_#>\[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
}

function findSourceSpan(bodyText, rawLines, minStartLine = 1) {
  const candidates = bodyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 20 && !l.startsWith(':::') && !l.startsWith('<!--'));
  if (!candidates.length) return null;

  const normRaw = rawLines.map(normalizeText);
  const bodyLen = Math.max(bodyText.split(/\r?\n/).length, 5);
  const maxSpan = bodyLen + 15;

  // Find candidate positions for the first anchor line, preferring matches >= minStartLine
  const firstProbe = normalizeText(candidates[0]).slice(0, 48);
  const lastProbe = normalizeText(candidates[candidates.length - 1]).slice(0, 48);
  const starts = [];
  for (let i = Math.max(0, minStartLine - 1); i < normRaw.length; i++) {
    if (firstProbe.length >= 15 && normRaw[i].includes(firstProbe)) starts.push(i + 1);
  }
  if (!starts.length) {
    for (let i = 0; i < normRaw.length; i++) {
      if (firstProbe.length >= 15 && normRaw[i].includes(firstProbe)) starts.push(i + 1);
    }
  }

  for (const st of starts) {
    if (candidates.length === 1) return { startLine: st, endLine: st };
    const searchEnd = Math.min(normRaw.length, st + maxSpan);
    for (let j = st - 1; j < searchEnd; j++) {
      if (lastProbe.length >= 15 && normRaw[j].includes(lastProbe)) {
        return { startLine: st, endLine: j + 1 };
      }
    }
  }

  // Fallback: monotonic match bounded by maxSpan from first anchor
  let firstHit = null;
  let lastHit = null;
  for (const cand of candidates) {
    const nc = normalizeText(cand);
    const probe = nc.slice(0, Math.min(48, nc.length));
    if (probe.length < 15) continue;
    const lo = firstHit === null ? Math.max(0, minStartLine - 1) : firstHit - 1;
    const hi = firstHit === null ? normRaw.length : Math.min(normRaw.length, firstHit + maxSpan);
    let idx = -1;
    for (let i = lo; i < hi; i++) {
      if (normRaw[i].includes(probe)) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      if (firstHit === null) firstHit = idx + 1;
      lastHit = idx + 1;
    }
  }
  if (firstHit === null) return null;
  return { startLine: firstHit, endLine: Math.max(firstHit, lastHit) };
}

export function deriveRulesAndSpans(caseDir) {
  const smdPath = join(caseDir, 'public', 'spec.smd');
  if (!existsSync(smdPath)) throw new Error(`Missing ${smdPath}`);
  const mdPath = join(caseDir, 'public', 'spec.md');
  const adocPath = join(caseDir, 'public', 'spec.adoc');
  const rawPath = existsSync(mdPath) ? mdPath : adocPath;
  if (!existsSync(rawPath)) throw new Error(`Missing public/spec.md or spec.adoc in ${caseDir}`);

  const smdLines = readFileSync(smdPath, 'utf8').split(/\r?\n/);
  const rawLines = readFileSync(rawPath, 'utf8').split(/\r?\n/);

  const blocks = [];
  let cur = null;
  for (let i = 0; i < smdLines.length; i++) {
    const line = smdLines[i];
    const open = line.match(/^:::+([a-zA-Z0-9_-]+)(?:\{([^}]*)\})?\s*(.*)$/);
    if (open && !cur) {
      const kind = open[1].toLowerCase();
      const attrs = open[2] || '';
      const title = (open[3] || '').trim();
      const idMatch = attrs.match(/#([A-Za-z0-9._-]+)/);
      const srcMatch = attrs.match(/source-lines=["']?(\d+)(?:-(\d+))?["']?/);
      cur = {
        kind,
        id: idMatch ? idMatch[1] : `B${blocks.length + 1}`,
        title,
        explicitSpan: srcMatch
          ? { startLine: Number(srcMatch[1]), endLine: Number(srcMatch[2] || srcMatch[1]) }
          : null,
        bodyLines: [],
      };
      continue;
    }
    if (cur && /^:::+\s*$/.test(line.trim())) {
      blocks.push(cur);
      cur = null;
      continue;
    }
    if (cur) cur.bodyLines.push(line);
  }

  const blockSpanMap = {};
  const rulesSpans = [];
  const rulesChunks = [
    '# Extracted Specification Rules (Flat Reference)',
    '',
    'This flat reference lists the normative rules extracted from the specification without section-scoping metadata.',
    '',
  ];

  let cursorLine = 1;
  for (const b of blocks) {
    const body = b.bodyLines.join('\n').trim();
    const span = b.explicitSpan || findSourceSpan(body, rawLines, cursorLine);
    if (span) {
      cursorLine = Math.max(cursorLine, span.startLine);
      blockSpanMap[b.id] = { startLine: span.startLine, endLine: span.endLine, kind: b.kind };
    }
    if (NORMATIVE_KINDS.has(b.kind)) {
      rulesChunks.push(`- **${b.title || b.id}**: ${body.replace(/\r?\n+/g, ' ')}`);
      if (span) {
        rulesSpans.push({ id: b.id, kind: b.kind, startLine: span.startLine, endLine: span.endLine });
      }
    }
  }

  writeFileSync(join(caseDir, 'public', 'rules.md'), rulesChunks.join('\n') + '\n', 'utf8');
  writeFileSync(join(caseDir, 'public', 'rules-spans.json'), JSON.stringify(rulesSpans, null, 2) + '\n', 'utf8');
  writeFileSync(join(caseDir, 'public', 'smd-block-spans.json'), JSON.stringify(blockSpanMap, null, 2) + '\n', 'utf8');

  return {
    blocksFound: blocks.length,
    normativeRules: rulesSpans.length,
    mappedBlockIds: Object.keys(blockSpanMap).length,
  };
}

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node derive-rules-and-spans.mjs <caseDir>');
    process.exit(1);
  }
  console.log(JSON.stringify(deriveRulesAndSpans(target), null, 2));
}
