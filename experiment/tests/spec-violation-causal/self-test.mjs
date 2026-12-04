// Offline verification suite for mining gates, provenance logging, M1-M4 causal attribution,
// and paired family-clustered statistical routines. Makes zero paid API calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseDocumentSections,
  checkStructuralSeparation,
  verifyFinalRevisionHumanReview,
} from '../../../data/spec-violation-corpus/mine/lib.mjs';
import { ProvenanceDocumentReader, loadProvenanceLog } from './provenance.mjs';
import {
  MECHANISMS,
  classifyObligationOutcome,
  exactMcNemarP,
  pairedFamilyBootstrap,
} from './classify-violation.mjs';
import { cohensKappa, spanJaccard, validateWorksheet } from './validate-case.mjs';
import { buildToolSchemas, executeRepoTool, runEpisode } from './run-episode.mjs';
import { analyzeEpisodes, buildBlindedGateDAudit, holmBonferroni, renderLatexTables } from './analyze-episodes.mjs';
import { exportMapper2Packet } from './export-mapper2-packet.mjs';

const SAMPLE_SPEC = [
  '# Service Specification',
  '',
  'Overview text in preamble.',
  '',
  '## Global Invariants',
  'All handlers must enforce the root severity ceiling.',
  'Never bypass authentication checks on retry.',
  'Always preserve deterministic header order on empty responses.',
  'Additional details to make this section substantive with enough words for screening.',
  '',
  '## Request Routing',
  '### Prefix Matching',
  'Longest matching prefix takes precedence over shorter wildcards.',
  'Values containing colons remain intact inside the matched parameter.',
  'Extra context lines here.',
  '',
  '### Timeout Handling',
  'Requests exceeding the configured timeout abort cleanly with status 504.',
  'Retry backoff doubles up to 30 seconds.',
  'Extra context lines here.',
  '',
  '## Output Formatting',
  'Machine-readable JSON output must never truncate field values.',
  'Table output truncates display-name at 12 ASCII characters.',
  'Empty result sets still print table headers.',
  'Additional lines ensuring realistic separation between headings.',
].join('\n');

test('structural separation rejects preamble, single-multi, and same-top-level cross spans', () => {
  const parsed = parseDocumentSections(SAMPLE_SPEC, 'md');
  // Valid cross-section across two distinct top-level headings separated by >15 lines
  const okCross = checkStructuralSeparation(parsed, 'cross', [
    { startLine: 6, endLine: 7 },
    { startLine: 23, endLine: 24 },
  ]);
  assert.equal(okCross.ok, true);

  // Invalid cross-section: two subsections under the SAME top-level heading (Request Routing)
  const badSameParent = checkStructuralSeparation(parsed, 'cross', [
    { startLine: 13, endLine: 14 },
    { startLine: 18, endLine: 19 },
  ]);
  assert.equal(badSameParent.ok, false);
  assert.ok(badSameParent.issues.some((x) => x.includes('share one top-level heading')));

  // Invalid: preamble citation
  const badPreamble = checkStructuralSeparation(parsed, 'single', [{ startLine: 3, endLine: 3 }]);
  assert.equal(badPreamble.ok, false);
  assert.ok(badPreamble.issues.some((x) => x.includes('preamble')));

  // Invalid: single scope citing 2 sections
  const badSingle = checkStructuralSeparation(parsed, 'single', [
    { startLine: 6, endLine: 7 },
    { startLine: 23, endLine: 24 },
  ]);
  assert.equal(badSingle.ok, false);

  // Valid cross-section under ## Design Details: two distinct non-nested ### branches >=50 lines apart
  const ddDoc = [
    '# KEP-9999',
    '## Design Details',
    '### API Spec',
    '#### Disruption Mode',
    'Rule A.',
    ...Array.from({ length: 55 }, (_, i) => `Filler line ${i}.`),
    '### API Validation',
    '#### Hierarchy',
    'Rule B.',
  ].join('\n');
  const parsedDd = parseDocumentSections(ddDoc, 'md');
  const okDdCross = checkStructuralSeparation(parsedDd, 'cross', [
    { startLine: 5, endLine: 5 },
    { startLine: 63, endLine: 63 },
  ]);
  assert.equal(okDdCross.ok, true);

  // Rejected under ## Design Details when <50 lines apart
  const ddClose = [
    '# KEP-9999',
    '## Design Details',
    '### API Spec',
    'Rule A.',
    ...Array.from({ length: 20 }, (_, i) => `Filler ${i}.`),
    '### API Validation',
    'Rule B.',
  ].join('\n');
  const parsedDdClose = parseDocumentSections(ddClose, 'md');
  const badDdClose = checkStructuralSeparation(parsedDdClose, 'cross', [
    { startLine: 4, endLine: 4 },
    { startLine: 26, endLine: 26 },
  ]);
  assert.equal(badDdClose.ok, false);
  assert.ok(badDdClose.issues.some((x) => x.includes('>=50 lines apart')));
});

