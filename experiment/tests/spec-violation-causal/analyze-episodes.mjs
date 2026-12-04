// Statistical Analysis, Holm-Bonferroni Adjustment, LaTeX Table Generator, and Gate D
// Blinded Audit Exporter for the JSS Specification-Violation Study (`spec-violation-causal`).
//
// Reads all `episode-result.json` files under a runs directory and emits:
//   - `results-summary.json`: per-arm pass rates (overall, single, cross, fresh vs pre-2025),
//     M1-M4 mechanism shares, token ratios, exact McNemar p-values, Holm-Bonferroni adjusted p-values,
//     and paired family-clustered bootstrap 95% CIs.
//   - `tables.tex`: camera-ready Elsevier JSS booktabs LaTeX tables.
//   - `gate-d-blinded-audit.json` (optional `--export-gate-d`): stratified 25% blinded M2/M4
//     human adjudication packet with arm labels stripped.
//
// Usage:
//   node analyze-episodes.mjs --runs <runsDir> --out <analysisOutDir> [--export-gate-d] [--seed 20261129]

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exactMcNemarP, MECHANISMS, pairedFamilyBootstrap } from './classify-violation.mjs';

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

export function holmBonferroni(entries) {
  // entries: Array<{ id: string, p: number }>
  const indexed = entries.map((e, i) => ({ ...e, _idx: i }));
  indexed.sort((a, b) => a.p - b.p);
  const m = indexed.length;
  let runningMax = 0;
  for (let k = 0; k < m; k++) {
    const rawAdj = Math.min(1.0, indexed[k].p * (m - k));
    runningMax = Math.max(runningMax, rawAdj);
    indexed[k].pHolm = +runningMax.toFixed(6);
  }
  indexed.sort((a, b) => a._idx - b._idx);
  return indexed.map(({ _idx, ...rest }) => rest);
}

function collectEpisodeResults(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectEpisodeResults(full, out);
    } else if (entry.name === 'episode-result.json') {
      out.push({ path: full, data: JSON.parse(readFileSync(full, 'utf8')) });
    }
  }
  return out;
}

function mechanismCounts(episodes) {
  const counts = Object.fromEntries(Object.values(MECHANISMS).map((m) => [m, 0]));
  let totalObligations = 0;
  for (const ep of episodes) {
    for (const ob of ep.obligations || []) {
      counts[ob.mechanism] = (counts[ob.mechanism] || 0) + 1;
      totalObligations++;
    }
  }
  return { totalObligations, counts };
}

function episodeUsd(ep) {
  const t = ep.totals || {};
  return (
    ((t.inputTokens || 0) * 3.0 +
      (t.outputTokens || 0) * 15.0 +
      (t.cacheReadTokens || 0) * 0.3 +
      (t.cacheWriteTokens || 0) * 3.75) /
    1_000_000
  );
}

function summarizeGroup(episodes) {
  const n = episodes.length;
  const passed = episodes.filter((e) => e.strictPass).length;
  const meanInput = n ? Math.round(episodes.reduce((s, e) => s + (e.totals?.inputTokens || 0), 0) / n) : 0;
  const meanOutput = n ? Math.round(episodes.reduce((s, e) => s + (e.totals?.outputTokens || 0), 0) / n) : 0;
  const meanCacheRead = n ? Math.round(episodes.reduce((s, e) => s + (e.totals?.cacheReadTokens || 0), 0) / n) : 0;
  const meanCacheWrite = n ? Math.round(episodes.reduce((s, e) => s + (e.totals?.cacheWriteTokens || 0), 0) / n) : 0;
  const meanTotalPrompt = meanInput + meanCacheRead + meanCacheWrite;
  const meanDocChars = n ? Math.round(episodes.reduce((s, e) => s + (e.totals?.docPayloadChars || 0), 0) / n) : 0;
  const meanDocReads = n ? +(episodes.reduce((s, e) => s + (e.totals?.docReads || 0), 0) / n).toFixed(2) : 0;
  const meanTurns = n ? +(episodes.reduce((s, e) => s + (e.totals?.turns || 0), 0) / n).toFixed(1) : 0;
  const meanEstUsd = n ? +(episodes.reduce((s, e) => s + episodeUsd(e), 0) / n).toFixed(3) : 0;
  return {
    episodes: n,
    passed,
    passRate: n ? +(passed / n).toFixed(4) : null,
    meanInputTokens: meanInput,
    meanOutputTokens: meanOutput,
    meanCacheReadTokens: meanCacheRead,
    meanCacheWriteTokens: meanCacheWrite,
    meanTotalPromptTokens: meanTotalPrompt,
    meanDocPayloadChars: meanDocChars,
    meanDocReads,
    meanTurns,
    meanEstUsd,
    mechanisms: mechanismCounts(episodes),
  };
}

function episodeScope(ep) {
  return (ep.obligations || []).some((o) => o.scope === 'cross') ? 'cross' : 'single';
}

