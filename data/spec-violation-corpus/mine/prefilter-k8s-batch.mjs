// Pre-replay smart filter for Kubernetes KEP leads.
// Fetches GitHub PR file patches BEFORE Docker Stage 2 replay and filters out:
//   - Already-materialized cases and already-admitted KEP families
//   - Post-create KEP drift (modifiedBetweenCreateAndMerge)
//   - Symbol-coupled tests (new func/type/const/var/struct-field added in prod code, referenced in unit test, absent from pinned KEP)
//   - Function-signature-coupled tests (prod function signature changed and called in unit test)
//   - Exact undocumented error/HELP string coupling in unit tests
//   - Trivial/non-substantive unit test diffs (< 15 added lines, deletion-only, or TestX(t) wrappers)
// Outputs a replay-ready family-frame JSON compatible with stage2-replay.mjs and build-pilot-packets.mjs.
//
// Usage:
//   node prefilter-k8s-batch.mjs --enh <enhClone> --screens <s1.json,s2.json> --out <pilot-batch5-frame.json> [--limit 35] [--max-fetch 130] [--fresh-only false]
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, ghJson, isUnitTest, isIntegrationOrE2eTest, isGenerated, isDoc } from './lib.mjs';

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

const args = parseArgs(process.argv.slice(2));
const enhClone = args.enh;
const screenPaths = (args.screens || 'data/spec-violation-corpus/screen/k8s-screen.json').split(',').filter(Boolean);
const outPath = args.out || 'data/spec-violation-corpus/screen/pilot-batch5-frame.json';
const casesDir = args.cases || 'data/spec-violation-corpus/cases';
const limit = Number(args.limit || 35);
const maxFetch = Number(args['max-fetch'] || 130);
const freshOnly = args['fresh-only'] === 'true';
const allowDrift = args['allow-drift'] === 'true';
const driftOnly = args['drift-only'] === 'true';
const skipCases = new Set((args['skip-cases'] || '').split(',').filter(Boolean));

if (!enhClone) {
  console.error('Usage: node prefilter-k8s-batch.mjs --enh <enhClone> --screens <s1,s2> --out <out.json>');
  process.exit(1);
}

// 1. Discover already-materialized cases and already-admitted KEP families
const existingCases = new Set();
const admittedFamilies = new Set();
if (existsSync(casesDir)) {
  for (const id of readdirSync(casesDir)) {
    const p = join(casesDir, id);
    existingCases.add(id);
    const m1Path = join(p, 'evaluator', 'mapping-mapper1.json');
    if (existsSync(m1Path)) {
      const m1 = JSON.parse(readFileSync(m1Path, 'utf8'));
      if (m1.disposition === 'admit-candidate' && m1.familyId) {
        admittedFamilies.add(m1.familyId);
      }
    }
  }
}
// Also skip cases that previously failed/flaked in earlier stage2 replay files
const failedPreviously = new Set();
const screenDir = dirname(screenPaths[0]);
for (const fname of readdirSync(screenDir)) {
  if (!/^stage2-.*replay\.json$/.test(fname)) continue;
  const rep = JSON.parse(readFileSync(join(screenDir, fname), 'utf8'));
  for (const r of rep.results || []) {
    if (r.status !== 'passed') failedPreviously.add(r.caseId);
  }
}
console.error(
  `[prefilter] existingCases=${existingCases.size}, admittedFamilies=${admittedFamilies.size} (${[...admittedFamilies].join(',')}), failedPreviously=${failedPreviously.size}`,
);

// 2. Merge leads across screen JSONs
const STRICT_MAINT_RE =
  /graduat|promot|\bto (ga|beta|stable)\b|\bGA\b|lock.?to.?default|remove .*feature.?gate|drop .*feature.?gate|mark .* as (alpha|beta|ga|stable)|enable .* by default|\bcleanup\b|clean up|bump|revert|cherry.?pick|e2e|conformance|\bflak|metrics? (only|rename|accounting)|deprecat|\bdocs?\b|typo|lint|refactor|flagz|statusz|healthz|internal conversions|declarative validation|fix error message|add unit test|rename |log message|logging|comment|warning message|update comment|fix panic|fix race|fix crash|fix leak|memory leak|nil pointer/i;

