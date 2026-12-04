// Batch Stage 2 Offline Replay Orchestrator (Docker-isolated, fail-before / pass-after).
// Verifies deterministic offline unit-test replay for seeded families in `family-frame.json`:
//   - Kubernetes: uses in-tree `vendor/` with `go test -mod=vendor -count=1` inside `golang:1.25` with `--network=none`.
//   - Keycloak  : warms a shared `.m2` cache once per module, then verifies 2 clean repeats with `mvn -o` and `--network=none`
//                 inside `maven:3.9.9-eclipse-temurin-21`.
//
// Usage:
//   node batch-replay.mjs --repo kubernetes|keycloak --count 6 --work <scratchDir> --out <out.json> [--kc-clone <path>] [--repeats 2] [--cases id1,id2]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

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

function toDockerMountPath(winPath) {
  const abs = resolve(winPath);
  if (process.platform !== 'win32') return abs;
  // Convert C:\foo\bar -> /c/foo/bar or C:/foo/bar (Docker Desktop accepts C:/foo/bar reliably)
  return abs.replace(/\\/g, '/');
}

function downloadTarball(repoFull, sha, cacheDir) {
  mkdirSync(cacheDir, { recursive: true });
  const tgz = join(cacheDir, `${repoFull.replace('/', '_')}_${sha.slice(0, 12)}.tar.gz`);
  if (existsSync(tgz)) return tgz;
  console.error(`[tarball] fetching ${repoFull}@${sha.slice(0, 12)}...`);
  const res = spawnSync(
    'gh',
    ['api', `repos/${repoFull}/tarball/${sha}`],
    { maxBuffer: 1 << 30 },
  );
  if (res.status !== 0 || !res.stdout?.length) {
    throw new Error(`gh tarball fetch failed for ${repoFull}@${sha}: ${res.stderr?.toString('utf8')}`);
  }
  writeFileSync(tgz, res.stdout);
  return tgz;
}

function extractTarball(tgzPath, destDir) {
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const res = spawnSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', destDir], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  if (res.status !== 0) {
    throw new Error(`tar extract failed (${tgzPath}): ${res.stderr}`);
  }
}

function exportFromClone(clonePath, sha, destDir) {
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const archive = execFileSync('git', ['-C', clonePath, '-c', 'core.longpaths=true', 'archive', '--format=tar', sha], {
    maxBuffer: 1 << 30,
  });
  const tar = spawnSync('tar', ['-xf', '-', '-C', destDir], { input: archive, maxBuffer: 1 << 26 });
  if (tar.status !== 0) {
    throw new Error(`git archive extract failed for ${sha}: ${tar.stderr?.toString('utf8')}`);
  }
}

