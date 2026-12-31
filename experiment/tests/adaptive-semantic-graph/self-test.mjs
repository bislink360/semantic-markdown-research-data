// Offline property and regression self-test suite for the Adaptive Semantic Markdown Graph Layer (v9.0.0).
// Makes zero paid model or external network calls, and contains zero strawman baseline assertions.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeIrMetrics,
  resolvePinnedSmdCli,
  runSuiteP1NonInterferenceAndRuleCarry,
  runSuiteP2ParityAndHubTradeoff,
  runSuiteP3FeedbackRobustnessAndProvenance,
  runSuiteP4ExposureVsTimeDecayAndSensitivity,
  runSuiteP5FairBm25RealRetrieval,
} from './benchmarks.mjs';
import { runReverseRuleIllustration, runSuiteP6ReadingPolicies } from './reading-policies.mjs';

const pinned = resolvePinnedSmdCli();

test('archive-pinned Semantic Markdown CLI resolves v9.0.0 without modifying ../semantic-markdown', () => {
  assert.match(pinned.versionString, /^smd 9\.0\.0/);
  assert.equal(pinned.cliSha256.length, 64);
});

test('P1: audience blanking satisfies same-line non-interference and carries cross-file applies-to rules first under budget', async () => {
  const p1 = await runSuiteP1NonInterferenceAndRuleCarry(pinned.smdCli);
  assert.equal(p1.nonInterferenceSameLine.filesIndexed, 0);
  assert.equal(p1.nonInterferenceSameLine.filesSkipped, 5);
  assert.equal(p1.nonInterferenceSameLine.sqliteDigestIdentical, true);
  assert.equal(p1.nonInterferenceSameLine.cliJsonIdentical, true);
  assert.equal(p1.nonInterferenceSameLine.mcpReadIdentical, true);
  assert.equal(p1.nonInterferenceSameLine.mcpGraphIdentical, true);
  assert.equal(p1.nonInterferenceSameLine.hiddenOutboundLinkExcluded, true);
  assert.equal(p1.nonInterferenceSameLine.hiddenRuleInsideHumanExcluded, true);

  assert.equal(p1.nonInterferenceMultiLineDelta.fileHashChangedFromLineCountOnly, true);
  assert.equal(p1.nonInterferenceMultiLineDelta.nodesContentAndEdgesIdentical, true);
  assert.equal(p1.nonInterferenceMultiLineDelta.verifyStartLineShift, 3);

  assert.equal(p1.typedAppliesToCarry.appliesToEdgeRecorded, true);
  assert.equal(p1.typedAppliesToCarry.appliesToBaseWeight, 0.85);
  assert.equal(p1.typedAppliesToCarry.carriedAtTopK1WithoutBidirectional, true);
  assert.equal(p1.typedAppliesToCarry.hasCrossFileRuleRecord, true);
  assert.equal(p1.typedAppliesToCarry.immuneToFiveRejectedSignals, true);
  assert.equal(p1.typedAppliesToCarry.isolatedFromUnrelatedOwnFileSection, true);

  assert.equal(p1.ruleFirstCrossFileBudgetAt200Tokens.preservesCrossFileAppliesToRule, true);
  assert.equal(p1.ruleFirstCrossFileBudgetAt200Tokens.preservesLaterFileDangerRule, true);
  assert.equal(p1.ruleFirstCrossFileBudgetAt200Tokens.emitsBodyOmissionReceipt, true);
});

test('P2: incremental sync matches clean crawl on bounded Top-M graphs and matches --force on edit-aware learned weights', async () => {
  const p2 = await runSuiteP2ParityAndHubTradeoff(pinned.smdCli, {
    synthScales: [100, 400],
    queryCount: 15,
    maxKeps: 10,
    runTopMSweep: false,
  });

  assert.equal(p2.parityInvariant.parentHashIsolatedFromChildEdit, true);
  assert.equal(p2.parityInvariant.incrementalVsCleanNodesIdentical, true);
  assert.equal(p2.parityInvariant.incrementalVsCleanBoundedEdgesIdentical, true);
  assert.equal(p2.parityInvariant.incrementalVsForceLearnedStateIdentical, true);
  assert.equal(p2.parityInvariant.editAwareShrinkage.minorRetainedMoreThanRewrite, true);
  assert.equal(p2.parityInvariant.anchorRenamePreservedWeight, true);

  for (const row of p2.scalingAndCorpora) {
    assert.equal(row.schemaTablesCount, 6);
    assert.ok(row.hops2.p95Ms < 25, `${row.corpus} 2-hop p95 ${row.hops2.p95Ms} ms >= 25 ms`);
  }
});

