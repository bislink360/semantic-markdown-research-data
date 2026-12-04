// Blinded Mapper 2 Handoff Packet Exporter (Inter-Rater Reliability Gate A).
// Copies ONLY `case.json` (with humanMapper1/exclusionReason redacted), `public/`,
// `evaluator/pr-files.json`, and a fresh blank `evaluator/mapping-mapper2.json`
// for each requested case — NEVER copying `mapping-mapper1.json` so Mapper 2
// remains strictly blinded for independent Cohen's kappa and span-Jaccard scoring.
//
// Usage:
//   node export-mapper2-packet.mjs --cases k8s-132927,k8s-142830,... --out <destDir>
//   node export-mapper2-packet.mjs --from-dir data/spec-violation-corpus/cases --only-reviewed-subset 16 --out <destDir>

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

export function exportMapper2Packet({ casesRoot, caseIds, outDir }) {
  if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const exported = [];
  for (const id of caseIds) {
    const src = join(casesRoot, id);
    if (!existsSync(join(src, 'case.json'))) throw new Error(`Case not found: ${src}`);
    const dst = join(outDir, id);
    mkdirSync(join(dst, 'evaluator'), { recursive: true });

    // 1. Copy public/ (spec, numbered spec, sections, provenance)
    cpSync(join(src, 'public'), join(dst, 'public'), { recursive: true });

    // 2. Copy redacted case.json (strip Mapper 1 outcome so Mapper 2 is blinded)
    const manifest = JSON.parse(readFileSync(join(src, 'case.json'), 'utf8'));
    manifest.admission = {
      split: manifest.admission?.split || 'pilot',
      status: 'blinded-for-mapper2',
      humanMapper1: null,
      humanMapper2: null,
      exclusionReason: null,
    };
    manifest.obligations = [];
    writeFileSync(join(dst, 'case.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    // 3. Copy evaluator/pr-files.json ONLY (never mapping-mapper1.json)
    cpSync(join(src, 'evaluator', 'pr-files.json'), join(dst, 'evaluator', 'pr-files.json'));

    // 4. Write blank mapping-mapper2.json worksheet
    const blankM2 = {
      _instructions: [
        'BLINDED MAPPER 2 WORKSHEET — Complete independently without viewing Mapper 1 decisions.',
        'Read public/spec.numbered.txt and evaluator/pr-files.json.',
        'Decide disposition ("admit-candidate" or "exclude").',
        'If "exclude", provide a concise exclusionReason.',
        'If "admit-candidate", list each atomic behavioral obligation stated in the PINNED PRE-CHANGE spec with exact sufficientSpans (startLine, endLine, headingPath, topLevelHeading), scope ("single" or "cross"), and failureIfRemoteRuleSkipped (for cross).',
      ],
      caseId: manifest.caseId,
      familyId: manifest.familyId,
      mapperSlot: 'mapper2',
      mapperName: null,
      completedAt: null,
      disposition: 'pending',
      exclusionReason: null,
      taskPromptDraft: {
        summary: '',
        requestedChange: '',
      },
      obligations: [],
    };
    writeFileSync(join(dst, 'evaluator', 'mapping-mapper2.json'), JSON.stringify(blankM2, null, 2) + '\n', 'utf8');

    exported.push({ caseId: manifest.caseId, familyId: manifest.familyId, title: manifest.pr.title });
  }

  writeFileSync(
    join(outDir, 'README.md'),
    [
      '# Blinded Mapper 2 Calibration Packet',
      '',
      `Exported ${exported.length} cases for independent Gate A (Obligation Mapping) review.`,
      'Mapper 1 decisions have been strictly redacted to preserve inter-rater blinding (Cohen\'s kappa & span-Jaccard).',
      '',
      '## Instructions',
      'For each `<caseId>/` folder:',
      '1. Read `public/spec.numbered.txt` (pinned pre-change specification) and `evaluator/pr-files.json` (PR diff & tests).',
      '2. Fill in `evaluator/mapping-mapper2.json` (`mapperName`, `completedAt`, `disposition`, `exclusionReason` or `obligations`).',
      '3. Return only the completed `evaluator/mapping-mapper2.json` files.',
      '',
      '## Included Cases',
      ...exported.map((e) => `- \`${e.caseId}\` (\`${e.familyId}\`): ${e.title}`),
      '',
    ].join('\n'),
    'utf8',
  );

  return { count: exported.length, exported };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const a = parseArgs(process.argv.slice(2));
  const casesRoot = a['from-dir'] || 'data/spec-violation-corpus/cases';
  if (!a.out || (!a.cases && !a['only-reviewed-subset'])) {
    console.error('Usage: node export-mapper2-packet.mjs --cases id1,id2 --out <destDir> [--from-dir <casesRoot>]');
    process.exit(1);
  }
  let caseIds;
  if (a.cases) {
    caseIds = a.cases.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    const limit = Number(a['only-reviewed-subset']);
    const reviewed = readdirSync(casesRoot)
      .filter((d) => existsSync(join(casesRoot, d, 'evaluator', 'mapping-mapper1.json')))
      .filter((d) => JSON.parse(readFileSync(join(casesRoot, d, 'evaluator', 'mapping-mapper1.json'), 'utf8')).disposition !== 'pending')
      .sort();
    // Stratified: take all admit-candidates first, then evenly spaced excludes up to limit
    const admits = reviewed.filter((d) => JSON.parse(readFileSync(join(casesRoot, d, 'evaluator', 'mapping-mapper1.json'), 'utf8')).disposition === 'admit-candidate');
    const excludes = reviewed.filter((d) => !admits.includes(d));
    caseIds = [...admits, ...excludes].slice(0, limit);
  }
  const res = exportMapper2Packet({ casesRoot, caseIds, outDir: a.out });
  console.log(JSON.stringify(res, null, 2));
}
