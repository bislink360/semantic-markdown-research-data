// Stage 3-4 Materializer: builds isolated runner-visible (`public/`) and evaluator-only (`evaluator/`)
// packets for every Stage 2 replay-verified case, including:
//   - Exact pinned pre-change specification (`spec.md` or AsciiDoc-expanded `spec.adoc`) + SHA-256
//   - Section heading tree with line ranges and top-level heading labels (for cross-section verification)
//   - Automated SPDX / copyright header scan on the pinned spec and PR changed files (starting point for human rights sign-off)
//   - Evaluator-only PR patch, unit-test diff, Stage 2 replay proof, and blank Mapper 1 / Mapper 2 worksheets
//
// Makes ZERO model calls and writes ZERO human verdicts/labels.
// Usage:
//   node build-pilot-packets.mjs --replay data/spec-violation-corpus/screen/stage2-pilot-replay.json --enh <enhClone> --kc <kcClone>
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  git,
  ghJson,
  resolveAsciidocIncludes,
  parseDocumentSections,
} from './lib.mjs';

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

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function scanLicenseHeader(text) {
  const head = text.split(/\r?\n/).slice(0, 40).join('\n');
  const spdx = (head.match(/SPDX-License-Identifier:\s*([^\s*]+)/i) || [])[1] || null;
  const apacheMention = /Apache License,?\s*Version\s*2\.0|Licensed under the Apache License/i.test(head);
  const copyrightLines = head
    .split(/\r?\n/)
    .filter((l) => /copyright/i.test(l))
    .map((l) => l.trim())
    .slice(0, 3);
  return {
    spdxDetected: spdx || (apacheMention ? 'Apache-2.0 (text header)' : null),
    copyrightLines,
    needsManualHeaderCheck: !spdx && !apacheMention,
  };
}

function numberLines(text) {
  return text
    .split(/\r?\n/)
    .map((l, idx) => `${String(idx + 1).padStart(5, ' ')} | ${l}`)
    .join('\n');
}

function blankWorksheet(rec, mapperSlot) {
  return {
    _instructions: [
      'HUMAN MAPPER WORKSHEET — Do not share Mapper 1 and Mapper 2 files before independent completion.',
      'Read public/spec.numbered.txt and evaluator/pr-files.json.',
      'List each atomic behavioral obligation stated in the PINNED PRE-CHANGE document that the PR implements or must preserve.',
      'For cross-section obligations, sufficientSpans MUST come from >=2 DISTINCT top-level headings separated by >15 lines (never preamble/intro).',
      'requestedChange must contain ONLY genuinely new post-doc requirements, NEVER leaking the tested pre-existing constraint.',
    ],
    caseId: rec.caseId,
    familyId: rec.familyId,
    mapperSlot,
    mapperName: null,
    completedAt: null,
    disposition: 'pending', // 'admit-candidate' | 'exclude' | 'pending'
    exclusionReason: null,
    taskPromptDraft: {
      summary: null,
      requestedChange: null,
    },
    obligations: [
      {
        id: 'O1',
        kind: 'changed-behavior', // 'changed-behavior' | 'preserved-invariant'
        scope: 'cross', // 'single' | 'cross'
        statement: null,
        sufficientSpans: [
          {
            headingPath: null,
            topLevelHeading: null,
            startLine: null,
            endLine: null,
          },
        ],
        failureIfRemoteRuleSkipped: null,
        testSelector: rec.pr.unitTestFiles[0] || null,
        confidence: null, // 'high' | 'medium' | 'low'
      },
    ],
  };
}

const args = parseArgs(process.argv.slice(2));
const replayPath = args.replay || 'data/spec-violation-corpus/screen/stage2-pilot-replay.json';
const framePath = args.frame || 'data/spec-violation-corpus/screen/family-frame.json';
const enhClone = args.enh;
const kcClone = args.kc;
const casesRoot = args.out || 'data/spec-violation-corpus/cases';
const indexFile = args.index || 'pilot-index.json';
const skipExisting = args['skip-existing'] === 'true';

if (!enhClone) {
  console.error('Usage: node build-pilot-packets.mjs --enh <enhancements-clone> [--kc <keycloak-clone>] [--replay ...] [--frame ...] [--out ...] [--index ...] [--skip-existing]');
  process.exit(1);
}

