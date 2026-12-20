// Offline self-test suite for the Adaptive Semantic Markdown Graph Layer software verification harness.
// Makes zero paid model or external network calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeIrMetrics,
  resolvePinnedSmdCli,
  runSuiteB1AudienceContract,
  runSuiteB2IncrementalParity,
  runSuiteB3StigmergicConvergence,
  runSuiteB4CteScaling,
  runSuiteB5RealCorporaAndBm25Baseline,
} from './benchmarks.mjs';

const pinned = resolvePinnedSmdCli();

test('archive-pinned Semantic Markdown CLI resolves v8.0.0 without modifying ../semantic-markdown', () => {
  assert.match(pinned.versionString, /^smd 8\./);
  assert.equal(pinned.cliSha256.length, 64);
});

test('B1: transitive audience isolation blocks 12/12 canaries and --context carries 8/8 cross-file safeguards', async () => {
  const b1 = await runSuiteB1AudienceContract(pinned.smdCli);
  assert.equal(b1.canaryLeaksDetected, 0);
  assert.equal(b1.canaryLeakageRatePct, 0);
  assert.equal(b1.hiddenOutboundReferenceBlocked, true);
  assert.equal(b1.safeguardsCarriedWithContext, 8);
  assert.equal(b1.safeguardCarryRateContextPct, 100);
  assert.equal(b1.safeguardsCarriedChunkOnly, 0);
  assert.equal(b1.budgetOmissionReceiptVerified, true);
});

test('B2: incremental sync achieves 100% node/edge topology parity and preserves learned weights across child edits, anchor renames, and atomic force swaps', async () => {
  const b2 = await runSuiteB2IncrementalParity(pinned.smdCli);
  assert.equal(b2.parentHashIsolatedFromChildEdit, true);
  assert.equal(b2.anchorRenamePreservedWeight, true);
  assert.equal(b2.nodeTopologyParityPct, 100);
  assert.equal(b2.edgeTopologyParityPct, 100);
  assert.equal(b2.atomicForceMode, 'atomic-force');
  assert.equal(b2.atomicForcePreservedWeightRatePct, 100);
});

test('B3: validation-gated and implicit ignore-streak feedback improve Recall@2/NDCG@4 while evergreen control drift stays 0', async () => {
  const m = computeIrMetrics(['a', 'b', 'c', 'd'], ['a', 'c'], 4);
  assert.equal(m.recallAtK, 1);
  assert.ok(m.ndcgAtK > 0.9 && m.ndcgAtK <= 1);

  const b3 = await runSuiteB3StigmergicConvergence(pinned.smdCli);
  const s0 = b3.policies.static.trajectory[0];
  const g10 = b3.policies.validationGated.trajectory[10];
  const i10 = b3.policies.implicitStreak.trajectory[10];

  assert.equal(b3.policies.validationGated.evergreenWeightDrift, 0);
  assert.equal(b3.policies.implicitStreak.evergreenWeightDrift, 0);
  assert.ok(g10.meanRecallAt2 > s0.meanRecallAt2, 'validation-gated Recall@2 exceeds static baseline');
  assert.ok(g10.meanNdcgAt4 > s0.meanNdcgAt4, 'validation-gated NDCG@4 exceeds static baseline');
  assert.ok(i10.meanDistractorWeight < s0.meanDistractorWeight, 'implicit ignore_streak decays uncited distractors');
});

test('B4: SQLite WAL Recursive CTE 2-hop p95 stays well below 25 ms at 100 and 400 sections', async () => {
  const b4 = await runSuiteB4CteScaling(pinned.smdCli, {
    scales: [100, 400],
    queriesPerScale: 20,
  });
  assert.equal(b4.scales.length, 2);
  for (const row of b4.scales) {
    assert.equal(row.actualNodes, row.targetSections);
    assert.ok(row.cteTraversal.hops_2.p95Ms < 25, `2-hop p95 ${row.cteTraversal.hops_2.p95Ms} ms >= 25 ms`);
  }
});

test('B5: real specification corpora index cleanly and smd graph outperforms SQLite FTS5 BM25 on audience isolation, safeguard carry, and 2-hop traversal', async () => {
  const b5 = await runSuiteB5RealCorporaAndBm25Baseline(pinned.smdCli, { queryCount: 15, maxKeps: 12 });
  assert.ok(b5.realCorpora.r1SemanticMarkdownDocsV8.filesIndexed >= 30);
  assert.ok(b5.realCorpora.r1SemanticMarkdownDocsV8.totalNodes > 200);
  if (b5.realCorpora.r2KubernetesEnhancements) {
    assert.ok(b5.realCorpora.r2KubernetesEnhancements.filesIndexed >= 10);
    assert.ok(b5.realCorpora.r2KubernetesEnhancements.incrementalSpeedupFactor > 1.2);
  }
  assert.equal(b5.baselineVsSmdGraph.smdGraphContext.canaryLeaks, 0);
  assert.ok(b5.baselineVsSmdGraph.sqliteFts5Bm25Chunks.canaryLeaks > 0);
  assert.equal(b5.baselineVsSmdGraph.smdGraphContext.safeguardCarryRatePct, 100);
  assert.equal(b5.baselineVsSmdGraph.sqliteFts5Bm25Chunks.safeguardCarryRatePct, 0);
  assert.equal(b5.baselineVsSmdGraph.smdGraphContext.twoHopDisjointVocabularyTargetFound, true);
  assert.equal(b5.baselineVsSmdGraph.sqliteFts5Bm25Chunks.twoHopDisjointVocabularyTargetFound, false);
});
