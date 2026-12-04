// Mediated document reader and turn-level span-provenance logger for all study arms:
//   - FULL-DOC            : entire native upstream document
//   - PLAIN-PARTIAL       : heading outline + raw section reads (no carried rules)
//   - PLAIN-PARTIAL+RULES : heading outline + raw section reads + flat persistent rules file
//   - SMD-CARRY           : pinned smd outline + smd agent --section (author-controlled carrying)
//   - NO-DOC              : contamination diagnostic (blocks all document access)
//
// Every read call appends a provenance record with exact source line spans to `provenance.jsonl`.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { parseDocumentSections } from '../../../data/spec-violation-corpus/mine/lib.mjs';

export const ARMS = Object.freeze([
  'FULL-DOC',
  'PLAIN-PARTIAL',
  'PLAIN-PARTIAL+RULES',
  'SMD-CARRY',
  'NO-DOC',
]);

/**
 * Extract source line spans referenced in an `smd agent` output via `[L42]` / `[L10-L25]` markers
 * or a precomputed heading-to-source-span map.
 */
export function extractSmdLineSpans(smdOutput, fallbackSpanMap = null) {
  const spans = [];
  for (const m of smdOutput.matchAll(/\[L(\d+)(?:-L?(\d+))?\]/g)) {
    const startLine = Number(m[1]);
    const endLine = m[2] ? Number(m[2]) : startLine;
    spans.push({ startLine, endLine });
  }
  const carriedBlockIds = [...new Set([...smdOutput.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))];
  if (fallbackSpanMap) {
    for (const id of carriedBlockIds) {
      if (fallbackSpanMap[id]) spans.push(fallbackSpanMap[id]);
    }
  }
  return { spans, carriedBlockIds };
}

/**
 * Map delivered text (e.g., `smd agent --section` output or `rules.md`) back to exact
 * 1-based line spans in the native upstream specification (`rawLines`).
 * Only matches non-trivial lines (>=12 trimmed chars) or lines adjacent to matched prose
 * so boilerplate/blank lines never create false-positive span coverage.
 */
export function mapDeliveredTextToRawSpans(deliveredText, rawLines) {
  if (!deliveredText || !rawLines?.length) return [];
  const deliveredTrimmed = new Set();
  for (const line of String(deliveredText).split(/\r?\n/)) {
    const t = line.trim();
    if (t.length > 0) deliveredTrimmed.add(t);
  }
  if (!deliveredTrimmed.size) return [];
  // Whitespace-collapsed view so single-line-flattened rules (`rules.md`) also match wrapped source lines
  const deliveredFlat = String(deliveredText).replace(/\s+/g, ' ');

  const matched = new Uint8Array(rawLines.length);
  for (let i = 0; i < rawLines.length; i++) {
    const t = rawLines[i].trim();
    if (t.length >= 12 && deliveredTrimmed.has(t)) {
      matched[i] = 1;
    } else if (t.length >= 16) {
      const flat = t.replace(/\s+/g, ' ');
      if (flat.length >= 16 && deliveredFlat.includes(flat)) {
        matched[i] = 1;
      }
    }
  }
  // Bridge short lines (blank lines, short bullets, closing braces) enclosed between matched prose lines
  for (let i = 1; i < rawLines.length - 1; i++) {
    if (matched[i]) continue;
    const t = rawLines[i].trim();
    const prevMatched = matched[i - 1] === 1 || (i >= 2 && matched[i - 2] === 1);
    const nextMatched = matched[i + 1] === 1 || (i + 2 < rawLines.length && matched[i + 2] === 1);
    if (prevMatched && nextMatched && (t.length === 0 || deliveredTrimmed.has(t) || deliveredFlat.includes(t.replace(/\s+/g, ' ')))) {
      matched[i] = 1;
    }
  }
  // Include short exact lines (e.g. short headings or 1-word bullets) directly adjacent to matched prose
  for (let i = 0; i < rawLines.length; i++) {
    if (matched[i]) continue;
    const t = rawLines[i].trim();
    if (t.length > 0 && t.length < 16 && (deliveredTrimmed.has(t) || (t.length >= 6 && deliveredFlat.includes(t.replace(/\s+/g, ' '))))) {
      if ((i > 0 && matched[i - 1]) || (i + 1 < rawLines.length && matched[i + 1])) {
        matched[i] = 1;
      }
    }
  }

  const spans = [];
  let start = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (matched[i]) {
      if (start === -1) start = i + 1;
    } else if (start !== -1) {
      spans.push({ startLine: start, endLine: i });
      start = -1;
    }
  }
  if (start !== -1) spans.push({ startLine: start, endLine: rawLines.length });
  return spans;
}

export class ProvenanceDocumentReader {
  /**
   * @param {object} opts
   * @param {string} opts.episodeId
   * @param {string} opts.arm One of ARMS
   * @param {string} opts.rawText Native upstream document text
   * @param {'md'|'adoc'} opts.kind Native document kind
   * @param {string} [opts.rulesText] Persistent flat rules text (for PLAIN-PARTIAL+RULES)
   * @param {Array<{startLine:number,endLine:number}>} [opts.rulesSpans] Source line spans covered by rulesText
   * @param {string} [opts.smdPath] Path to frozen .smd file (for SMD-CARRY)
   * @param {string} [opts.smdCliPath] Path to pinned smd.cjs (never from mutated product repo)
   * @param {Record<string,{startLine:number,endLine:number}>} [opts.blockSpanMap] Optional map from SMD block ID to source line span
   * @param {string} [opts.logPath] Optional JSONL file path to append provenance entries
   */
  constructor(opts) {
    if (!ARMS.includes(opts.arm)) throw new Error(`Unknown arm: ${opts.arm}`);
    this.episodeId = opts.episodeId;
    this.arm = opts.arm;
    this.rawText = opts.rawText;
    this.rawLines = opts.rawText.split(/\r?\n/);
    this.kind = opts.kind || 'md';
    this.parsed = parseDocumentSections(opts.rawText, this.kind);
    this.rulesText = opts.rulesText || '';
    this.rulesSpans = opts.rulesSpans || [];
    this.smdPath = opts.smdPath || null;
    this.smdCliPath = opts.smdCliPath || null;
    this.blockSpanMap = opts.blockSpanMap || null;
    this.logPath = opts.logPath || null;
    this.events = [];
  }