test('P3: validation-gated feedback degrades gracefully under noise, default cap-at-base stops agent inflation, and revert restores state', async () => {
  const m = computeIrMetrics(['a', 'b', 'c', 'd'], ['a', 'c'], 4);
  assert.equal(m.recallAtK, 1);

  const p3 = await runSuiteP3FeedbackRobustnessAndProvenance(pinned.smdCli, {
    numSeeds: 1,
    sessions: 6,
    noiseRates: [0.0, 0.2, 0.4],
  });

  assert.ok(
    p3.policiesAtSession10.trueImplicitOnly.meanDistractorWeight <
      p3.policiesAtSession10.static.meanDistractorWeight,
  );
  assert.ok(p3.policiesAtSession10.ungatedAgentFull.meanDistractorWeight > 0.85);
  assert.equal(p3.policiesAtSession10.defaultAgentCapAtBase.meanDistractorWeight, 0.85);
  assert.ok(p3.noiseSweep[0].meanRecallAt2 > 0.95);
  assert.ok(p3.noiseSweep[0].meanGoverningWeight > 0.70);
  assert.ok(p3.noiseSweep[0].meanNdcgAt4 > p3.noiseSweep[2].meanNdcgAt4);

  assert.equal(p3.provenanceReplayRevert.agentCappedAtBaseAfter10Calls, true);
  assert.equal(p3.provenanceReplayRevert.replayDeterministicMatch, true);
  assert.equal(p3.provenanceReplayRevert.exactRevertRestore, true);
});

test('P4 & P5: exposure decay preserves evergreen specs, smd.config.json parameters persist in graph_meta, and fair BM25 evaluation runs cleanly on v9.0.0 docs', async () => {
  const p4 = await runSuiteP4ExposureVsTimeDecayAndSensitivity(pinned.smdCli);
  const day180 = p4.exposureVsWallClockTimeline.find((r) => r.day === 180);
  assert.equal(day180.exposureDecaySqlMeasured.evergreenWeight, 0.85);
  assert.ok(day180.exposureDecaySqlMeasured.activeIgnoredDistractorWeight < 0.85);
  for (const s of p4.parameterSensitivity) {
    assert.equal(s.storedInGraphMeta, true);
    assert.equal(s.configMismatchGuardBlocksWithoutForce, true);
  }

  const p5 = await runSuiteP5FairBm25RealRetrieval(pinned.smdCli, { maxQueries: 15 });
  assert.ok(p5.totalNodes >= 500);
  assert.ok(p5.heldOutOneHopCrossFileLinkRecovery.queriesEvaluated >= 10);
  assert.ok(p5.heldOutOneHopCrossFileLinkRecovery.fairBlankedPreambleBm25.meanRecallAt10 > 0);
  assert.ok(p5.twoHopTransitiveCrossFileRecovery.smdGraphTwoHopMeanRecallAt10 > 0);
});

test('P6: graph context never contains hidden lines, ranks at least what it delivers, and raw link-following misses a rule that points at a section', async () => {
  const p6 = await runSuiteP6ReadingPolicies(pinned.smdCli, {
    maxQueries: 6,
    variants: [
      { key: 'idMcpDefault', form: 'id', hops: 2, topK: 8, maxTokens: 2000 },
      { key: 'idBudget32k', form: 'id', hops: 1, topK: 25, maxTokens: 32000 },
    ],
  });
  const all = p6.allQueries;
  assert.equal(all.queries, 6);
  assert.ok(p6.hiddenText.leakProbeLines > 0);
  assert.ok(all.rawReading.followLinks.meanTokens >= all.rawReading.ownFile.meanTokens);
  for (const v of Object.values(all.smdGraphContext)) {
    assert.equal(v.hiddenProbeLinesFoundInOutput, 0);
    assert.ok((v.sectionLevelTargetsRankedShare ?? 1) >= (v.sectionLevelTargetsDeliveredShare ?? 0));
    assert.ok((v.documentLevelTargetsRankedShare ?? 1) >= (v.documentLevelTargetsDeliveredShare ?? 0));
  }
  assert.ok(all.smdGraphContext.idBudget32k.meanTokens >= all.smdGraphContext.idMcpDefault.meanTokens);

  const rule = await runReverseRuleIllustration(pinned.smdCli);
  assert.equal(rule.ownFile.ruleDelivered, false);
  assert.equal(rule.followLinks.ruleDelivered, false);
  assert.equal(rule.wholeTree.ruleDelivered, true);
  assert.equal(rule.smdGraphQueryByText.ruleDelivered, true);
});
