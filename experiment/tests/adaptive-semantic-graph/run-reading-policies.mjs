#!/usr/bin/env node
// Runner for Suite P6 (raw Markdown reading versus `smd graph` context) and the same-version
// ablation of the inferred-link cap on the KEP corpus. Offline, no API calls.
//
// Usage:
//   node experiment/tests/adaptive-semantic-graph/run-reading-policies.mjs [--ref v9.0.0] [--label <run-id>] [--skip-cap]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RESEARCH_ROOT, resolvePinnedSmdCli, round4 } from './benchmarks.mjs';
import { runCapAblationOnKeps, runReverseRuleIllustration, runSuiteP6ReadingPolicies } from './reading-policies.mjs';

function parseArgs(argv) {
  const opts = { ref: 'v9.0.0', label: null, skipCap: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ref') opts.ref = argv[++i];
    else if (a === '--label') opts.label = argv[++i];
    else if (a === '--skip-cap') opts.skipCap = true;
  }
  return opts;
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv);
  const pinned = resolvePinnedSmdCli({ gitRef: opts.ref });
  const runId = opts.label || `scp-osp-${opts.ref}-${pinned.commitSha.slice(0, 7)}-p6-reading-policies`;
  const outDir = path.join(RESEARCH_ROOT, 'experiment', 'runs', 'adaptive-semantic-graph', runId);
  if (existsSync(outDir)) {
    throw new Error(`Immutable run directory already exists: ${outDir} (pass a distinct --label)`);
  }

  console.log(`[reading-policies] Pinned ${pinned.gitRef} (${pinned.commitSha}) -> ${pinned.versionString}`);
  console.log('[reading-policies] Running P6 part A (reading policies on the docs corpus) ...');
  const readingPolicies = await runSuiteP6ReadingPolicies(pinned.smdCli);
  console.log('[reading-policies] Running P6 part B (rule that points at a section from an unlinked file) ...');
  const reverseRuleIllustration = await runReverseRuleIllustration(pinned.smdCli);
  let capAblation = null;
  if (!opts.skipCap) {
    console.log('[reading-policies] Running part C (inferred-link cap on and off, KEP corpus) ...');
    capAblation = await runCapAblationOnKeps(pinned.smdCli);
  }

  const cpus = os.cpus();
  const manifest = {
    runId,
    generatedAt: new Date().toISOString(),
    durationSec: round4((performance.now() - t0) / 1000),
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
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(
    path.join(outDir, 'results-summary.json'),
    JSON.stringify({ ...manifest, p6ReadingPolicies: readingPolicies, reverseRuleIllustration, capAblation }, null, 2) + '\n',
  );
  console.log(`[reading-policies] Completed in ${manifest.durationSec}s -> ${path.join(outDir, 'results-summary.json')}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
