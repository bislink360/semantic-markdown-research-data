// Resumable Multi-Episode Pilot & Confirmatory Runner for spec-violation-causal.
// Runs specified cases x arms x repeats sequentially (or resumes cleanly by skipping episodes
// that already have episode-result.json), printing live PASS/FAIL + token usage per episode.
//
// Usage:
//   node run-pilot-batch.mjs --cases k8s-132927,... --arms NO-DOC --repeats 2 \
//     --provider anthropic --model claude-sonnet-4-6 --work <cacheDir> --out <runsDir> --live-approved
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runEpisode } from './run-episode.mjs';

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

const a = parseArgs(process.argv.slice(2));
const caseIds = (a.cases || '').split(',').map((s) => s.trim()).filter(Boolean);
const arms = (a.arms || 'NO-DOC').split(',').map((s) => s.trim()).filter(Boolean);
const repeats = Number(a.repeats || 2);
const provider = a.provider || 'mock';
const model = a.model || 'mock-v1';
const liveApproved = a['live-approved'] === 'true';
const casesRoot = a['cases-root'] || 'data/spec-violation-corpus/cases';
const workCacheDir = a.work || null;
const outRoot = a.out || 'experiment/runs/spec-violation-causal/pilot';

if (!caseIds.length) {
  console.error('Usage: node run-pilot-batch.mjs --cases id1,id2 --arms NO-DOC --repeats 2 --provider anthropic --model claude-sonnet-4-6 --work <cacheDir> --out <outRoot> --live-approved');
  process.exit(1);
}
if (provider !== 'mock' && !liveApproved) {
  console.error('Refusing live API calls without --live-approved');
  process.exit(1);
}

mkdirSync(outRoot, { recursive: true });
const summaryRows = [];

for (const caseId of caseIds) {
  const caseDir = join(casesRoot, caseId);
  for (const arm of arms) {
    for (let rep = 1; rep <= repeats; rep++) {
      const epId = `${caseId}__${arm}__${model.replace(/[^a-zA-Z0-9._-]/g, '_')}__r${rep}`;
      const epOut = join(outRoot, epId);
      const resPath = join(epOut, 'episode-result.json');
      if (existsSync(resPath)) {
        const prev = JSON.parse(readFileSync(resPath, 'utf8'));
        console.error(`[SKIP] ${epId} already complete: strictPass=${prev.strictPass} s2=${prev.evalS2?.passed} s3=${prev.evalS3?.passed}`);
        summaryRows.push({
          epId,
          caseId,
          familyId: prev.familyId,
          arm,
          repeat: rep,
          passS2: Boolean(prev.evalS2?.passed),
          passS3: Boolean(prev.evalS3?.passed),
          strictPass: Boolean(prev.strictPass),
          totals: prev.totals,
          mechanisms: (prev.obligations || []).map((o) => o.mechanism),
        });
        continue;
      }

      console.error(`[START] ${epId} (${provider}/${model})...`);
      const t0 = Date.now();
      try {
        const res = await runEpisode({
          caseDir,
          arm,
          provider,
          model,
          liveApproved,
          workCacheDir,
          outDir: epOut,
          episodeId: epId,
        });
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const mechs = (res.obligations || []).map((o) => o.mechanism).join(',');
        console.error(
          `[DONE] ${epId} (${sec}s): s2=${res.evalS2?.passed} s3=${res.evalS3?.passed} mechs=[${mechs}] turns=${res.totals.turns} in=${res.totals.inputTokens} cacheR=${res.totals.cacheReadTokens} cacheW=${res.totals.cacheWriteTokens} out=${res.totals.outputTokens}`,
        );
        summaryRows.push({
          epId,
          caseId,
          familyId: res.familyId,
          arm,
          repeat: rep,
          passS2: Boolean(res.evalS2?.passed),
          passS3: Boolean(res.evalS3?.passed),
          strictPass: Boolean(res.strictPass),
          totals: res.totals,
          mechanisms: (res.obligations || []).map((o) => o.mechanism),
        });
      } catch (err) {
        console.error(`[ERROR] ${epId}: ${err.message || err}`);
        summaryRows.push({ epId, caseId, arm, repeat: rep, error: String(err.message || err) });
      }
      writeFileSync(join(outRoot, 'batch-summary.json'), JSON.stringify({ updatedAt: new Date().toISOString(), rows: summaryRows }, null, 2) + '\n');
    }
  }
}

console.log(JSON.stringify({ completed: summaryRows.length, rows: summaryRows }, null, 2));
