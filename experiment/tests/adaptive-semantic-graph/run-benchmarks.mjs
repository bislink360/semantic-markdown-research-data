#!/usr/bin/env node
// Full deterministic offline property, trade-off, robustness, and real-corpus benchmark runner
// for Semantic Markdown v9.0.0 (`adaptive-semantic-graph`, zero paid API calls).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RESEARCH_ROOT,
  resolvePinnedSmdCli,
  round4,
  runSuiteP1NonInterferenceAndRuleCarry,
  runSuiteP2ParityAndHubTradeoff,
  runSuiteP3FeedbackRobustnessAndProvenance,
  runSuiteP4ExposureVsTimeDecayAndSensitivity,
  runSuiteP5FairBm25RealRetrieval,
} from './benchmarks.mjs';

function parseArgs(argv) {
  const opts = { ref: 'v9.0.0', label: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ref') opts.ref = argv[++i];
    else if (a === '--label') opts.label = argv[++i];
  }
  return opts;
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv);
  const pinned = resolvePinnedSmdCli({ gitRef: opts.ref });
  const runId = opts.label || `scp-osp-${opts.ref}-${pinned.commitSha.slice(0, 7)}-complete`;
  const outDir = path.join(RESEARCH_ROOT, 'experiment', 'runs', 'adaptive-semantic-graph', runId);

  if (existsSync(outDir)) {
    throw new Error(`Immutable run directory already exists: ${outDir} (pass a distinct --label)`);
  }
  mkdirSync(outDir, { recursive: true });

  console.log(`[adaptive-semantic-graph] Pinned ${pinned.gitRef} (${pinned.commitSha}) -> ${pinned.versionString}`);
  console.log(`[adaptive-semantic-graph] CLI SHA-256: ${pinned.cliSha256}`);

  console.log('[adaptive-semantic-graph] Running P1 (Non-interference, cross-file applies-to carry, rule-first budget)...');
  const p1 = await runSuiteP1NonInterferenceAndRuleCarry(pinned.smdCli);

  console.log('[adaptive-semantic-graph] Running P2 (Parity invariant, Synthetic 100..10k, R1 v9.0.0 docs, R2 97 KEPs, Top-M sweep)...');
  const p2 = await runSuiteP2ParityAndHubTradeoff(pinned.smdCli, {
    synthScales: [100, 1000, 5000, 10000],
    queryCount: 50,
    maxKeps: null,
    runTopMSweep: true,
  });

  console.log('[adaptive-semantic-graph] Running P3 (SQLite feedback noise sweep 0..40%, true implicit-only, cap-at-base, replay/revert)...');
  const p3 = await runSuiteP3FeedbackRobustnessAndProvenance(pinned.smdCli, {
    numSeeds: 5,
    sessions: 10,
    noiseRates: [0.0, 0.1, 0.2, 0.3, 0.4],
  });

  console.log('[adaptive-semantic-graph] Running P4 (Exposure vs. wall-clock decay over 180 days & smd.config.json sensitivity)...');
  const p4 = await runSuiteP4ExposureVsTimeDecayAndSensitivity(pinned.smdCli);

  console.log('[adaptive-semantic-graph] Running P5 (Fair blanked+preamble BM25 vs. smd graph on real v9.0.0 docs)...');
  const p5 = await runSuiteP5FairBm25RealRetrieval(pinned.smdCli);

  const durationSec = round4((performance.now() - t0) / 1000);
  const cpus = os.cpus();
  const manifest = {
    runId,
    generatedAt: new Date().toISOString(),
    durationSec,
    apiSpendUsd: 0,
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpus[0]?.model ?? 'unknown',
      logicalCores: cpus.length,
      totalMemoryGb: round4(os.totalmem() / 1024 ** 3),
    },
    product: {
      gitRef: pinned.gitRef,
      commitSha: pinned.commitSha,
      versionString: pinned.versionString,
      cliSha256: pinned.cliSha256,
    },
  };

  const summary = {
    ...manifest,
    p1NonInterferenceAndRuleCarry: p1,
    p2ParityScalingAndTopMTradeoff: p2,
    p3FeedbackRobustnessAndProvenance: p3,
    p4ExposureDecayAndSensitivity: p4,
    p5FairBm25RealCorpusRetrieval: p5,
  };

  writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(outDir, 'results-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[adaptive-semantic-graph] Completed in ${durationSec}s -> ${path.join(outDir, 'results-summary.json')}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