export function pairedArmContrast(episodes, armA, armB, scopeFilter = null, seed = 20261129) {
  const filtered = scopeFilter && scopeFilter !== 'all' ? episodes.filter((e) => episodeScope(e) === scopeFilter) : episodes;
  const byFamily = new Map();
  for (const ep of filtered) {
    if (ep.arm !== armA && ep.arm !== armB) continue;
    if (!byFamily.has(ep.familyId)) byFamily.set(ep.familyId, { a: [], b: [] });
    const slot = byFamily.get(ep.familyId);
    if (ep.arm === armA) slot.a.push(ep.strictPass ? 1 : 0);
    if (ep.arm === armB) slot.b.push(ep.strictPass ? 1 : 0);
  }

  const familyPairs = [];
  let bWinsA = 0; // A pass, B fail (at family majority/exact-pair level)
  let cWinsB = 0; // A fail, B pass
  for (const [familyId, slot] of byFamily.entries()) {
    if (!slot.a.length || !slot.b.length) continue;
    const meanA = slot.a.reduce((x, y) => x + y, 0) / slot.a.length;
    const meanB = slot.b.reduce((x, y) => x + y, 0) / slot.b.length;
    familyPairs.push({ familyId, a: meanA, b: meanB });
    const binA = meanA >= 0.5 ? 1 : 0;
    const binB = meanB >= 0.5 ? 1 : 0;
    if (binA === 1 && binB === 0) bWinsA++;
    if (binA === 0 && binB === 1) cWinsB++;
  }

  const boot = pairedFamilyBootstrap(familyPairs, 10000, seed);
  const pMcNemar = +exactMcNemarP(bWinsA, cWinsB).toFixed(6);
  return {
    contrast: `${armA} vs ${armB}`,
    scope: scopeFilter || 'all',
    pairedFamilies: familyPairs.length,
    discordantAWins: bWinsA,
    discordantBWins: cWinsB,
    meanA: boot.meanA,
    meanB: boot.meanB,
    diff: boot.diff,
    ci95: boot.ci95,
    pMcNemar,
  };
}

export function analyzeEpisodes(episodeList, seed = 20261129) {
  const arms = [...new Set(episodeList.map((e) => e.arm))].sort();
  const byArm = {};
  for (const arm of arms) {
    const eps = episodeList.filter((e) => e.arm === arm);
    byArm[arm] = {
      overall: summarizeGroup(eps),
      cross: summarizeGroup(eps.filter((e) => episodeScope(e) === 'cross')),
      single: summarizeGroup(eps.filter((e) => episodeScope(e) === 'single')),
    };
  }

  // Primary confirmatory contrast (RQ2): SMD-CARRY vs PLAIN-PARTIAL on cross-section obligations
  const primary = pairedArmContrast(episodeList, 'SMD-CARRY', 'PLAIN-PARTIAL', 'cross', seed);

  // Secondary contrasts with Holm-Bonferroni family-wise error control
  const secondaryRaw = [
    pairedArmContrast(episodeList, 'SMD-CARRY', 'PLAIN-PARTIAL+RULES', 'cross', seed + 1),
    pairedArmContrast(episodeList, 'SMD-CARRY', 'FULL-DOC', 'cross', seed + 2),
    pairedArmContrast(episodeList, 'SMD-CARRY', 'PLAIN-PARTIAL', 'all', seed + 3),
    pairedArmContrast(episodeList, 'PLAIN-PARTIAL+RULES', 'PLAIN-PARTIAL', 'cross', seed + 4),
  ];
  const secondaryAdjusted = holmBonferroni(secondaryRaw.map((c, i) => ({ id: `${c.contrast} (${c.scope})`, p: c.pMcNemar, idx: i })));
  const secondary = secondaryRaw.map((c, i) => ({ ...c, pHolm: secondaryAdjusted[i].pHolm }));

  return {
    generatedAt: new Date().toISOString(),
    totalEpisodes: episodeList.length,
    distinctFamilies: new Set(episodeList.map((e) => e.familyId)).size,
    byArm,
    primaryContrast: primary,
    secondaryContrasts: secondary,
  };
}

