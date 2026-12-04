// Shared anti-leakage mining, document-structure, AsciiDoc-include, and review verification helpers.
// Zero external dependencies (Node 22+). Never modifies any target repository.
import { execFileSync } from 'node:child_process';
import { dirname, posix } from 'node:path';

export const sh = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { maxBuffer: 1 << 30, ...opts }).toString('utf8');

export const git = (repo, ...args) =>
  sh('git', ['-C', repo, '-c', 'core.longpaths=true', ...args]);

export function ghJson(args, retries = 5) {
  for (let i = 0; i < retries; i++) {
    try {
      return JSON.parse(sh('gh', args));
    } catch (e) {
      if (i === retries - 1) throw e;
      console.error(`gh retry ${i + 1}:`, String(e.stderr || e).slice(0, 180));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
    }
  }
}

const GENERATED_RE =
  /(^|\/)(vendor|third_party)\/|zz_generated|generated\.pb\.go|generated\.proto|\.pb\.go$|api\/openapi-spec|api\/discovery|applyconfigurations\/|testdata\/|swagger|_generated\.|\/fake\/|clientset\/|listers\/|informers\/|go\.(mod|sum)$|package-lock\.json$/;

export const isGenerated = (p) => GENERATED_RE.test(p);
export const isDoc = (p) => /\.(md|adoc|txt)$/.test(p) || /^docs?\//.test(p);

// Strict unit-test vs integration/e2e test separation to keep offline replay fast & deterministic.
export const isUnitTest = (p) =>
  (/(_test\.go|Test\.java|\.test\.ts|\.spec\.ts)$/.test(p)) &&
  !/(^|\/)(e2e|e2e_node|integration|integration-[^/]+|testsuite\/integration[^/]*|test\/integration|test\/e2e)\//.test(p) &&
  !/IT\.java$/.test(p);

export const isIntegrationOrE2eTest = (p) =>
  /(^|\/)(e2e|e2e_node|integration|integration-[^/]+|testsuite\/integration[^/]*|test\/integration|test\/e2e)\//.test(p) ||
  /IT\.java$/.test(p);

/**
 * Deterministically resolve single-level/recursive AsciiDoc `include::path[...]` directives
 * from a pinned git commit without checking anything out.
 */
