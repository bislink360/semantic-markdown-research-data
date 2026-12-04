// Stage 2 Automated Offline Replay Gate (fail-before / pass-after verifier).
// Exports history-free base and result trees via `git archive` into an isolated scratch folder,
// transplants the evaluator-owned unit test files from the result commit onto the base tree,
// runs the unit-test command across 2 clean repeats, and confirms:
//   - Base + evaluator tests -> FAIL (proves the test catches the missing/pre-change behavior)
//   - Result + evaluator tests -> PASS (proves deterministic offline pass)
//
// Usage:
//   node replay-gate.mjs --repo <clone> --base <sha> --result <sha> --tests <p1,p2> --cmd "<shell cmd>" --work <scratchDir> [--repeats 2] [--out report.json]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[k] = v;
    }
  }
  return args;
}

function exportTree(repo, rev, destDir) {
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const archive = execFileSync('git', ['-C', repo, 'archive', '--format=tar', rev], {
    maxBuffer: 1 << 30,
  });
  const tar = spawnSync('tar', ['-xf', '-', '-C', destDir], { input: archive, maxBuffer: 1 << 26 });
  if (tar.status !== 0) {
    throw new Error(`tar extract failed for ${rev}: ${tar.stderr?.toString('utf8')}`);
  }
}

function transplantFiles(repo, rev, relPaths, destDir) {
  for (const rel of relPaths) {
    const content = execFileSync('git', ['-C', repo, '-c', 'core.longpaths=true', 'show', `${rev}:${rel}`], {
      maxBuffer: 1 << 28,
    });
    const full = join(destDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function runTestCmd(cmd, cwd, timeoutMs) {
  const t0 = Date.now();
  const isWin = process.platform === 'win32';
  const res = spawnSync(isWin ? 'powershell.exe' : 'sh', isWin ? ['-NoProfile', '-Command', cmd] : ['-c', cmd], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1 << 26,
  });
  return {
    exitCode: res.status,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    durationMs: Date.now() - t0,
    stdoutTail: (res.stdout || '').slice(-1500),
    stderrTail: (res.stderr || '').slice(-1500),
  };
}

export function verifyReplay({ repo, base, result, testFiles, cmd, workDir, repeats = 2, timeoutMs = 300_000 }) {
  const baseDir = join(workDir, 'base-with-tests');
  const resultDir = join(workDir, 'result-tree');

  exportTree(repo, base, baseDir);
  transplantFiles(repo, result, testFiles, baseDir);
  exportTree(repo, result, resultDir);

  const baseRuns = [];
  const resultRuns = [];
  for (let r = 1; r <= repeats; r++) {
    baseRuns.push({ repeat: r, ...runTestCmd(cmd, baseDir, timeoutMs) });
    resultRuns.push({ repeat: r, ...runTestCmd(cmd, resultDir, timeoutMs) });
  }

  const baseFailsAll = baseRuns.every((x) => !x.timedOut && x.exitCode !== 0);
  const resultPassesAll = resultRuns.every((x) => !x.timedOut && x.exitCode === 0);
  const flaky =
    new Set(baseRuns.map((x) => x.exitCode === 0)).size > 1 ||
    new Set(resultRuns.map((x) => x.exitCode === 0)).size > 1;

  return {
    verifiedAt: new Date().toISOString(),
    base,
    result,
    testFiles,
    cmd,
    repeats,
    status: flaky ? 'flaky' : baseFailsAll && resultPassesAll ? 'passed' : 'failed',
    baseFailsAll,
    resultPassesAll,
    baseRuns,
    resultRuns,
  };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.repo || !a.base || !a.result || !a.tests || !a.cmd || !a.work) {
    console.error('Usage: node replay-gate.mjs --repo <clone> --base <sha> --result <sha> --tests <p1,p2> --cmd "<cmd>" --work <dir> [--repeats 2] [--out report.json]');
    process.exit(1);
  }
  const report = verifyReplay({
    repo: a.repo,
    base: a.base,
    result: a.result,
    testFiles: a.tests.split(',').map((s) => s.trim()).filter(Boolean),
    cmd: a.cmd,
    workDir: a.work,
    repeats: Number(a.repeats || 2),
    timeoutMs: Number(a.timeoutMs || 300_000),
  });
  if (a.out) {
    mkdirSync(dirname(a.out), { recursive: true });
    writeFileSync(a.out, JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ status: report.status, baseFailsAll: report.baseFailsAll, resultPassesAll: report.resultPassesAll }, null, 2));
  process.exit(report.status === 'passed' ? 0 : 2);
}