function runDocker({ image, mountDir, extraMounts = [], volumeMounts = [], network = 'none', cmd, timeoutMs = 300_000 }) {
  const cname = `smd-replay-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const args = ['run', '--rm', '--name', cname];
  if (network === 'none') args.push('--network=none');
  args.push('-v', `${toDockerMountPath(mountDir)}:/workspace`);
  for (const [host, cont] of extraMounts) {
    args.push('-v', `${toDockerMountPath(host)}:${cont}`);
  }
  for (const [vol, cont] of volumeMounts) {
    args.push('-v', `${vol}:${cont}`);
  }
  args.push('-w', '/workspace', image, 'sh', '-c', cmd);
  const t0 = Date.now();
  const res = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1 << 26,
  });
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  if (timedOut) {
    spawnSync('docker', ['rm', '-f', cname], { encoding: 'utf8' });
  }
  return {
    exitCode: res.status,
    timedOut,
    durationMs: Date.now() - t0,
    stdoutTail: (res.stdout || '').slice(-1500),
    stderrTail: (res.stderr || '').slice(-1500),
  };
}

function formatGoImage(verStr) {
  const m = String(verStr || '').trim().replace(/^go/, '').match(/^(\d+)\.(\d+)/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 1 && minor < 19) return `golang:${major}.${minor}`;
  return `golang:${major}.${minor}-bookworm`;
}

function detectK8sGoImage(treeDir) {
  // 1. .go-version (newer k8s trees)
  const gvPath = join(treeDir, '.go-version');
  if (existsSync(gvPath)) {
    const img = formatGoImage(readFileSync(gvPath, 'utf8'));
    if (img) return img;
  }
  // 2. build/dependencies.yaml ("golang: upstream version", pre-.go-version k8s trees)
  const depsPath = join(treeDir, 'build', 'dependencies.yaml');
  if (existsSync(depsPath)) {
    const txt = readFileSync(depsPath, 'utf8');
    const m = txt.match(/name:\s*["']?golang:\s*upstream version["']?\s*\r?\n\s*version:\s*["']?(\d+\.\d+)/);
    if (m) {
      const img = formatGoImage(m[1]);
      if (img) return img;
    }
  }
  // 3. go.mod fallback
  const goModPath = join(treeDir, 'go.mod');
  if (existsSync(goModPath)) {
    const m = readFileSync(goModPath, 'utf8').match(/^go\s+(\d+\.\d+)/m);
    if (m) {
      const img = formatGoImage(m[1]);
      if (img) return img;
    }
  }
  return 'golang:1.25-bookworm';
}

function k8sTestPackages(unitTestFiles) {
  const dirs = [...new Set(unitTestFiles.map((f) => './' + dirname(f).replace(/\\/g, '/')))];
  // If test sits under staging/src/k8s.io/<mod>/..., Go tests in Kubernetes root work via ./staging/src/... or module path.
  return dirs.map((d) => {
    const m = d.match(/^\.\/staging\/src\/(.+)$/);
    return m ? m[1] : d;
  });
}

function detectMavenModule(testPath) {
  const m = testPath.match(/^(.+?)\/src\/test\/java\//);
  return m ? m[1] : null;
}

function replayKubernetesCase(rec, workDir, repeats) {
  const caseWork = join(workDir, 'cases', rec.caseId);
  const tarCache = join(workDir, 'tarballs');
  const baseDir = join(caseWork, 'base-with-tests');
  const resultDir = join(caseWork, 'result-tree');

  const baseTgz = downloadTarball(rec.repository, rec.pr.baseCommit, tarCache);
  const resTgz = downloadTarball(rec.repository, rec.pr.resultCommit, tarCache);
  extractTarball(baseTgz, baseDir);
  extractTarball(resTgz, resultDir);

  // Transplant evaluator-owned unit test files from result onto base.
  const transplanted = [];
  for (const rel of rec.pr.unitTestFiles) {
    const src = join(resultDir, rel);
    const dst = join(baseDir, rel);
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      transplanted.push(rel);
    }
  }

  const image = detectK8sGoImage(resultDir);
  const pkgs = k8sTestPackages(transplanted);
  const goCache = join(workDir, 'go-build-cache');
  mkdirSync(goCache, { recursive: true });
  const cmd = `GOTOOLCHAIN=local GOCACHE=/gocache go test -mod=vendor -count=1 -v ${pkgs.map((p) => `'${p}'`).join(' ')}`;

  const baseRuns = [];
  const resultRuns = [];
  for (let r = 1; r <= repeats; r++) {
    console.error(`[replay] ${rec.caseId} repeat ${r}/${repeats} (image=${image}, pkgs=${pkgs.join(',')})...`);
    baseRuns.push({
      repeat: r,
      ...runDocker({ image, mountDir: baseDir, extraMounts: [[goCache, '/gocache']], network: 'none', cmd }),
    });
    resultRuns.push({
      repeat: r,
      ...runDocker({ image, mountDir: resultDir, extraMounts: [[goCache, '/gocache']], network: 'none', cmd }),
    });
  }

  // Clean up large extracted trees after recording results (tarballs stay cached).
  rmSync(caseWork, { recursive: true, force: true });

  const baseFailsAll = baseRuns.every((x) => !x.timedOut && x.exitCode !== 0);
  const resultPassesAll = resultRuns.every((x) => !x.timedOut && x.exitCode === 0);
  const flaky =
    new Set(baseRuns.map((x) => x.exitCode === 0)).size > 1 ||
    new Set(resultRuns.map((x) => x.exitCode === 0)).size > 1;

  return {
    caseId: rec.caseId,
    familyId: rec.familyId,
    repository: rec.repository,
    temporalStratum: rec.temporalStratum,
    image,
    networkMode: 'none',
    transplantedTests: transplanted,
    cmd,
    status: flaky ? 'flaky' : baseFailsAll && resultPassesAll ? 'passed' : 'failed',
    baseFailsAll,
    resultPassesAll,
    baseRuns,
    resultRuns,
  };
}

function replayKeycloakCase(rec, kcClone, workDir, repeats) {
  const tarCache = join(workDir, 'tarballs');
  const baseTgz = downloadTarball(rec.repository, rec.pr.baseCommit, tarCache);
  const resTgz = downloadTarball(rec.repository, rec.pr.resultCommit, tarCache);

  const testFiles = rec.pr.unitTestFiles.filter((rel) => rel.endsWith('.java') && detectMavenModule(rel));
  const modules = [...new Set(testFiles.map(detectMavenModule))];
  const testClasses = [...new Set(testFiles.map((f) => basename(f, '.java')))];

  if (!modules.length) {
    return {
      caseId: rec.caseId,
      familyId: rec.familyId,
      repository: rec.repository,
      status: 'skipped',
      reason: 'no Maven Java unit test module detected',
    };
  }

  const image = 'maven:3.9.9-eclipse-temurin-21';
  const modList = modules.join(',');
  const testList = testClasses.join(',');
  const baseName = basename(baseTgz);
  const resName = basename(resTgz);
  const volMounts = [['smd-keycloak-m2-cache', '/m2']];
  const extraMounts = [[tarCache, '/tars']];

  const mvnFlags =
    '-B -Dmaven.repo.local=/m2 -DskipITs -Dcheckstyle.skip=true -Denforcer.skip=true -Dspotbugs.skip=true -Djacoco.skip=true';

  // Extract tarballs directly inside container-local Linux ext4 (/tmp/src) -> ~2s instead of slow NTFS bind-mount I/O.
  const extractResult = `rm -rf /tmp/src && mkdir -p /tmp/src && tar -xzf /tars/${resName} --strip-components=1 -C /tmp/src && cd /tmp/src`;
  const transplantCmd = testFiles
    .map((f) => `mkdir -p "/tmp/src/$(dirname '${f}')" && cp "/tmp/res/${f}" "/tmp/src/${f}"`)
    .join(' && ');
  const extractBaseWithTests =
    `rm -rf /tmp/src /tmp/res && mkdir -p /tmp/src /tmp/res && ` +
    `tar -xzf /tars/${baseName} --strip-components=1 -C /tmp/src && ` +
    `tar -xzf /tars/${resName} --strip-components=1 -C /tmp/res && ` +
    `${transplantCmd} && rm -rf /tmp/res && cd /tmp/src`;

  // Warm-up: install upstream 999.0.0-SNAPSHOT jars into /m2 and run target test once (online) to cache all surefire/test plugins.
  const warmCmd =
    `${extractResult} && ` +
    `mvn ${mvnFlags} -T 1C -pl '${modList}' -am install -DskipTests && ` +
    `mvn ${mvnFlags} -pl '${modList}' -DfailIfNoTests=true -Dtest='${testList}' test-compile surefire:test -Dmaven.test.failure.ignore=true`;

  // Offline verification (--network=none): build & install upstream modules offline, then run target module unit tests.
  const offlineBaseCmd =
    `${extractBaseWithTests} && ` +
    `mvn -o ${mvnFlags} -T 1C -pl '${modList}' -am install -DskipTests && ` +
    `mvn -o ${mvnFlags} -pl '${modList}' -DfailIfNoTests=true -Dtest='${testList}' test-compile surefire:test`;
  const offlineResultCmd =
    `${extractResult} && ` +
    `mvn -o ${mvnFlags} -T 1C -pl '${modList}' -am install -DskipTests && ` +
    `mvn -o ${mvnFlags} -pl '${modList}' -DfailIfNoTests=true -Dtest='${testList}' test-compile surefire:test`;

  console.error(`[replay] ${rec.caseId} warming .m2 volume inside Linux ext4 (modules=${modList})...`);
  const warm = runDocker({
    image,
    mountDir: tarCache,
    extraMounts,
    volumeMounts: volMounts,
    network: 'bridge',
    cmd: warmCmd,
    timeoutMs: 600_000,
  });

  if (warm.exitCode !== 0) {
    return {
      caseId: rec.caseId,
      familyId: rec.familyId,
      repository: rec.repository,
      image,
      status: 'failed',
      reason: 'maven dependency warm-up failed',
      warm,
    };
  }

  const baseRuns = [];
  const resultRuns = [];
  for (let r = 1; r <= repeats; r++) {
    console.error(`[replay] ${rec.caseId} offline repeat ${r}/${repeats} (tests=${testList})...`);
    baseRuns.push({
      repeat: r,
      ...runDocker({ image, mountDir: tarCache, extraMounts, volumeMounts: volMounts, network: 'none', cmd: offlineBaseCmd, timeoutMs: 360_000 }),
    });
    resultRuns.push({
      repeat: r,
      ...runDocker({ image, mountDir: tarCache, extraMounts, volumeMounts: volMounts, network: 'none', cmd: offlineResultCmd, timeoutMs: 360_000 }),
    });
  }

  const baseFailsAll = baseRuns.every((x) => !x.timedOut && x.exitCode !== 0);
  const resultPassesAll = resultRuns.every((x) => !x.timedOut && x.exitCode === 0);
  const flaky =
    new Set(baseRuns.map((x) => x.exitCode === 0)).size > 1 ||
    new Set(resultRuns.map((x) => x.exitCode === 0)).size > 1;

  return {
    caseId: rec.caseId,
    familyId: rec.familyId,
    repository: rec.repository,
    temporalStratum: rec.temporalStratum,
    image,
    networkMode: 'none',
    transplantedTests: testFiles,
    cmd: offlineResultCmd,
    status: flaky ? 'flaky' : baseFailsAll && resultPassesAll ? 'passed' : 'failed',
    baseFailsAll,
    resultPassesAll,
    warmDurationMs: warm.durationMs,
    baseRuns,
    resultRuns,
  };
}

const args = parseArgs(process.argv.slice(2));
const repoKey = args.repo;
const count = Number(args.count || 6);
const repeats = Number(args.repeats || 2);
const workDir = args.work;
const outPath = args.out;
const onlyCases = args.cases ? new Set(args.cases.split(',').map((s) => s.trim())) : null;

if (!repoKey || !workDir || !outPath) {
  console.error('Usage: node batch-replay.mjs --repo kubernetes|keycloak --count 6 --work <scratchDir> --out <out.json> [--kc-clone <path>] [--repeats 2] [--cases id1,id2]');
  process.exit(1);
}

const framePath = args.frame || 'data/spec-violation-corpus/screen/family-frame.json';
const frame = JSON.parse(readFileSync(framePath, 'utf8'));
let pool = frame[repoKey];
if (!pool) throw new Error(`No pool "${repoKey}" in ${framePath}`);
if (onlyCases) pool = pool.filter((r) => onlyCases.has(r.caseId));
else pool = pool.slice(0, count);

const results = [];
for (const rec of pool) {
  try {
    const res =
      repoKey === 'kubernetes'
        ? replayKubernetesCase(rec, workDir, repeats)
        : replayKeycloakCase(rec, args['kc-clone'] || null, workDir, repeats);
    results.push(res);
    console.error(`[replay] DONE ${rec.caseId}: status=${res.status} baseFails=${res.baseFailsAll} resultPasses=${res.resultPassesAll}`);
  } catch (err) {
    results.push({ caseId: rec.caseId, familyId: rec.familyId, status: 'error', error: String(err.message || err) });
    console.error(`[replay] ERROR ${rec.caseId}:`, err.message || err);
  }
}

mkdirSync(dirname(outPath), { recursive: true });
const summary = {
  verifiedAt: new Date().toISOString(),
  repo: repoKey,
  attempted: results.length,
  passed: results.filter((r) => r.status === 'passed').length,
  failed: results.filter((r) => r.status === 'failed').length,
  flaky: results.filter((r) => r.status === 'flaky').length,
  errors: results.filter((r) => r.status === 'error' || r.status === 'skipped').length,
};
writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 2));