  _record(session, turn, tool, target, content, returnedSpans, carriedBlockIds = []) {
    const entry = {
      timestamp: new Date().toISOString(),
      episodeId: this.episodeId,
      arm: this.arm,
      session,
      turn,
      tool,
      target,
      returnedSpans,
      carriedBlockIds,
      payloadChars: content.length,
    };
    this.events.push(entry);
    if (this.logPath) appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf8');
    return { content, provenance: entry };
  }

  readFull(session, turn) {
    if (this.arm === 'NO-DOC') throw new Error('NO-DOC arm forbids document access');
    if (this.arm !== 'FULL-DOC') throw new Error(`readFull is only permitted in FULL-DOC arm (got ${this.arm})`);
    return this._record(session, turn, 'read_full', '*', this.rawText, [
      { startLine: 1, endLine: this.rawLines.length, headingPath: '(whole-document)' },
    ]);
  }

  readRules(session, turn) {
    if (this.arm !== 'PLAIN-PARTIAL+RULES') {
      throw new Error(`readRules is only permitted in PLAIN-PARTIAL+RULES arm (got ${this.arm})`);
    }
    const spans = this.rulesSpans.length
      ? this.rulesSpans
      : mapDeliveredTextToRawSpans(this.rulesText, this.rawLines);
    return this._record(session, turn, 'read_rules', 'all-rules', this.rulesText, spans);
  }

  readOutline(session, turn) {
    if (this.arm === 'NO-DOC') throw new Error('NO-DOC arm forbids document access');
    if (this.arm === 'SMD-CARRY') {
      if (!this.smdPath || !this.smdCliPath) throw new Error('SMD-CARRY requires smdPath and smdCliPath');
      const out = execFileSync('node', [this.smdCliPath, 'outline', this.smdPath, '--compact'], {
        encoding: 'utf8',
        maxBuffer: 1 << 24,
      });
      return this._record(session, turn, 'read_outline', 'outline', out, []);
    }
    const outline = this.parsed.sections
      .filter((s) => s.level > 1)
      .map((s) => `${'  '.repeat(s.level - 2)}- ${s.title} [L${s.startLine}-L${s.endLine}] (~${s.words}w)`)
      .join('\n');
    return this._record(session, turn, 'read_outline', 'outline', outline, []);
  }

  readSection(session, turn, headingQuery) {
    if (this.arm === 'NO-DOC') throw new Error('NO-DOC arm forbids document access');
    if (this.arm === 'FULL-DOC') throw new Error('FULL-DOC arm reads the whole document via readFull');

    if (this.arm === 'SMD-CARRY') {
      if (!this.smdPath || !this.smdCliPath) throw new Error('SMD-CARRY requires smdPath and smdCliPath');
      let out;
      try {
        out = execFileSync(
          'node',
          [this.smdCliPath, 'agent', this.smdPath, '--section', headingQuery],
          { encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (err) {
        const msg = String(err.stderr || err.stdout || err.message || '').trim().split(/\r?\n/)[0];
        return this._record(
          session,
          turn,
          'read_section',
          headingQuery,
          `[section not found: ${headingQuery}] ${msg}`,
          [],
        );
      }
      const { carriedBlockIds } = extractSmdLineSpans(out, this.blockSpanMap);
      const spans = mapDeliveredTextToRawSpans(out, this.rawLines);
      if (this.blockSpanMap) {
        for (const id of carriedBlockIds) {
          if (this.blockSpanMap[id]) spans.push(this.blockSpanMap[id]);
        }
      }
      return this._record(session, turn, 'read_section', headingQuery, out, spans, carriedBlockIds);
    }

    // PLAIN-PARTIAL or PLAIN-PARTIAL+RULES: match raw section heading and return its native lines only.
    const q = headingQuery.trim().toLowerCase();
    const matches = this.parsed.sections.filter(
      (s) => s.level > 1 && (s.title.toLowerCase() === q || s.title.toLowerCase().includes(q)),
    );
    if (!matches.length) {
      return this._record(session, turn, 'read_section', headingQuery, `[section not found: ${headingQuery}]`, []);
    }
    const sec = matches[0];
    // Include nested subsections under the selected heading (standard Markdown section read).
    const idx = this.parsed.sections.indexOf(sec);
    let endLine = sec.endLine;
    for (let i = idx + 1; i < this.parsed.sections.length; i++) {
      if (this.parsed.sections[i].level <= sec.level) break;
      endLine = this.parsed.sections[i].endLine;
    }
    const slice = this.rawLines.slice(sec.startLine - 1, endLine).join('\n');
    return this._record(session, turn, 'read_section', headingQuery, slice, [
      { startLine: sec.startLine, endLine, headingPath: sec.headingPath },
    ]);
  }
}

export function loadProvenanceLog(jsonlPath) {
  return readFileSync(jsonlPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