const byId = new Map();
for (const sp of screenPaths) {
  if (!existsSync(sp)) continue;
  const data = JSON.parse(readFileSync(sp, 'utf8'));
  for (const r of data.records || []) {
    if (r.screen !== 'lead') continue;
    if (!r.document) continue;
    if (driftOnly && !r.document.modifiedBetweenCreateAndMerge) continue;
    if (!allowDrift && !driftOnly && r.document.modifiedBetweenCreateAndMerge) continue;
    if (existingCases.has(r.caseId) || failedPreviously.has(r.caseId) || skipCases.has(r.caseId)) continue;
    if (admittedFamilies.has(r.familyId)) continue;
    if (freshOnly && r.temporalStratum !== 'fresh-2025-2026') continue;
    if (STRICT_MAINT_RE.test(r.pr?.title || '')) continue;
    if ((r.pr?.coreLines || 0) < 8 || (r.pr?.coreLines || 0) > 700) continue;
    if (!byId.has(r.caseId)) byId.set(r.caseId, r);
  }
}

function preScore(r) {
  let s = 0;
  if (r.temporalStratum === 'fresh-2025-2026') s += 40;
  const tests = (r.pr.unitTestFiles || []).join(' ');
  if (/strategy_test\.go/.test(tests)) s += 35;
  if (/validation_test\.go|validation_.*_test\.go/.test(tests)) s += 30;
  if (/admission_test\.go/.test(tests)) s += 28;
  if (/registry\/|scheduler\/|storage\/|apiserver\//.test(tests)) s += 18;
  if (/kubelet\/|controller\//.test(tests)) s += 10;
  if (r.document.words >= 2000 && r.document.words <= 14000) s += 10;
  if (r.document.topLevelSections >= 4) s += 8;
  if (/^fix[\s:(]/i.test(r.pr.title)) s -= 18;
  if (/metrics_test\.go|metric/i.test(tests)) s -= 25;
  return s;
}

// Keep up to 3 top candidates per family before REST inspection
const ranked = [...byId.values()].sort((a, b) => preScore(b) - preScore(a));
const perFamCount = new Map();
const toFetch = [];
for (const r of ranked) {
  const n = perFamCount.get(r.familyId) || 0;
  if (n >= 3) continue;
  perFamCount.set(r.familyId, n + 1);
  toFetch.push(r);
  if (toFetch.length >= maxFetch) break;
}

console.error(`[prefilter] candidate pool=${ranked.length} across ${new Set(ranked.map((r) => r.familyId)).size} families; inspecting top ${toFetch.length} PR diffs...`);

const GO_KEYWORDS = new Set([
  'if', 'else', 'for', 'range', 'return', 'func', 'type', 'struct', 'interface', 'map', 'chan',
  'var', 'const', 'package', 'import', 'switch', 'case', 'default', 'break', 'continue', 'defer',
  'go', 'select', 'true', 'false', 'nil', 'error', 'string', 'int', 'int32', 'int64', 'uint',
  'uint32', 'uint64', 'bool', 'byte', 'any', 'len', 'cap', 'make', 'new', 'append', 'copy', 'delete',
  'fmt', 'err', 'ctx', 'req', 'res', 'obj', 'pod', 'job', 'node', 'spec', 'status', 'opts', 'args',
  'name', 'value', 'key', 'data', 'list', 'item', 'items', 'out', 'in', 'ok', 'idx', 'max', 'min',
]);

function extractAddedProdSymbols(prodFiles) {
  const added = new Set();
  const changedFuncs = new Set();
  for (const f of prodFiles) {
    const lines = (f.patch || '').split('\n');
    let inConstOrVar = false;
    let inStruct = false;
    const removedFuncs = new Map();
    const addedFuncs = new Map();
    for (const raw of lines) {
      if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('@@')) {
        inConstOrVar = false;
        inStruct = false;
        continue;
      }
      const prefix = raw[0];
      const line = raw.slice(1);
      if (/^\s*(const|var)\s*\(\s*$/.test(line)) inConstOrVar = true;
      else if (/^\s*\)\s*$/.test(line)) inConstOrVar = false;
      if (/^\s*type\s+[A-Za-z_][A-Za-z0-9_]*\s+struct\s*\{/.test(line)) inStruct = true;
      else if (/^\s*\}\s*$/.test(line)) inStruct = false;

      const fnMatch = line.match(/^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/);
      if (fnMatch) {
        const [, fnName, params] = fnMatch;
        const paramCount = params.trim() ? params.split(',').length : 0;
        if (prefix === '-') removedFuncs.set(fnName, paramCount);
        else if (prefix === '+') {
          addedFuncs.set(fnName, paramCount);
          if (!removedFuncs.has(fnName)) added.add(fnName);
        }
      }
      if (prefix !== '+') continue;
      let m;
      if ((m = line.match(/^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\b/))) added.add(m[1]);
      if ((m = line.match(/^\s*(?:const|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/))) added.add(m[1]);
      if (inConstOrVar && (m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:[A-Za-z0-9_.*\[\]]+\s*)?=/))) {
        added.add(m[1]);
      }
      if (inStruct && (m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]{3,})\s+(?:\*|\[|map\[|func\(|[A-Za-z_])/))) {
        added.add(m[1]);
      }
    }
    for (const [fnName, cnt] of addedFuncs.entries()) {
      if (removedFuncs.has(fnName) && removedFuncs.get(fnName) !== cnt) {
        changedFuncs.add(fnName);
      }
    }
  }
  for (const k of GO_KEYWORDS) added.delete(k);
  return { added: [...added], changedFuncs: [...changedFuncs] };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function auditPR(rec, files, specText) {
  const prodFiles = files.filter(
    (f) => !isUnitTest(f.filename) && !isIntegrationOrE2eTest(f.filename) && !isGenerated(f.filename) && !isDoc(f.filename),
  );
  const unitTestFiles = files.filter((f) => isUnitTest(f.filename) && !isIntegrationOrE2eTest(f.filename));
  const reasons = [];

  if (!prodFiles.length) reasons.push('no prod files');
  if (!unitTestFiles.length) reasons.push('no unit test files');

  const testAddedLines = [];
  for (const f of unitTestFiles) {
    for (const l of (f.patch || '').split('\n')) {
      if (l.startsWith('+') && !l.startsWith('+++')) testAddedLines.push(l.slice(1));
    }
  }
  const testAdded = testAddedLines.join('\n');
  if (testAddedLines.filter((l) => l.trim() && !l.trim().startsWith('//')).length < 15) {
    reasons.push('too few substantive unit test lines (<15)');
  }

  // 1. Symbol coupling check
  const { added, changedFuncs } = extractAddedProdSymbols(prodFiles);
  const coupledSyms = [];
  for (const sym of added) {
    if (sym.length < 4) continue;
    const re = new RegExp(`\\b${escapeRe(sym)}\\b`);
    if (re.test(testAdded) && !specText.includes(sym)) {
      coupledSyms.push(sym);
    }
  }
  if (coupledSyms.length > 0) {
    reasons.push(`symbol-coupled(${coupledSyms.slice(0, 4).join(',')})`);
  }

  // 2. Signature change coupling check
  const coupledSigs = [];
  for (const fn of changedFuncs) {
    const re = new RegExp(`\\b${escapeRe(fn)}\\s*\\(`);
    if (re.test(testAdded)) coupledSigs.push(fn);
  }
  if (coupledSigs.length > 0) {
    reasons.push(`sig-coupled(${coupledSigs.slice(0, 3).join(',')})`);
  }

  // 3. Exact undocumented error / HELP string coupling check
  if (/# HELP\b|# TYPE\b/.test(testAdded)) {
    reasons.push('metric-help-string-coupled');
  }
  const customErrStrings = [];
  for (const l of testAddedLines) {
    const m = l.match(/(?:contains|errMsg|expectedErr|wantErrMsg|expectedError|errorContains)\s*:\s*"([^"]{15,})"/i);
    if (m && !specText.includes(m[1])) {
      customErrStrings.push(m[1].slice(0, 40));
    }
  }
  if (customErrStrings.length > 0) {
    reasons.push(`exact-error-string-coupled(${customErrStrings[0]})`);
  }

  // 4. Cross-section & quality score
  let score = preScore(rec);
  const hasFeatureGateInTest = /SetFeatureGateDuringTest|DefaultFeatureGate/.test(testAdded);
  const hasPRR = /###\s+Feature Enablement and Rollback/i.test(specText);
  if (hasFeatureGateInTest) score += 25;
  if (hasFeatureGateInTest && hasPRR) score += 15;
  if (/ignoreErrValueDetail|ErrorTypeInvalid|ErrorTypeForbidden|ErrorTypeRequired/.test(testAdded)) score += 15;
  if (testAddedLines.length >= 40) score += 10;

  return {
    pass: reasons.length === 0,
    reasons,
    score,
    hasFeatureGateInTest,
    testAddedCount: testAddedLines.length,
    prodCount: prodFiles.length,
  };
}

const passed = [];
const rejected = [];
for (let i = 0; i < toFetch.length; i++) {
  const rec = toFetch[i];
  try {
    const files = ghJson(['api', '--paginate', `repos/kubernetes/kubernetes/pulls/${rec.pr.number}/files?per_page=100`]);
    const specText = git(enhClone, 'show', `${rec.document.pinnedCommit}:${rec.document.path}`);
    const res = auditPR(rec, files, specText);
    if (res.pass) {
      passed.push({ rec, audit: res });
      console.error(
        `[PASS ${passed.length}] ${rec.caseId} (${rec.familyId}, ${rec.temporalStratum}, score=${res.score}, fg=${res.hasFeatureGateInTest}, +${res.testAddedCount}t) ${rec.pr.title}`,
      );
    } else {
      rejected.push({ caseId: rec.caseId, familyId: rec.familyId, reasons: res.reasons, title: rec.pr.title });
    }
  } catch (err) {
    rejected.push({ caseId: rec.caseId, familyId: rec.familyId, reasons: [`fetch-error: ${err.message}`], title: rec.pr.title });
  }
}

// Pick best 1 candidate per distinct family up to `limit`
passed.sort((a, b) => b.audit.score - a.audit.score);
const selected = [];
const chosenFamilies = new Set();
for (const item of passed) {
  if (chosenFamilies.has(item.rec.familyId)) continue;
  chosenFamilies.add(item.rec.familyId);
  selected.push({
    ...item.rec,
    prefilter: {
      score: item.audit.score,
      hasFeatureGateInTest: item.audit.hasFeatureGateInTest,
      testAddedCount: item.audit.testAddedCount,
    },
  });
  if (selected.length >= limit) break;
}

mkdirSync(dirname(outPath), { recursive: true });
const outObj = {
  generatedAt: new Date().toISOString(),
  summary: {
    inspected: toFetch.length,
    passedPreFilter: passed.length,
    distinctPassedFamilies: new Set(passed.map((x) => x.rec.familyId)).size,
    selected: selected.length,
    selectedFresh: selected.filter((r) => r.temporalStratum === 'fresh-2025-2026').length,
    selectedWithFeatureGate: selected.filter((r) => r.prefilter.hasFeatureGateInTest).length,
    rejected: rejected.length,
  },
  kubernetes: selected,
  keycloak: [],
  rejectedSample: rejected.slice(0, 60),
};
writeFileSync(outPath, JSON.stringify(outObj, null, 2));
console.error('[prefilter] DONE:', JSON.stringify(outObj.summary));