export function resolveAsciidocIncludes(repo, rev, filePath, visited = new Set()) {
  const norm = posix.normalize(filePath);
  if (visited.has(norm)) return { text: '', includedPaths: [] };
  visited.add(norm);
  let raw;
  try {
    raw = git(repo, 'show', `${rev}:${norm}`);
  } catch {
    return { text: '', includedPaths: [] };
  }
  const baseDir = dirname(norm);
  const includedPaths = [];
  const outLines = [];
  for (const line of raw.split(/\r?\n/)) {
    const m =
      line.match(/^include::([^\[]+)\[([^\]]*)\]$/) ||
      line.match(/^<#include\s+"([^"]+)"\s*\/?>$/);
    if (m && !m[1].includes('{')) {
      const target = posix.normalize(posix.join(baseDir, m[1].trim()));
      const sub = resolveAsciidocIncludes(repo, rev, target, new Set(visited));
      if (sub.text) {
        includedPaths.push(target, ...sub.includedPaths);
        outLines.push(`// [inlined: ${target}]`, sub.text);
        continue;
      }
    }
    outLines.push(line);
  }
  return { text: outLines.join('\n'), includedPaths: [...new Set(includedPaths)] };
}

/**
 * Parse Markdown or AsciiDoc into a full section tree with line ranges, word counts,
 * and top-level heading ownership (used both for screening and structural separation checks).
 */
export function parseDocumentSections(text, kind) {
  const rawLines = text.split(/\r?\n/);
  const headRe = kind === 'adoc' ? /^(={2,5})\s+(.+)$/ : /^(#{2,5})\s+(.+)$/;
  const sections = [];
  let cur = {
    title: '(preamble)',
    level: 1,
    topLevelHeading: '(preamble)',
    headingPath: '(preamble)',
    startLine: 1,
    endLine: 1,
    bodyLines: 0,
    words: 0,
  };
  const stack = [];
  let inFence = false;
  let inHtmlComment = false;
  let inAdocComment = false;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const line = rawLines[i];
    const trimmed = line.trim();

    if (kind === 'md') {
      if (!inHtmlComment && trimmed.startsWith('<!--') && !trimmed.includes('-->')) {
        inHtmlComment = true;
        continue;
      }
      if (inHtmlComment) {
        if (trimmed.includes('-->')) inHtmlComment = false;
        continue;
      }
    }
    if (kind === 'adoc') {
      if (/^\/\/\/\/\s*$/.test(trimmed)) {
        inAdocComment = !inAdocComment;
        continue;
      }
      if (inAdocComment || trimmed.startsWith('//')) continue;
    }

    const fenceRe = kind === 'adoc' ? /^(```|----|====|\.\.\.\.)/ : /^(```|~~~)/;
    if (fenceRe.test(trimmed)) inFence = !inFence;
    const m = !inFence && line.match(headRe);
    if (m) {
      cur.endLine = lineNo - 1;
      sections.push(cur);
      const level = m[1].length;
      const title = m[2].trim();
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      cur = {
        title,
        level,
        topLevelHeading: stack[0].title,
        headingPath: stack.map((s) => s.title).join(' > '),
        startLine: lineNo,
        endLine: lineNo,
        bodyLines: 0,
        words: 0,
      };
      continue;
    }
    if (trimmed) {
      cur.bodyLines++;
      cur.words += trimmed.split(/\s+/).length;
    }
  }
  cur.endLine = rawLines.length;
  sections.push(cur);

  const totalWords = sections.reduce((a, s) => a + s.words, 0);
  const substantive = sections.filter((s) => s.level > 1 && s.bodyLines >= 3 && s.words >= 40);
  return {
    sourceLines: rawLines.length,
    words: totalWords,
    headings: sections.length - 1,
    substantiveSections: substantive.length,
    topLevelSections: sections.filter((s) => s.level === 2).length,
    largestSectionShare: +(
      Math.max(...sections.map((s) => s.words)) / Math.max(1, totalWords)
    ).toFixed(3),
    sections,
  };
}

const PREAMBLE_TITLE_RE = /^(preamble|\(preamble\)|summary|overview|introduction|motivation|abstract|table of contents)$/i;

/**
 * Automated structural-separation gate for mapped obligations:
 * - Rejects preamble/intro/summary-only spans.
 * - Requires `single` scope to map to exactly 1 section.
 * - Requires `cross` scope to span EITHER:
 *     (a) >=2 DISTINCT `##` top-level headings separated by >15 lines, OR
 *     (b) >=2 DISTINCT non-nested `###` subsections under `## Design Details` separated by >=50 lines.
 */
export function checkStructuralSeparation(parsedDoc, scope, spans) {
  const issues = [];
  if (!Array.isArray(spans) || spans.length === 0) {
    return { ok: false, issues: ['no spans provided'] };
  }
  const resolved = [];
  for (const sp of spans) {
    if (sp.startLine < 1 || sp.endLine > parsedDoc.sourceLines || sp.startLine > sp.endLine) {
      issues.push(`out-of-bounds span ${sp.startLine}-${sp.endLine}`);
      continue;
    }
    const sec = parsedDoc.sections.find((s) => sp.startLine >= s.startLine && sp.startLine <= s.endLine);
    if (!sec) {
      issues.push(`could not resolve section for line ${sp.startLine}`);
      continue;
    }
    if (sec.level === 1 || PREAMBLE_TITLE_RE.test(sec.title)) {
      issues.push(`span ${sp.startLine}-${sp.endLine} falls in preamble/summary (${sec.title})`);
    }
    resolved.push({ ...sp, section: sec });
  }

  if (scope === 'single' && resolved.length > 1) {
    issues.push(`single-scope obligation cites ${resolved.length} spans`);
  }
  if (scope === 'cross') {
    if (resolved.length < 2) {
      issues.push('cross-scope obligation needs at least 2 spans');
    } else {
      const topLevels = new Set(resolved.map((r) => r.section.topLevelHeading));
      const sorted = [...resolved].sort((a, b) => a.startLine - b.startLine);
      if (topLevels.size >= 2) {
        for (let i = 1; i < sorted.length; i++) {
          const gap = sorted[i].startLine - sorted[i - 1].endLine;
          if (gap <= 15) {
            issues.push(`cross-scope spans are only ${gap} lines apart (${sorted[i - 1].endLine}..${sorted[i].startLine})`);
          }
        }
      } else {
        const onlyTop = [...topLevels][0] || '';
        const isDesignDetails = /^design details$/i.test(onlyTop);
        const subBranches = resolved.map((r) => {
          const segs = String(r.section.headingPath || '').split(' > ');
          return segs.length >= 2 ? segs[1] : null;
        });
        const distinctSubBranches = new Set(subBranches.filter(Boolean));
        if (!isDesignDetails || subBranches.some((b) => !b) || distinctSubBranches.size < 2) {
          issues.push(`cross-scope spans share one top-level heading (${onlyTop})`);
        } else {
          for (let i = 1; i < sorted.length; i++) {
            const gap = sorted[i].startLine - sorted[i - 1].endLine;
            if (gap < 50) {
              issues.push(
                `cross-scope Design Details ### spans must be >=50 lines apart (got ${gap}: ${sorted[i - 1].endLine}..${sorted[i].startLine})`,
              );
            }
          }
        }
      }
    }
  }
  return { ok: issues.length === 0, issues, resolved };
}

/**
 * Verify independent human approval on the final substantive PR commit.
 * Supports GitHub APPROVED reviews and Kubernetes Prow `/lgtm` + `/approve` comments.
 */
export function verifyFinalRevisionHumanReview({ author, finalCommitOid, finalCommitDate, reviews = [], comments = [], requireProw = false }) {
  const isBot = (login) => !login || /\[bot\]$|^k8s-(ci-robot|merge-robot|triage-robot)|^prow/i.test(login);
  const finalTs = finalCommitDate ? Date.parse(finalCommitDate) : NaN;

  const ghFinalApprovers = [
    ...new Set(
      reviews
        .filter((r) => {
          if (r.state !== 'APPROVED' || !r.author?.login) return false;
          if (r.author.login === author || isBot(r.author.login)) return false;
          if (r.commit?.oid && finalCommitOid && r.commit.oid === finalCommitOid) return true;
          if (r.submittedAt && !Number.isNaN(finalTs) && Date.parse(r.submittedAt) >= finalTs) return true;
          return false;
        })
        .map((r) => r.author.login),
    ),
  ];

  // Track Prow /lgtm and /approve commands issued strictly AFTER the final commit timestamp (and not cancelled).
  const prowLgtm = new Set();
  const prowApprove = new Set();
  let latestApprovalTs = 0;

  const sortedComments = [...comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const c of sortedComments) {
    const login = c.author?.login;
    if (!login || login === author || isBot(login)) continue;
    const ts = Date.parse(c.createdAt);
    if (!Number.isNaN(finalTs) && ts < finalTs) continue;
    const body = c.body || '';
    if (/^\s*\/lgtm\s+cancel\b/im.test(body)) prowLgtm.clear();
    else if (/^\s*\/lgtm\b/im.test(body)) {
      prowLgtm.add(login);
      latestApprovalTs = Math.max(latestApprovalTs, ts);
    }
    if (/^\s*\/approve\s+cancel\b/im.test(body)) prowApprove.clear();
    else if (/^\s*\/approve\b/im.test(body)) {
      prowApprove.add(login);
      latestApprovalTs = Math.max(latestApprovalTs, ts);
    }
  }

  for (const r of reviews) {
    if (r.state === 'APPROVED' && r.submittedAt && ghFinalApprovers.includes(r.author?.login)) {
      latestApprovalTs = Math.max(latestApprovalTs, Date.parse(r.submittedAt));
    }
  }

  const prowOk = prowLgtm.size > 0 && prowApprove.size > 0;
  const ghOk = ghFinalApprovers.length > 0;
  const independentReviewers = [...new Set([...ghFinalApprovers, ...prowLgtm, ...prowApprove])];
  const verifiedFinalRevision = requireProw ? prowOk || ghOk : ghOk;

  let method = 'none';
  if (ghOk && prowOk) method = 'both';
  else if (ghOk) method = 'github-review';
  else if (prowOk) method = 'prow-commands';

  return {
    verifiedFinalRevision,
    method,
    independentReviewers,
    prowLgtm: [...prowLgtm],
    prowApprove: [...prowApprove],
    latestApprovalAt: latestApprovalTs ? new Date(latestApprovalTs).toISOString() : null,
  };
}
