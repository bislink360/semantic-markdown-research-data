// Stage 3-4 Case, Structural-Separation, Rights, and Double-Mapper Agreement Validator.
// Checks any case folder under `data/spec-violation-corpus/cases/<caseId>/`:
//   1. Verifies pinned spec SHA-256 integrity against `case.json` and `public/provenance.json`.
//   2. Validates both human worksheets (`evaluator/mapping-mapper1.json`, `evaluator/mapping-mapper2.json`)
//      against `checkStructuralSeparation` (distinct top-level headings, >15 line gap for `cross`, no preamble).
//   3. Computes inter-rater agreement across Mapper 1 and Mapper 2:
//      - Disposition agreement & Cohen's kappa (when validating a full batch of cases)
//      - Scope agreement (`single` vs `cross`)
//      - Span line-set Jaccard overlap per obligation
//   4. Checks admission readiness (rights cleared, replay passed, R0 conversion audited, NO-DOC gate passed).
//
// Usage:
//   node validate-case.mjs <casesDir-or-singleCaseDir>
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocumentSections, checkStructuralSeparation } from '../../../data/spec-violation-corpus/mine/lib.mjs';

export function cohensKappa(pairs) {
  if (!pairs.length) return { n: 0, observedAgreement: NaN, kappa: NaN };
  const n = pairs.length;
  const labels = [...new Set(pairs.flatMap(([a, b]) => [a, b]))];
  let agree = 0;
  const countA = Object.fromEntries(labels.map((l) => [l, 0]));
  const countB = Object.fromEntries(labels.map((l) => [l, 0]));
  for (const [a, b] of pairs) {
    if (a === b) agree++;
    countA[a]++;
    countB[b]++;
  }
  const po = agree / n;
  let pe = 0;
  for (const l of labels) pe += (countA[l] / n) * (countB[l] / n);
  const kappa = pe === 1 ? 1.0 : (po - pe) / (1 - pe);
  return { n, observedAgreement: +po.toFixed(4), expectedAgreement: +pe.toFixed(4), kappa: +kappa.toFixed(4) };
}

export function spanJaccard(spansA = [], spansB = []) {
  const toSet = (arr) => {
    const s = new Set();
    for (const sp of arr) {
      if (typeof sp?.startLine === 'number' && typeof sp?.endLine === 'number') {
        for (let ln = sp.startLine; ln <= sp.endLine; ln++) s.add(ln);
      }
    }
    return s;
  };
  const a = toSet(spansA);
  const b = toSet(spansB);
  if (!a.size && !b.size) return 1.0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : +(inter / union).toFixed(4);
}

export function validateWorksheet(ws, parsedDoc) {
  const issues = [];
  if (!ws || ws.disposition === 'pending') {
    return { status: 'pending', issues: ['human mapping still pending'] };
  }
  if (!ws.mapperName) issues.push('missing mapperName');
  if (!ws.completedAt) issues.push('missing completedAt');
  if (ws.disposition === 'exclude') {
    if (!ws.exclusionReason) issues.push('exclude disposition missing exclusionReason');
    return { status: issues.length ? 'invalid' : 'valid-exclude', issues };
  }
  if (ws.disposition !== 'admit-candidate') {
    issues.push(`unknown disposition: ${ws.disposition}`);
  }
  if (!ws.taskPromptDraft?.summary) issues.push('missing taskPromptDraft.summary');
  if (!Array.isArray(ws.obligations) || !ws.obligations.length) {
    issues.push('no obligations listed');
  } else {
    for (const ob of ws.obligations) {
      if (!ob.statement) issues.push(`${ob.id}: missing statement`);
      if (!ob.testSelector) issues.push(`${ob.id}: missing testSelector`);
      const sep = checkStructuralSeparation(parsedDoc, ob.scope, ob.sufficientSpans || []);
      if (!sep.ok) {
        for (const msg of sep.issues) issues.push(`${ob.id}: ${msg}`);
      }
      if (ob.scope === 'cross' && !ob.failureIfRemoteRuleSkipped) {
        issues.push(`${ob.id}: cross-section obligation missing failureIfRemoteRuleSkipped`);
      }
    }
  }
  return { status: issues.length ? 'invalid' : 'valid-admit', issues };
}

