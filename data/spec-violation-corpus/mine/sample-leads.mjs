// Deterministic seeded family sampler for the JSS causal specification-violation study.
// Selects at most ONE PR per independent document family (KEP or Keycloak guide),
// stratified by repository and temporal stratum (fresh-2025-2026 vs historical-pre-2025),
// excluding K8s leads whose KEP changed between pr.createdAt and pr.mergedAt unless requested.
//
// Usage:
//   node sample-leads.mjs [--seed 20261129] [--out data/spec-violation-corpus/screen/family-frame.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { isUnitTest } from './lib.mjs';

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(arr, rnd) {
  const a = [...arr].sort((x, y) => x.pr.number - y.pr.number);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const seedArg = process.argv.includes('--seed') ? Number(process.argv[process.argv.indexOf('--seed') + 1]) : 20261129;
const outPath = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'data/spec-violation-corpus/screen/family-frame.json';

const k8s = JSON.parse(readFileSync('data/spec-violation-corpus/screen/k8s-screen.json', 'utf8'));
const kc = JSON.parse(readFileSync('data/spec-violation-corpus/screen/keycloak-screen.json', 'utf8'));
const kcc = JSON.parse(readFileSync('data/spec-violation-corpus/screen/keycloak-route-c-screen.json', 'utf8'));

const rnd = mulberry32(seedArg);

// Deduplicate to 1 seeded PR per independent document family.
// Prefer K8s PRs with zero KEP drift between pr.createdAt and pr.mergedAt.
function onePerFamily(leads, preferCleanK8s = false) {
  const byFam = new Map();
  for (const r of seededShuffle(leads, rnd)) {
    if (!byFam.has(r.familyId)) byFam.set(r.familyId, []);
    byFam.get(r.familyId).push(r);
  }
  const chosen = [];
  for (const [fam, list] of [...byFam.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const clean = preferCleanK8s ? list.filter((x) => !x.document?.modifiedBetweenCreateAndMerge) : list;
    const pool = clean.length ? clean : list;
    // Within the family, prefer fresh-2025-2026 if available, else seeded first.
    const fresh = pool.filter((x) => x.temporalStratum === 'fresh-2025-2026');
    const pick = (fresh.length ? fresh : pool)[0];
    chosen.push({ ...pick, familyPoolSize: list.length });
  }
  return seededShuffle(chosen, rnd);
}

const k8sLeads = k8s.records.filter((r) => r.screen === 'lead' && r.pr.unitTestFiles.some(isUnitTest));
const kcLeads = [...kc.records, ...kcc.records].filter((r) => r.screen === 'lead' && r.pr.unitTestFiles.some(isUnitTest));

const k8sFamilies = onePerFamily(k8sLeads, true);
const kcFamilies = onePerFamily(kcLeads, false);

const summary = {
  generatedAt: new Date().toISOString(),
  seed: seedArg,
  kubernetes: {
    rawLeads: k8sLeads.length,
    independentFamilies: k8sFamilies.length,
    fresh2025_2026Families: k8sFamilies.filter((r) => r.temporalStratum === 'fresh-2025-2026').length,
    zeroPostCreateKepDrift: k8sFamilies.filter((r) => !r.document?.modifiedBetweenCreateAndMerge).length,
  },
  keycloak: {
    rawLeads: kcLeads.length,
    independentFamilies: kcFamilies.length,
    fresh2025_2026Families: kcFamilies.filter((r) => r.temporalStratum === 'fresh-2025-2026').length,
  },
  totalIndependentFamilies: k8sFamilies.length + kcFamilies.length,
};

writeFileSync(
  outPath,
  JSON.stringify(
    {
      summary,
      kubernetes: k8sFamilies,
      keycloak: kcFamilies,
    },
    null,
    2,
  ),
);
console.log(JSON.stringify(summary, null, 2));
