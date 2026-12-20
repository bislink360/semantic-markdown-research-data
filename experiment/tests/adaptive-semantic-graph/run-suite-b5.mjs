// Execute deterministic Suite B5 (Real Open-Source Specification Corpora & SQLite FTS5 BM25 Baseline)
// on archive-pinned Semantic Markdown v8.0.0 and write an immutable results JSON folder under
// experiment/runs/adaptive-semantic-graph/. Makes zero paid API or network calls.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PINNED_REF,
  RESEARCH_ROOT,
  resolvePinnedSmdCli,
  runSuiteB5RealCorporaAndBm25Baseline,
} from './benchmarks.mjs';

async function main() {
  const gitRef = DEFAULT_PINNED_REF;
  const labelArgIdx = process.argv.indexOf('--label');
  const label = labelArgIdx >= 0 && process.argv[labelArgIdx + 1]
    ? process.argv[labelArgIdx + 1]
    : 'scp-osp-b5-real-bm25-v2-v8.0.0';
  const pinned = resolvePinnedSmdCli({ gitRef });
  const shortSha = pinned.commitSha.slice(0, 7);

  const targetDir = path.join(
    RESEARCH_ROOT,
    'experiment',
    'runs',
    'adaptive-semantic-graph',
    `${label}-${shortSha}`,
  );

  if (existsSync(path.join(targetDir, 'results-summary.json'))) {
    throw new Error(`Immutable run folder already exists: ${targetDir}`);
  }
  mkdirSync(targetDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  console.log(`[adaptive-semantic-graph] Running B5 on ${pinned.versionString} (${pinned.commitSha})...`);
  const b5 = await runSuiteB5RealCorporaAndBm25Baseline(pinned.smdCli, {
    gitRef,
    queryCount: 50,
  });

  const totalDurationMs = Math.round((performance.now() - t0) * 100) / 100;
  const completedAt = new Date().toISOString();
  const cpus = os.cpus();

  const manifest = {
    experiment: 'adaptive-semantic-graph',
    suite: 'B5-real-corpora-and-bm25-baseline',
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
    b5RealCorporaAndBm25Baseline: b5,
  };

  writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(targetDir, 'results-summary.json'), JSON.stringify(resultsSummary, null, 2) + '\n');
  console.log(`[adaptive-semantic-graph] B5 completed in ${(totalDurationMs / 1000).toFixed(2)}s -> ${targetDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