export function validateCaseDir(caseDir) {
  const manifestPath = join(caseDir, 'case.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const ext = manifest.document.kind === 'adoc' ? 'adoc' : 'md';
  const specPath = join(caseDir, 'public', `spec.${ext}`);
  const specText = readFileSync(specPath, 'utf8');
  const actualSha = createHash('sha256').update(specText, 'utf8').digest('hex');

  const integrityIssues = [];
  if (actualSha !== manifest.document.sha256) {
    integrityIssues.push(`spec SHA-256 mismatch: expected ${manifest.document.sha256}, got ${actualSha}`);
  }
  if (manifest.document.words < 1500) integrityIssues.push(`spec below 1500-word floor (${manifest.document.words})`);
  if (manifest.document.substantiveSections < 6) integrityIssues.push(`spec below 6 substantive sections`);
  if (!manifest.review?.verifiedFinalRevision) integrityIssues.push('final-revision human review not verified');
  if (manifest.replay?.status !== 'passed') integrityIssues.push(`Stage 2 replay status is ${manifest.replay?.status}`);

  const parsedDoc = parseDocumentSections(specText, manifest.document.kind);
  const m1Path = join(caseDir, 'evaluator', 'mapping-mapper1.json');
  const m2Path = join(caseDir, 'evaluator', 'mapping-mapper2.json');
  const ws1 = existsSync(m1Path) ? JSON.parse(readFileSync(m1Path, 'utf8')) : null;
  const ws2 = existsSync(m2Path) ? JSON.parse(readFileSync(m2Path, 'utf8')) : null;

  const v1 = validateWorksheet(ws1, parsedDoc);
  const v2 = validateWorksheet(ws2, parsedDoc);

  let interRater = null;
  if (ws1 && ws2 && ws1.disposition !== 'pending' && ws2.disposition !== 'pending') {
    const dispositionAgree = ws1.disposition === ws2.disposition;
    let spanOverlap = null;
    let scopeAgree = null;
    if (ws1.disposition === 'admit-candidate' && ws2.disposition === 'admit-candidate') {
      const s1 = ws1.obligations.flatMap((o) => o.sufficientSpans || []);
      const s2 = ws2.obligations.flatMap((o) => o.sufficientSpans || []);
      spanOverlap = spanJaccard(s1, s2);
      const hasCross1 = ws1.obligations.some((o) => o.scope === 'cross');
      const hasCross2 = ws2.obligations.some((o) => o.scope === 'cross');
      scopeAgree = hasCross1 === hasCross2;
    }
    interRater = {
      disposition1: ws1.disposition,
      disposition2: ws2.disposition,
      dispositionAgree,
      scopeAgree,
      spanJaccard: spanOverlap,
    };
  }

  const readyForAdmission =
    integrityIssues.length === 0 &&
    manifest.rights?.status === 'cleared' &&
    manifest.conversion?.status === 'human-audited' &&
    v1.status === 'valid-admit' &&
    v2.status === 'valid-admit' &&
    manifest.obligations.length > 0 &&
    manifest.obligations.every((o) => o.noDocGate === 'failed-as-required');

  return {
    caseId: manifest.caseId,
    familyId: manifest.familyId,
    integrityOk: integrityIssues.length === 0,
    integrityIssues,
    rightsStatus: manifest.rights?.status,
    conversionStatus: manifest.conversion?.status,
    mapper1: v1,
    mapper2: v2,
    interRater,
    readyForAdmission,
  };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const target = process.argv[2] || 'data/spec-violation-corpus/cases';
  const caseDirs = existsSync(join(target, 'case.json'))
    ? [target]
    : readdirSync(target)
        .map((n) => join(target, n))
        .filter((p) => statSync(p).isDirectory() && existsSync(join(p, 'case.json')))
        .sort();

  const reports = caseDirs.map(validateCaseDir);
  const dispPairs = reports
    .filter((r) => r.interRater)
    .map((r) => [r.interRater.disposition1, r.interRater.disposition2]);

  const summary = {
    checked: reports.length,
    integrityPassed: reports.filter((r) => r.integrityOk).length,
    mapper1Completed: reports.filter((r) => r.mapper1.status !== 'pending').length,
    mapper2Completed: reports.filter((r) => r.mapper2.status !== 'pending').length,
    rightsCleared: reports.filter((r) => r.rightsStatus === 'cleared').length,
    readyForAdmission: reports.filter((r) => r.readyForAdmission).length,
    dispositionKappa: dispPairs.length ? cohensKappa(dispPairs) : null,
  };
  console.log(JSON.stringify({ summary, cases: reports }, null, 2));
  process.exit(summary.integrityPassed === summary.checked ? 0 : 1);
}