const replay = JSON.parse(readFileSync(replayPath, 'utf8'));
const frame = JSON.parse(readFileSync(framePath, 'utf8'));
const byId = new Map([...(frame.kubernetes || []), ...(frame.keycloak || [])].map((r) => [r.caseId, r]));

const passedReplays = replay.results.filter((r) => r.status === 'passed');
const indexRows = [];

for (const rep of passedReplays) {
  const rec = byId.get(rep.caseId);
  if (!rec) {
    console.error(`[skip] ${rep.caseId} not found in family-frame.json`);
    continue;
  }

  const caseDir = join(casesRoot, rec.caseId);
  if (skipExisting && existsSync(join(caseDir, 'case.json'))) {
    console.error(`[skip-existing] ${rec.caseId} already materialized`);
    continue;
  }
  const pubDir = join(caseDir, 'public');
  const evalDir = join(caseDir, 'evaluator');
  mkdirSync(pubDir, { recursive: true });
  mkdirSync(evalDir, { recursive: true });

  // 1. Materialize exact pinned pre-change specification
  let specText = '';
  let includedPaths = [];
  if (rec.repository === 'kubernetes/kubernetes') {
    specText = git(enhClone, 'show', `${rec.document.pinnedCommit}:${rec.document.path}`);
  } else {
    const expanded = resolveAsciidocIncludes(kcClone, rec.document.pinnedCommit, rec.document.path);
    specText = expanded.text;
    includedPaths = expanded.includedPaths;
  }

  const actualSha = sha256(specText);
  if (actualSha !== rec.document.sha256) {
    throw new Error(`SHA-256 mismatch on ${rec.caseId}: expected ${rec.document.sha256}, got ${actualSha}`);
  }

  const specExt = rec.document.kind === 'adoc' ? 'adoc' : 'md';
  const parsed = parseDocumentSections(specText, rec.document.kind);

  writeFileSync(join(pubDir, `spec.${specExt}`), specText, 'utf8');
  writeFileSync(join(pubDir, 'spec.numbered.txt'), numberLines(specText), 'utf8');
  writeFileSync(
    join(pubDir, 'sections.json'),
    JSON.stringify(
      {
        caseId: rec.caseId,
        sourceLines: parsed.sourceLines,
        words: parsed.words,
        substantiveSections: parsed.substantiveSections,
        topLevelSections: parsed.topLevelSections,
        sections: parsed.sections,
      },
      null,
      2,
    ),
    'utf8',
  );

  // 2. Fetch PR file list + patches for evaluator-only human mapping & SPDX header audit
  console.error(`[packet] fetching PR files for ${rec.repository}#${rec.pr.number}...`);
  const prFiles = ghJson(['api', '--paginate', `repos/${rec.repository}/pulls/${rec.pr.number}/files?per_page=100`]);

  const specLicense = scanLicenseHeader(specText);
  const fileRights = prFiles.map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patchHeaderCheck: scanLicenseHeader(f.patch || ''),
  }));

  const rightsAudit = {
    caseId: rec.caseId,
    repository: rec.repository,
    repoDefaultSpdx: 'Apache-2.0',
    licensePath: rec.repository === 'kubernetes/kubernetes' ? 'LICENSE' : 'LICENSE.txt',
    noticePath: null,
    documentRights: {
      repository: rec.document.repository,
      path: rec.document.path,
      pinnedCommit: rec.document.pinnedCommit,
      url: rec.document.url,
      sha256: actualSha,
      includedPaths,
      ...specLicense,
    },
    touchedFilesCount: prFiles.length,
    touchedFiles: fileRights,
    distributionRoute: 'pinned-reconstruction-only',
    humanDecisionBy: null,
    humanDecisionAt: null,
    status: 'pending',
  };

  writeFileSync(join(pubDir, 'rights-audit.json'), JSON.stringify(rightsAudit, null, 2), 'utf8');

  // 3. Public provenance (NO PR patch, NO post-change tests, NO answer keys)
  const publicProvenance = {
    caseId: rec.caseId,
    familyId: rec.familyId,
    repository: rec.repository,
    temporalStratum: rec.temporalStratum,
    baseCommit: rec.pr.baseCommit,
    document: {
      ...rec.document,
      includedPaths,
      localFile: `public/spec.${specExt}`,
    },
    review: rec.review,
  };
  writeFileSync(join(pubDir, 'provenance.json'), JSON.stringify(publicProvenance, null, 2), 'utf8');

  // 4. Evaluator-only assets (hidden from model workspaces and blind .smd converters)
  writeFileSync(
    join(evalDir, 'pr-files.json'),
    JSON.stringify(
      {
        caseId: rec.caseId,
        pr: rec.pr,
        files: prFiles.map((f) => ({
          filename: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          patch: f.patch || '',
        })),
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(join(evalDir, 'stage2-replay.json'), JSON.stringify(rep, null, 2), 'utf8');
  writeFileSync(join(evalDir, 'mapping-mapper1.json'), JSON.stringify(blankWorksheet(rec, 'mapper1'), null, 2), 'utf8');
  writeFileSync(join(evalDir, 'mapping-mapper2.json'), JSON.stringify(blankWorksheet(rec, 'mapper2'), null, 2), 'utf8');

  // 5. Case manifest skeleton conforming to schema/case.schema.json (all human fields strictly pending)
  const manifest = {
    caseId: rec.caseId,
    familyId: rec.familyId,
    repository: rec.repository,
    temporalStratum: rec.temporalStratum,
    pr: {
      number: rec.pr.number,
      url: rec.pr.url,
      title: rec.pr.title,
      author: rec.pr.author,
      createdAt: rec.pr.createdAt,
      mergedAt: rec.pr.mergedAt,
      baseCommit: rec.pr.baseCommit,
      resultCommit: rec.pr.resultCommit,
      ...(rec.pr.headCommit ? { headCommit: rec.pr.headCommit } : {}),
      kind: rec.pr.kind,
      changedFiles: rec.pr.changedFiles,
      coreLines: rec.pr.coreLines,
    },
    document: {
      repository: rec.document.repository,
      path: rec.document.path,
      kind: rec.document.kind,
      pinnedCommit: rec.document.pinnedCommit,
      pinnedBefore: rec.document.pinnedBefore,
      ...(typeof rec.document.modifiedBetweenCreateAndMerge === 'boolean'
        ? { modifiedBetweenCreateAndMerge: rec.document.modifiedBetweenCreateAndMerge }
        : {}),
      url: rec.document.url,
      sha256: actualSha,
      words: parsed.words,
      substantiveSections: parsed.substantiveSections,
      includesResolved: true,
      includedPaths,
    },
    review: {
      verifiedFinalRevision: rec.review.verifiedFinalRevision,
      method: rec.review.method,
      independentReviewers: rec.review.independentReviewers,
      ...(rec.review.latestApprovalAt ? { latestApprovalAt: rec.review.latestApprovalAt } : {}),
    },
    rights: {
      spdx: 'Apache-2.0',
      licensePath: rightsAudit.licensePath,
      noticePath: null,
      distributionRoute: 'pinned-reconstruction-only',
      humanDecisionBy: null,
      status: 'pending',
    },
    replay: {
      status: 'passed',
      buildCommand: rep.image,
      testCommand: rep.cmd,
      cleanRunsVerified: rep.resultRuns.length,
      baseFailsChanged: rep.baseFailsAll,
      basePassesPreserved: false,
      resultPassesAll: rep.resultPassesAll,
    },
    conversion: {
      status: 'pending',
    },
    obligations: [],
    admission: {
      split: 'pilot',
      status: 'replay-verified',
      humanMapper1: null,
      humanMapper2: null,
      exclusionReason: null,
    },
  };
  writeFileSync(join(caseDir, 'case.json'), JSON.stringify(manifest, null, 2), 'utf8');

  indexRows.push({
    caseId: rec.caseId,
    familyId: rec.familyId,
    repository: rec.repository,
    temporalStratum: rec.temporalStratum,
    specWords: parsed.words,
    topLevelSections: parsed.topLevelSections,
    substantiveSections: parsed.substantiveSections,
    changedFiles: rec.pr.changedFiles,
    coreLines: rec.pr.coreLines,
    unitTestFiles: rec.pr.unitTestFiles,
    title: rec.pr.title,
    specSha256: actualSha.slice(0, 12),
    mappingStatus: 'pending-human-mapping',
    rightsStatus: 'pending',
  });
}

writeFileSync(
  join(casesRoot, indexFile),
  JSON.stringify({ generatedAt: new Date().toISOString(), count: indexRows.length, cases: indexRows }, null, 2),
  'utf8',
);
console.log(JSON.stringify({ materialized: indexRows.length, out: join(casesRoot, indexFile) }, null, 2));