test('final-revision human review verifier catches stale Prow approvals and bot-only labels', () => {
  // Stale /lgtm before final commit -> rejected
  const stale = verifyFinalRevisionHumanReview({
    author: 'alice',
    finalCommitOid: 'abc',
    finalCommitDate: '2026-05-10T12:00:00Z',
    comments: [
      { author: { login: 'bob' }, createdAt: '2026-05-09T10:00:00Z', body: '/lgtm\n/approve' },
    ],
    requireProw: true,
  });
  assert.equal(stale.verifiedFinalRevision, false);

  // Independent human /lgtm + /approve AFTER final commit -> verified
  const valid = verifyFinalRevisionHumanReview({
    author: 'alice',
    finalCommitOid: 'abc',
    finalCommitDate: '2026-05-10T12:00:00Z',
    comments: [
      { author: { login: 'bob' }, createdAt: '2026-05-10T13:00:00Z', body: '/lgtm' },
      { author: { login: 'carol' }, createdAt: '2026-05-10T13:05:00Z', body: '/approve' },
    ],
    requireProw: true,
  });
  assert.equal(valid.verifiedFinalRevision, true);
  assert.equal(valid.method, 'prow-commands');
  assert.deepEqual(valid.independentReviewers.sort(), ['bob', 'carol']);
});

