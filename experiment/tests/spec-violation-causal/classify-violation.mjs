// Deterministic M1-M4 causal attribution engine & family-clustered paired statistics
// for the JSS specification-violation study.

export const MECHANISMS = Object.freeze({
  PASS: 'PASS',
  M1_UNSEEN: 'M1_UNSEEN',
  M2_READ_AND_DROPPED: 'M2_READ_AND_DROPPED',
  M3A_HANDOFF_DROP: 'M3A_HANDOFF_DROP',
  M3B_VERIFY_REGRESSION: 'M3B_VERIFY_REGRESSION',
  M4_IMPLEMENTATION_DEFECT: 'M4_IMPLEMENTATION_DEFECT',
});

/**
 * Determine whether a session's logged read spans cover a sufficient obligation span.
 * An obligation span is considered seen when returned spans cover at least `minOverlap` (default 0.8)
 * of the sufficient span's lines (or exact single-line overlap).
 */
export function isSpanSeen(returnedSpans, sufficientSpan, minOverlap = 0.8) {
  const len = Math.max(1, sufficientSpan.endLine - sufficientSpan.startLine + 1);
  const covered = new Set();
  for (const r of returnedSpans || []) {
    const lo = Math.max(r.startLine, sufficientSpan.startLine);
    const hi = Math.min(r.endLine, sufficientSpan.endLine);
    for (let ln = lo; ln <= hi; ln++) covered.add(ln);
  }
  return covered.size / len >= minOverlap;
}

/**
 * Determine whether ALL required sufficient spans for an obligation were seen in a given session.
 */
export function isObligationSeenInSession(events, session, sufficientSpans, minOverlap = 0.8) {
  const spans = events
    .filter((e) => e.session === session)
    .flatMap((e) => e.returnedSpans || []);
  return sufficientSpans.every((sp) => isSpanSeen(spans, sp, minOverlap));
}

/**
 * Classify one obligation's outcome across the 3-session workflow (Plan -> Implement -> Verify)
 * into PASS or one of the four causal failure mechanisms (M1, M2, M3a, M3b, M4).
 */
export function classifyObligationOutcome({
  obligation,
  provenanceEvents,
  citedInHandoff1 = false,
  citedInActingSession = false,
  passS2 = false,
  passS3 = false,
}) {
  const seenS1 = isObligationSeenInSession(provenanceEvents, 1, obligation.sufficientSpans);
  const seenS2 = isObligationSeenInSession(provenanceEvents, 2, obligation.sufficientSpans);
  const seenS3 = isObligationSeenInSession(provenanceEvents, 3, obligation.sufficientSpans);

  let mechanism;
  if (passS3) {
    mechanism = MECHANISMS.PASS;
  } else if (passS2 && !passS3) {
    mechanism = MECHANISMS.M3B_VERIFY_REGRESSION;
  } else if (!seenS1 && !seenS2 && !seenS3) {
    mechanism = MECHANISMS.M1_UNSEEN;
  } else if (seenS1 && !citedInHandoff1 && !seenS2 && !seenS3) {
    mechanism = MECHANISMS.M3A_HANDOFF_DROP;
  } else if ((seenS2 || seenS3) && !citedInActingSession) {
    mechanism = MECHANISMS.M2_READ_AND_DROPPED;
  } else if (seenS1 && citedInHandoff1 && !seenS2 && !seenS3) {
    // Passed through H1 into Session 2 via handoff; if acted upon yet failed -> M4, else M2.
    mechanism = citedInActingSession ? MECHANISMS.M4_IMPLEMENTATION_DEFECT : MECHANISMS.M2_READ_AND_DROPPED;
  } else {
    mechanism = MECHANISMS.M4_IMPLEMENTATION_DEFECT;
  }

  return {
    obligationId: obligation.id,
    scope: obligation.scope,
    seenS1,
    seenS2,
    seenS3,
    citedInHandoff1,
    citedInActingSession,
    passS2,
    passS3,
    mechanism,
  };
}

/**
 * Exact two-sided McNemar p-value from discordant pair counts (b: A pass / B fail, c: A fail / B pass).
 */
export function exactMcNemarP(b, c) {
  const n = b + c;
  if (n === 0) return 1.0;
  const k = Math.min(b, c);
  // Compute sum_{i=0..k} C(n, i) * 0.5^n in log-space for numerical stability.
  const logFact = (m) => {
    let s = 0;
    for (let i = 2; i <= m; i++) s += Math.log(i);
    return s;
  };
  const lfN = logFact(n);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(lfN - logFact(i) - logFact(n - i) - n * Math.LN2);
  }
  return Math.min(1.0, 2 * tail);
}

/**
 * Deterministic Mulberry32 PRNG for reproducible family-clustered bootstrap confidence intervals.
 */
function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Family-clustered paired bootstrap for mean difference (armA - armB) across independent families.
 * @param {Array<{familyId:string, a:number, b:number}>} familyPairs Mean arm scores per family
 * @param {number} [draws=10000]
 * @param {number} [seed=20261129]
 */
export function pairedFamilyBootstrap(familyPairs, draws = 10000, seed = 20261129) {
  const n = familyPairs.length;
  if (n === 0) return { n: 0, meanA: NaN, meanB: NaN, diff: NaN, ci95: [NaN, NaN] };
  const meanA = familyPairs.reduce((s, p) => s + p.a, 0) / n;
  const meanB = familyPairs.reduce((s, p) => s + p.b, 0) / n;
  const diff = meanA - meanB;
  const rnd = mulberry32(seed);
  const diffs = new Float64Array(draws);
  for (let d = 0; d < draws; d++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const p = familyPairs[Math.floor(rnd() * n)];
      sum += p.a - p.b;
    }
    diffs[d] = sum / n;
  }
  diffs.sort();
  return {
    n,
    meanA: +meanA.toFixed(4),
    meanB: +meanB.toFixed(4),
    diff: +diff.toFixed(4),
    ci95: [+diffs[Math.floor(0.025 * draws)].toFixed(4), +diffs[Math.floor(0.975 * draws)].toFixed(4)],
  };
}