export function renderLatexTables(summary) {
  const fmtPct = (v) => (v == null ? '--' : `${(v * 100).toFixed(1)}\\%`);
  const rows = [];
  for (const arm of ['FULL-DOC', 'SMD-CARRY', 'PLAIN-PARTIAL+RULES', 'PLAIN-PARTIAL', 'NO-DOC']) {
    const g = summary.byArm[arm];
    if (!g) continue;
    const mc = g.overall.mechanisms.counts;
    const docKb = (g.overall.meanDocPayloadChars / 1000).toFixed(1);
    const usd = `\\$${g.overall.meanEstUsd.toFixed(2)}`;
    rows.push(
      `\\code{${arm.replace(/_/g, '\\_')}} & ${g.overall.episodes} & ${fmtPct(g.overall.passRate)} & ${fmtPct(g.single.passRate)} & ${fmtPct(g.cross.passRate)} & ${mc.M1_UNSEEN} & ${mc.M2_READ_AND_DROPPED} & ${mc.M3A_HANDOFF_DROP} & ${mc.M3B_VERIFY_REGRESSION} & ${mc.M4_IMPLEMENTATION_DEFECT} & ${docKb} & ${usd} \\\\`,
    );
  }
  return [
    '% Auto-generated by experiment/tests/spec-violation-causal/analyze-episodes.mjs',
    '\\begin{table*}[t]',
    '\\centering',
    '\\caption{Executable specification compliance, overall causal failure attribution (M1--M4 across all evaluated obligations), mean specification payload delivered per episode (KB), and estimated API cost per episode across reading conditions.}',
    '\\label{tab:main-results}',
    '\\footnotesize',
    '\\setlength{\\tabcolsep}{4pt}',
    '\\resizebox{\\textwidth}{!}{%',
    '\\begin{tabular}{lrrrrrrrrrrr}',
    '\\toprule',
    'Condition & $N$ & Overall & Single & Cross & M1 & M2 & M3a & M3b & M4 & Doc KB & Est.\\ Cost \\\\',
    '\\midrule',
    ...rows,
    '\\bottomrule',
    '\\end{tabular}%',
    '}',
    '\\end{table*}',
    '',
  ].join('\n');
}

export function buildBlindedGateDAuditBundle(episodeRecords, fraction = 0.25, seed = 20261129) {
  // Select M2 and M4 failures, shuffle deterministically, strip arm & provider labels for blinded human audit.
  const candidates = [];
  for (const rec of episodeRecords) {
    const ep = rec.data;
    for (const ob of ep.obligations || []) {
      if (ob.mechanism === MECHANISMS.M2_READ_AND_DROPPED || ob.mechanism === MECHANISMS.M4_IMPLEMENTATION_DEFECT) {
        candidates.push({
          episodePath: rec.path,
          episodeId: ep.episodeId,
          arm: ep.arm,
          caseId: ep.caseId,
          familyId: ep.familyId,
          obligationId: ob.obligationId,
          autoMechanism: ob.mechanism,
          seenS1: ob.seenS1,
          seenS2: ob.seenS2,
          seenS3: ob.seenS3,
          passS2: ob.passS2,
          passS3: ob.passS3,
        });
      }
    }
  }
  // Deterministic Fisher-Yates shuffle
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  const take = Math.max(candidates.length ? 1 : 0, Math.ceil(candidates.length * fraction));
  const selected = candidates.slice(0, take);
  const blinded = selected.map((c, idx) => ({
    auditId: `GATE-D-${String(idx + 1).padStart(3, '0')}`,
    caseId: c.caseId,
    familyId: c.familyId,
    obligationId: c.obligationId,
    seenS1: c.seenS1,
    seenS2: c.seenS2,
    seenS3: c.seenS3,
    passS2: c.passS2,
    passS3: c.passS3,
    // Arm & autoMechanism intentionally blinded for independent human rating
    rater1Mechanism: null,
    rater2Mechanism: null,
    notes: '',
  }));
  const privateKey = selected.map((c, idx) => ({
    auditId: `GATE-D-${String(idx + 1).padStart(3, '0')}`,
    episodeId: c.episodeId,
    episodePath: c.episodePath,
    arm: c.arm,
    autoMechanism: c.autoMechanism,
  }));
  return { blinded, privateKey };
}

export function buildBlindedGateDAudit(episodeRecords, fraction = 0.25, seed = 20261129) {
  return buildBlindedGateDAuditBundle(episodeRecords, fraction, seed).blinded;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.runs || !a.out) {
    console.error('Usage: node analyze-episodes.mjs --runs <runsDir> --out <outDir> [--export-gate-d] [--seed 20261129]');
    process.exit(1);
  }
  const seed = Number(a.seed || 20261129);
  const records = collectEpisodeResults(a.runs);
  const summary = analyzeEpisodes(records.map((r) => r.data), seed);
  mkdirSync(a.out, { recursive: true });
  writeFileSync(join(a.out, 'results-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  writeFileSync(join(a.out, 'tables.tex'), renderLatexTables(summary), 'utf8');
  if (a['export-gate-d'] === 'true') {
    const { blinded, privateKey } = buildBlindedGateDAuditBundle(records, 0.25, seed);
    writeFileSync(join(a.out, 'gate-d-blinded-audit.json'), JSON.stringify(blinded, null, 2) + '\n', 'utf8');
    writeFileSync(join(a.out, 'gate-d-key-PRIVATE.json'), JSON.stringify(privateKey, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify({ episodes: summary.totalEpisodes, families: summary.distinctFamilies, primaryContrast: summary.primaryContrast, secondaryContrasts: summary.secondaryContrasts }, null, 2));
}