test('ProvenanceDocumentReader + classifyObligationOutcome accurately separates M1, M2, M3a, M3b, M4', () => {
  const obligation = {
    id: 'O1',
    scope: 'cross',
    sufficientSpans: [
      { startLine: 6, endLine: 7 },
      { startLine: 23, endLine: 24 },
    ],
  };

  // M1: PLAIN-PARTIAL opens only Output Formatting, never sees Global Invariants (L6-7)
  const rPartial = new ProvenanceDocumentReader({
    episodeId: 'ep-1',
    arm: 'PLAIN-PARTIAL',
    rawText: SAMPLE_SPEC,
    kind: 'md',
  });
  rPartial.readOutline(1, 1);
  rPartial.readSection(1, 2, 'Output Formatting');
  rPartial.readSection(2, 1, 'Output Formatting');
  const m1 = classifyObligationOutcome({
    obligation,
    provenanceEvents: rPartial.events,
    passS2: false,
    passS3: false,
  });
  assert.equal(m1.mechanism, MECHANISMS.M1_UNSEEN);

  // M2: FULL-DOC sees everything in S2, yet agent never cites or applies it -> Read-and-Dropped
  const rFull = new ProvenanceDocumentReader({
    episodeId: 'ep-2',
    arm: 'FULL-DOC',
    rawText: SAMPLE_SPEC,
    kind: 'md',
  });
  rFull.readFull(1, 1);
  rFull.readFull(2, 1);
  const m2 = classifyObligationOutcome({
    obligation,
    provenanceEvents: rFull.events,
    citedInHandoff1: true,
    citedInActingSession: false,
    passS2: false,
    passS3: false,
  });
  assert.equal(m2.mechanism, MECHANISMS.M2_READ_AND_DROPPED);

  // M4: FULL-DOC sees and cites in acting session, still fails test -> Implementation Defect
  const m4 = classifyObligationOutcome({
    obligation,
    provenanceEvents: rFull.events,
    citedInHandoff1: true,
    citedInActingSession: true,
    passS2: false,
    passS3: false,
  });
  assert.equal(m4.mechanism, MECHANISMS.M4_IMPLEMENTATION_DEFECT);

  // M3a: Seen in S1 only, omitted from Handoff 1, never re-read in S2/S3
  const rHandoff = new ProvenanceDocumentReader({
    episodeId: 'ep-3',
    arm: 'PLAIN-PARTIAL',
    rawText: SAMPLE_SPEC,
    kind: 'md',
  });
  rHandoff.readSection(1, 1, 'Global Invariants');
  rHandoff.readSection(1, 2, 'Output Formatting');
  rHandoff.readSection(2, 1, 'Output Formatting');
  const m3a = classifyObligationOutcome({
    obligation,
    provenanceEvents: rHandoff.events,
    citedInHandoff1: false,
    passS2: false,
    passS3: false,
  });
  assert.equal(m3a.mechanism, MECHANISMS.M3A_HANDOFF_DROP);

  // M3b: Passed S2, regressed in S3
  const m3b = classifyObligationOutcome({
    obligation,
    provenanceEvents: rFull.events,
    passS2: true,
    passS3: false,
  });
  assert.equal(m3b.mechanism, MECHANISMS.M3B_VERIFY_REGRESSION);
});

test('exactMcNemarP and pairedFamilyBootstrap compute expected superiority stats', () => {
  // 12 rescued by SMD-CARRY vs 1 regressed -> highly significant
  const p = exactMcNemarP(12, 1);
  assert.ok(p < 0.005, `expected p < 0.005, got ${p}`);

  const pairs = [
    ...Array.from({ length: 12 }, (_, i) => ({ familyId: `f-${i}`, a: 1, b: 0 })),
    { familyId: 'f-12', a: 0, b: 1 },
    ...Array.from({ length: 27 }, (_, i) => ({ familyId: `f-${13 + i}`, a: 1, b: 1 })),
  ];
  const boot = pairedFamilyBootstrap(pairs, 4000, 20261129);
  assert.equal(boot.n, 40);
  assert.ok(boot.diff > 0.25 && boot.ci95[0] > 0.1, `unexpected bootstrap: ${JSON.stringify(boot)}`);
});

test('validate-case computes Cohen kappa, span Jaccard, and enforces cross-section worksheet gates', () => {
  const k = cohensKappa([
    ['admit-candidate', 'admit-candidate'],
    ['admit-candidate', 'admit-candidate'],
    ['exclude', 'exclude'],
    ['admit-candidate', 'exclude'],
  ]);
  assert.equal(k.observedAgreement, 0.75);
  assert.ok(k.kappa > 0.3 && k.kappa < 0.7, `unexpected kappa: ${JSON.stringify(k)}`);

  assert.equal(spanJaccard([{ startLine: 10, endLine: 19 }], [{ startLine: 15, endLine: 24 }]), 0.3333);

  const parsed = parseDocumentSections(SAMPLE_SPEC, 'md');
  const validWs = {
    mapperName: 'Roshan',
    completedAt: '2026-11-29T18:00:00Z',
    disposition: 'admit-candidate',
    taskPromptDraft: { summary: 'Add display-name width limit', requestedChange: 'Limit table width to 12.' },
    obligations: [
      {
        id: 'O1',
        kind: 'preserved-invariant',
        scope: 'cross',
        statement: 'JSON output must not truncate while preserving header order on empty responses.',
        sufficientSpans: [
          { startLine: 6, endLine: 7 },
          { startLine: 23, endLine: 25 },
        ],
        failureIfRemoteRuleSkipped: 'Omitting Global Invariants drops empty-response header ordering.',
        testSelector: 'pkg/output/format_test.go',
      },
    ],
  };
  assert.equal(validateWorksheet(validWs, parsed).status, 'valid-admit');

  const invalidWs = { ...validWs, obligations: [{ ...validWs.obligations[0], failureIfRemoteRuleSkipped: null }] };
  assert.equal(validateWorksheet(invalidWs, parsed).status, 'invalid');
});

