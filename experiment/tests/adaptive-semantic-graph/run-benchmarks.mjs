// Execute all four deterministic benchmark suites (B1-B4) on archive-pinned Semantic Markdown v8.0.0
// and write immutable manifest + results-summary JSON files under experiment/runs/adaptive-semantic-graph/.
// Makes zero paid model or external network calls.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PINNED_REF,
  RESEARCH_ROOT,
  resolvePinnedSmdCli,
  runSuiteB1AudienceContract,
  runSuiteB2IncrementalParity,
  runSuiteB3StigmergicConvergence,
  runSuiteB4CteScaling,
} from './benchmarks.mjs';

function parseCliArgs(argv) {
  let outDir = null;
  let gitRef = DEFAULT_PINNED_REF;
  let label = 'scp-osp-v8.0.0';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i];
    else if (argv[i] === '--ref' && argv[i + 1]) gitRef = argv[++i];
    else if (argv[i] === '--label' && argv[i + 1]) label = argv[++i];
  }
  return { outDir, gitRef, label };
}

async function main() {
  const { outDir, gitRef, label } = parseCliArgs(process.argv.slice(2));
  const pinned = resolvePinnedSmdCli({ gitRef });
  const shortSha = pinned.commitSha.slice(0, 7);

  const targetDir = outDir
    ? path.resolve(outDir)
    : path.join(RESEARCH_ROOT, 'experiment', 'runs', 'adaptive-semantic-graph', `${label}-${shortSha}`);

  if (existsSync(path.join(targetDir, 'results-summary.json'))) {
    throw new Error(
      `Immutable run folder already exists: ${targetDir}. Pass a distinct --label or --out path for a new measurement.`,
    );
  }
  mkdirSync(targetDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  console.log(`[adaptive-semantic-graph] Pinned CLI: ${pinned.versionString} (${pinned.gitRef} @ ${pinned.commitSha})`);
  console.log('[adaptive-semantic-graph] Running B1: Transitive audience isolation & contract projection...');
  const b1 = await runSuiteB1AudienceContract(pinned.smdCli);

  console.log('[adaptive-semantic-graph] Running B2: Incremental topology parity & weight continuity...');
  const b2 = await runSuiteB2IncrementalParity(pinned.smdCli);

  console.log('[adaptive-semantic-graph] Running B3: Bounded stigmergic feedback & ignore-streak convergence...');
  const b3 = await runSuiteB3StigmergicConvergence(pinned.smdCli);

  console.log('[adaptive-semantic-graph] Running B4: SQLite WAL indexing & Recursive CTE scaling (100..10,000 sections)...');
  const b4 = await runSuiteB4CteScaling(pinned.smdCli, {
    scales: [100, 1000, 5000, 10000],
    queriesPerScale: 50,
  });

  const totalDurationMs = Math.round((performance.now() - t0) * 100) / 100;
  const completedAt = new Date().toISOString();

  const cpus = os.cpus();
  const manifest = {
    experiment: 'adaptive-semantic-graph',
    protocol: 'docs/studies/adaptive-semantic-graph-software-study.smd',
    targetPublication: 'Science of Computer Programming (Original Software Publications)',
    paidApiCalls: 0,
    startedAt,
    completedAt,
    totalDurationMs,
    product: {
      gitRef: pinned.gitRef,
      commitSha: pinned.commitSha,
      versionString: pinned.versionString,
      cliSha256: pinned.cliSha256,
    },
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpus[0]?.model ?? 'unknown',
      cpuLogicalCores: cpus.length,
      totalMemoryGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
    },
  };

  const resultsSummary = {
    manifest,
    b1AudienceAndContract: b1,
    b2IncrementalTopologyParity: b2,
    b3StigmergicConvergence: b3,
    b4CteScaling: b4,
  };

  writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(targetDir, 'results-summary.json'), JSON.stringify(resultsSummary, null, 2) + '\n');

  console.log(`[adaptive-semantic-graph] Completed in ${(totalDurationMs / 1000).toFixed(2)}s -> ${targetDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