test('run-episode enforces arm tool isolation, workspace sandbox, and live-API guard', async () => {
  // Tool schemas per arm and session
  const noDocS1 = buildToolSchemas('NO-DOC', 1).map((t) => t.name);
  assert.ok(!noDocS1.some((n) => n.startsWith('read_spec') || n === 'read_full_spec'));
  assert.ok(!noDocS1.includes('edit_file') && !noDocS1.includes('write_file'));

  const fullS2 = buildToolSchemas('FULL-DOC', 2).map((t) => t.name);
  assert.ok(fullS2.includes('read_full_spec'));
  assert.ok(!fullS2.includes('read_spec_section'));
  assert.ok(fullS2.includes('edit_file') && fullS2.includes('write_file'));

  const rulesS1 = buildToolSchemas('PLAIN-PARTIAL+RULES', 1).map((t) => t.name);
  assert.ok(rulesS1.includes('read_spec_outline') && rulesS1.includes('read_spec_section') && rulesS1.includes('read_spec_rules'));

  // Sandbox blocks traversal, .git access, and Session 1 writes
  const tmp = mkdtempSync(join(tmpdir(), 'smd-sandbox-'));
  try {
    writeFileSync(join(tmp, 'hello.txt'), 'line1\nline2\nfooBar\n', 'utf8');
    mkdirSync(join(tmp, 'pkg'), { recursive: true });
    mkdirSync(join(tmp, 'LICENSES'), { recursive: true });
    writeFileSync(join(tmp, 'LICENSES', 'skip.txt'), 'fooBar\n', 'utf8');
    writeFileSync(join(tmp, 'pkg', 'code.go'), 'func BazQux() {}\n', 'utf8');
    const rootList = executeRepoTool(tmp, 1, 'list_files', { dir: '.' });
    assert.ok(rootList.includes('pkg/') && !rootList.includes('LICENSES'), `unexpected root list: ${rootList}`);
    const grepHit = executeRepoTool(tmp, 1, 'grep_files', { pattern: 'fooBar\\|BazQux', dir: '.' });
    assert.ok(grepHit.includes('hello.txt:3') && grepHit.includes('pkg/code.go:1') && !grepHit.includes('LICENSES'), `unexpected grep: ${grepHit}`);
    assert.throws(() => executeRepoTool(tmp, 2, 'read_file', { path: '../outside.txt' }), /escapes workspace/);
    assert.throws(() => executeRepoTool(tmp, 2, 'read_file', { path: '.git/config' }), /\.git is forbidden/);
    assert.match(executeRepoTool(tmp, 1, 'write_file', { path: 'x.txt', content: 'hi' }), /read-only/);

    // Live API safety guard refuses unapproved calls across all 3 providers
    for (const provider of ['anthropic', 'openai', 'gemini']) {
      await assert.rejects(
        () => runEpisode({ caseDir: tmp, arm: 'FULL-DOC', provider, outDir: join(tmp, 'out') }),
        /Refusing live API call/,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('runEpisode executes full 3-session mock trajectories and attributes PASS, M1, M2, M3a, M3b, M4', async () => {
  const root = mkdtempSync(join(tmpdir(), 'smd-episode-'));
  try {
    const caseDir = join(root, 'case-mock');
    mkdirSync(join(caseDir, 'public'), { recursive: true });
    mkdirSync(join(caseDir, 'evaluator'), { recursive: true });
    writeFileSync(join(caseDir, 'public', 'spec.md'), SAMPLE_SPEC, 'utf8');
    writeFileSync(
      join(caseDir, 'case.json'),
      JSON.stringify({
        caseId: 'mock-001',
        familyId: 'MOCK-1',
        repository: 'example/repo',
        pr: { baseCommit: '0000', resultCommit: '1111' },
        document: { kind: 'md' },
        obligations: [
          {
            id: 'O1',
            scope: 'cross',
            statement: 'JSON output must not truncate while preserving root severity ceiling.',
            sufficientSpans: [
              { startLine: 6, endLine: 7 },
              { startLine: 23, endLine: 24 },
            ],
          },
        ],
      }),
      'utf8',
    );
    writeFileSync(join(caseDir, 'evaluator', 'pr-files.json'), JSON.stringify({ pr: { unitTestFiles: [] } }), 'utf8');

    const scenarios = [
      { name: 'pass', arm: 'FULL-DOC', mockScenario: 'pass-all', want: MECHANISMS.PASS, wantPass: true },
      { name: 'm1', arm: 'PLAIN-PARTIAL', mockScenario: 'm1-unseen', want: MECHANISMS.M1_UNSEEN, wantPass: false },
      { name: 'm2', arm: 'FULL-DOC', mockScenario: 'm2-dropped', want: MECHANISMS.M2_READ_AND_DROPPED, wantPass: false },
      { name: 'm3a', arm: 'PLAIN-PARTIAL', mockScenario: 'm3a-handoff-drop', want: MECHANISMS.M3A_HANDOFF_DROP, wantPass: false },
      { name: 'm3b', arm: 'FULL-DOC', mockScenario: 'm3b-verify-regression', want: MECHANISMS.M3B_VERIFY_REGRESSION, wantPass: false },
      { name: 'm4', arm: 'FULL-DOC', mockScenario: 'm4-defect', want: MECHANISMS.M4_IMPLEMENTATION_DEFECT, wantPass: false },
    ];

    for (const sc of scenarios) {
      const outDir = join(root, `out-${sc.name}`);
      const res = await runEpisode({
        caseDir,
        arm: sc.arm,
        provider: 'mock',
        mockScenario: sc.mockScenario,
        mockConfig: {
          targetSection: 'Output Formatting',
          remoteSection: 'Global Invariants',
          citationKeyword: 'root severity ceiling',
          editFile: 'impl.txt',
        },
        outDir,
      });

      assert.equal(res.strictPass, sc.wantPass, `${sc.name}: strictPass mismatch`);
      assert.equal(res.obligations.length, 1);
      assert.equal(res.obligations[0].mechanism, sc.want, `${sc.name}: expected ${sc.want}, got ${res.obligations[0].mechanism}`);
      assert.equal(res.obligations[0].preliminaryAutoAudit, true);
      assert.ok(res.totals.inputTokens > 0 && res.totals.turns >= 3);
      for (const f of ['provenance.jsonl', 'handoff-s1.md', 'handoff-s2.md', 'final-report-s3.md', 'patch-s2.diff', 'patch-s3.diff', 'episode-result.json']) {
        assert.ok(existsSync(join(outDir, f)), `${sc.name}: missing ${f}`);
      }
      const events = loadProvenanceLog(join(outDir, 'provenance.jsonl'));
      assert.ok(events.length >= 1, `${sc.name}: expected provenance events`);
      assert.ok(readFileSync(join(outDir, 'episode-result.json'), 'utf8').includes(sc.want));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('analyze-episodes computes Holm-Bonferroni, LaTeX tables, and blinded Gate D audit; export-mapper2 redacts Mapper 1', () => {
  // Holm-Bonferroni monotonic adjustment
  const hb = holmBonferroni([
    { id: 'a', p: 0.01 },
    { id: 'b', p: 0.04 },
    { id: 'c', p: 0.03 },
  ]);
  assert.equal(hb[0].pHolm, 0.03);
  assert.equal(hb[1].pHolm, 0.06);
  assert.equal(hb[2].pHolm, 0.06);

  // Synthetic 10-family paired episodes
  const eps = [];
  for (let i = 0; i < 10; i++) {
    const fam = `KEP-${i}`;
    eps.push({
      caseId: `k8s-${i}`,
      familyId: fam,
      arm: 'SMD-CARRY',
      strictPass: i < 9,
      totals: { inputTokens: 2000, outputTokens: 400, docPayloadChars: 4000 },
      obligations: [{ obligationId: 'O1', scope: 'cross', mechanism: i < 9 ? MECHANISMS.PASS : MECHANISMS.M4_IMPLEMENTATION_DEFECT }],
    });
    eps.push({
      caseId: `k8s-${i}`,
      familyId: fam,
      arm: 'PLAIN-PARTIAL',
      strictPass: i < 2,
      totals: { inputTokens: 1800, outputTokens: 400, docPayloadChars: 3500 },
      obligations: [{ obligationId: 'O1', scope: 'cross', mechanism: i < 2 ? MECHANISMS.PASS : (i < 7 ? MECHANISMS.M1_UNSEEN : MECHANISMS.M2_READ_AND_DROPPED) }],
    });
  }
  const summary = analyzeEpisodes(eps, 42);
  assert.equal(summary.primaryContrast.pairedFamilies, 10);
  assert.equal(summary.primaryContrast.discordantAWins, 7);
  assert.equal(summary.primaryContrast.discordantBWins, 0);
  assert.ok(summary.primaryContrast.pMcNemar < 0.02);
  const tex = renderLatexTables(summary);
  assert.ok(tex.includes('SMD-CARRY') && tex.includes('PLAIN-PARTIAL'));

  const audit = buildBlindedGateDAudit(eps.map((data, idx) => ({ path: `ep-${idx}`, data })), 0.5, 42);
  assert.ok(audit.length >= 2);
  assert.equal('arm' in audit[0], false);
  assert.equal('autoMechanism' in audit[0], false);

  // Blinded Mapper 2 export check (redacts Mapper 1 completely)
  const root = mkdtempSync(join(tmpdir(), 'smd-m2-'));
  try {
    const casesRoot = join(root, 'cases');
    const cDir = join(casesRoot, 'k8s-999');
    mkdirSync(join(cDir, 'public'), { recursive: true });
    mkdirSync(join(cDir, 'evaluator'), { recursive: true });
    writeFileSync(join(cDir, 'public', 'spec.md'), SAMPLE_SPEC, 'utf8');
    writeFileSync(join(cDir, 'case.json'), JSON.stringify({
      caseId: 'k8s-999',
      familyId: 'KEP-999',
      pr: { title: 'Test PR' },
      admission: { status: 'mapper1-admit-candidate', humanMapper1: '@secret', exclusionReason: null },
      obligations: [{ id: 'O1' }],
    }), 'utf8');
    writeFileSync(join(cDir, 'evaluator', 'pr-files.json'), '{}', 'utf8');
    writeFileSync(join(cDir, 'evaluator', 'mapping-mapper1.json'), '{"disposition":"admit-candidate"}', 'utf8');

    const packetDir = join(root, 'packet');
    const res = exportMapper2Packet({ casesRoot, caseIds: ['k8s-999'], outDir: packetDir });
    assert.equal(res.count, 1);
    assert.equal(existsSync(join(packetDir, 'k8s-999', 'evaluator', 'mapping-mapper1.json')), false);
    assert.equal(existsSync(join(packetDir, 'k8s-999', 'evaluator', 'mapping-mapper2.json')), true);
    const redacted = JSON.parse(readFileSync(join(packetDir, 'k8s-999', 'case.json'), 'utf8'));
    assert.equal(redacted.admission.humanMapper1, null);
    assert.equal(redacted.obligations.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
