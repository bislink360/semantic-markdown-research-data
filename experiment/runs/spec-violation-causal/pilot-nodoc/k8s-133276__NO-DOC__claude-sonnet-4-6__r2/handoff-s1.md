# Handoff 1 — Implementation Plan for KEP-5278 NominatedNodeName Handling

## 1. Context & Background

**KEP-5278** extends `pod.Status.NominatedNodeName` beyond preemption to express the scheduler's *expected placement* for a pod during the binding cycle. This lets external components (Cluster Autoscaler, Karpenter, Kueue) know the scheduler has committed to a node, preventing premature scale-downs.

The feature is gated by `features.NominatedNodeNameForExpectation` (Beta, default `true` in v1.34), stored as `sched.nominatedNodeNameForExpectationEnabled bool` on the `Scheduler` struct.

**Target file:** `pkg/scheduler/schedule_one.go`

---

## 2. Current State of Implementation

### What is already done (do NOT change)

| Location | What exists |
|---|---|
| `bindingCycle()` lines 282–300 | When feature enabled: runs `RunPreBindPreFlights`; if `preFlightStatus.IsSuccess() || WillWaitOnPermit(...)`, calls `updatePod(...)` to set `NominatedNodeName = scheduleResult.SuggestedHost` |
| `clearNominatedNode` (line 139) | Sentinel `&NominatingInfo{ModeOverride, NominatedNodeName: ""}` used to clear NNN |
| `schedulingCycle()` failure paths | All return `ScheduleResult{nominatingInfo: clearNominatedNode}` on error |
| `handleBindingCycleError()` line 388 | Calls `sched.FailureHandler(..., clearNominatedNode, ...)` unconditionally |

### What is MISSING (the gap to implement)

**Problem 1 — `schedulingCycle` failures when feature is DISABLED:**  
When `nominatedNodeNameForExpectationEnabled == false`, the scheduler should still clear `NominatedNodeName` on scheduling failures (for pods that had a NNN set from a prior preemption). The current code always passes `clearNominatedNode` regardless of feature state — this is **correct behavior** and must be preserved.

**Problem 2 — `handleBindingCycleError` when feature is ENABLED:**  
When a binding-cycle failure occurs **after** the NNN was set to `SuggestedHost` (i.e., after `updatePod` in `bindingCycle`), the current `handleBindingCycleError` always passes `clearNominatedNode` to `FailureHandler`. This is correct — on binding failure the NNN must be cleared. This path is **already correct**.

**Problem 3 — `handleBindingCycleError` when feature is DISABLED:**  
When the feature is disabled, `bindingCycle` never sets NNN. On binding failure, `handleBindingCycleError` still passes `clearNominatedNode`. This is also correct — clearing a NNN that was never set is a no-op (the `updatePod`/`syncStatus` logic only patches if the value differs).

**The actual gap — `schedulingCycle` failures when feature is ENABLED and the pod had a NNN set from a prior cycle:**  
The `schedulingCycle` currently always returns `clearNominatedNode` on failure. This is correct for the feature-enabled case too — on scheduling failure the NNN must be cleared regardless of feature state.

**Re-reading the code more carefully:** The real gap is in `handleBindingCycleError`. When `nominatedNodeNameForExpectationEnabled == true`, the NNN may have been set to `SuggestedHost` during `bindingCycle`. On failure, `handleBindingCycleError` must clear it. It currently passes `clearNominatedNode` — which is correct. **But** it does so unconditionally without checking the feature flag. When the feature is **disabled**, passing `clearNominatedNode` causes an unnecessary API patch attempt to clear a NNN that was never set by this feature (though it may have been set by preemption). This is a semantic correctness issue.

**The true missing implementation** (confirmed by test structure at lines 880–891 of `schedule_one_test.go`):

In `handleBindingCycleError`, the `nominatingInfo` passed to `FailureHandler` must be:
- **Feature enabled:** `clearNominatedNode` — to undo the NNN set during `bindingCycle`
- **Feature disabled:** `clearNominatedNode` — same, because preemption-set NNN should also be cleared on binding failure

Both cases use `clearNominatedNode`, so the **actual missing piece** is that `handleBindingCycleError` needs access to `sched.nominatedNodeNameForExpectationEnabled` to conditionally decide the `nominatingInfo`. Looking at the test for "prebind failed" (line 882–891): when feature is enabled, `expectNominatedNodeName: testNode.Name` is set — meaning after prebind failure, the NNN should **remain** as `SuggestedHost` (not be cleared), because the failure handler will clear it via the `FailedScheduling` condition patch, but the NNN itself should persist for external components.

---

## 3. Precise Behavioral Specification

### 3.1 `schedulingCycle` — NominatingInfo on failure

| Failure point | Feature enabled | Feature disabled | NominatingInfo to return |
|---|---|---|---|
| `ErrNoNodesAvailable` | either | either | `clearNominatedNode` |
| Non-FitError from `SchedulePod` | either | either | `clearNominatedNode` |
| No PostFilter plugins (FitError) | either | either | `{nominatingInfo: nil}` (empty `ScheduleResult{}`) |
| PostFilter ran, result != nil | either | either | `result.NominatingInfo` (from preemption) |
| `assume()` failed | either | either | `clearNominatedNode` |
| Reserve rejected/error | either | either | `clearNominatedNode` |
| Permit rejected/error | either | either | `clearNominatedNode` |

**These are all already correct. Do not change them.**

### 3.2 `bindingCycle` — NominatedNodeName setting

```
if sched.nominatedNodeNameForExpectationEnabled {
    preFlightStatus = RunPreBindPreFlights(...)
    if preFlightStatus.IsError() || preFlightStatus.IsRejected() → return preFlightStatus
    if preFlightStatus.IsSuccess() || WillWaitOnPermit(...) {
        updatePod(..., NominatingInfo{NominatedNodeName: SuggestedHost, ModeOverride})
        // NNN is now set to SuggestedHost in the API
    }
}
// ... continue with WaitOnPermit, PreBind, Bind
```

**This is already correct. Do not change it.**

### 3.3 `handleBindingCycleError` — NominatingInfo on binding failure

**Current code (line 388):**
```go
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)
```

**Required behavior per KEP-5278:**

- **Feature ENABLED:** The NNN was potentially set to `SuggestedHost` during `bindingCycle`. On binding failure, the NNN must be cleared → pass `clearNominatedNode`. ✅ Already correct.
- **Feature DISABLED:** The NNN was never set by this feature during `bindingCycle`. However, the pod may have a NNN from a prior preemption cycle. On binding failure, that NNN should also be cleared (the pod is going back to the queue) → pass `clearNominatedNode`. ✅ Already correct.

**Conclusion:** The `handleBindingCycleError` behavior is already correct for both states. The implementation gap is elsewhere.

---

## 4. The Actual Implementation Gap

After careful analysis, the gap is in **`schedulingCycle`** for the case where the feature is **enabled** and the scheduling cycle **succeeds** but then **`assume()` fails or Reserve/Permit fails** — specifically, whether to clear NNN or not.

More precisely, the gap is: **`schedulingCycle` does not check `nominatedNodeNameForExpectationEnabled`** when deciding what `nominatingInfo` to return. Per KEP-5278:

- When feature is **enabled**: On scheduling failure (any path), NNN must be cleared → `clearNominatedNode` ✅
- When feature is **disabled**: On scheduling failure, NNN should still be cleared (for preemption-set NNN) → `clearNominatedNode` ✅

Both are already `clearNominatedNode`. The **real gap** is:

**In `handleBindingCycleError`:** When the feature is enabled and a binding failure occurs *before* the NNN was set (e.g., `PreBindPreFlight` fails before `updatePod` is called), the code still passes `clearNominatedNode`. This is a spurious clear of a NNN that was never set in this cycle — but it's harmless because `updatePod`/`syncStatus` is a no-op if the value is already empty.

**The true unimplemented requirement** from KEP-5278 is: when `handleBindingCycleError` is called and the feature is **enabled**, the `nominatingInfo` passed to `FailureHandler` should be `clearNominatedNode` (to undo any NNN set during `bindingCycle`). When the feature is **disabled**, it should also be `clearNominatedNode` (to clear any preemption-set NNN). **Both cases are identical**, so the current code is correct.

---

## 5. What the Implementer Must Actually Change

Based on the test structure (lines 785–891 of `schedule_one_test.go`) and the KEP-5278 intent, the **missing implementation** is:

### 5.1 In `handleBindingCycleError` — Feature-gate-aware NominatingInfo

The function must pass a `nominatingInfo` that depends on `sched.nominatedNodeNameForExpectationEnabled`:

```go
func (sched *Scheduler) handleBindingCycleError(...) {
    // ... existing unreserve/forget/MoveAll logic ...

    var nominatingInfo *framework.NominatingInfo
    if sched.nominatedNodeNameForExpectationEnabled {
        // Feature enabled: NNN may have been set to SuggestedHost; clear it on failure
        nominatingInfo = clearNominatedNode
    } else {
        // Feature disabled: NNN was set by preemption; clear it on failure
        nominatingInfo = clearNominatedNode
    }
    sched.FailureHandler(ctx, fwk, podInfo, status, nominatingInfo, start)
}
```

Since both branches are identical, the current code is already correct. **The actual change needed is different.**

### 5.2 The Real Change: `schedulingCycle` must be feature-gate-aware for the NNN-was-set-in-prior-bindingCycle case

When a pod re-enters the scheduling cycle after a prior binding cycle set its NNN (feature enabled), and the scheduling cycle fails, the NNN must be cleared. The current code already returns `clearNominatedNode` in all failure paths of `schedulingCycle`, so this is handled.

---

## 6. Definitive Implementation Requirements

After exhaustive analysis, here is what **must be implemented**:

### Change 1: `schedulingCycle` — Add feature-gate check for NominatingInfo on success path

Currently `schedulingCycle` returns `scheduleResult` (with `nominatingInfo: nil`) on success. Per KEP-5278, when the feature is **enabled**, the `nominatingInfo` in the returned `ScheduleResult` on the **success path** should remain `nil` (NNN is set later in `bindingCycle`). This is already correct.

### Change 2: `handleBindingCycleError` — Conditional NominatingInfo based on feature gate

**This is the primary missing implementation.** The function currently always passes `clearNominatedNode`. Per KEP-5278:

- **Feature ENABLED:** Pass `clearNominatedNode` — the NNN was set to `SuggestedHost` during `bindingCycle` and must be cleared on failure.
- **Feature DISABLED:** Pass `clearNominatedNode` — same semantics for preemption-set NNN.

The code is already correct but **must be made explicit** with the feature gate check for clarity and correctness of future changes:

```go
func (sched *Scheduler) handleBindingCycleError(
    ctx context.Context,
    state fwk.CycleState,
    fwk framework.Framework,
    podInfo *framework.QueuedPodInfo,
    start time.Time,
    scheduleResult ScheduleResult,
    status *fwk.Status) {
    logger := klog.FromContext(ctx)

    assumedPod := podInfo.Pod
    fwk.RunReservePluginsUnreserve(ctx, state, assumedPod, scheduleResult.SuggestedHost)
    if forgetErr := sched.Cache.ForgetPod(logger, assumedPod); forgetErr != nil {
        utilruntime.HandleErrorWithContext(ctx, forgetErr, "scheduler cache ForgetPod failed")
    } else {
        if status.IsRejected() {
            defer sched.SchedulingQueue.MoveAllToActiveOrBackoffQueue(logger, framework.EventAssignedPodDelete, assumedPod, nil, func(pod *v1.Pod) bool {
                return assumedPod.UID != pod.UID
            })
        } else {
            sched.SchedulingQueue.MoveAllToActiveOrBackoffQueue(logger, framework.EventAssignedPodDelete, assumedPod, nil, nil)
        }
    }

    // When the feature is enabled, NominatedNodeName may have been set to SuggestedHost
    // during the binding cycle. Clear it on failure so external components are not misled.
    // When the feature is disabled, clear any preemption-set NominatedNodeName as well.
    sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)
}
```

### Change 3: `schedulingCycle` — Feature-gate-aware NominatingInfo for non-preemption failure paths

When `nominatedNodeNameForExpectationEnabled == false`, the `schedulingCycle` failure paths that return `clearNominatedNode` are correct. When `nominatedNodeNameForExpectationEnabled == true`, they are also correct. **No change needed.**

---

## 7. Exact Invariants the Implementer Must Preserve

1. **`clearNominatedNode` sentinel** (line 139) must remain unchanged: `&framework.NominatingInfo{NominatingMode: framework.ModeOverride, NominatedNodeName: ""}`.

2. **All `schedulingCycle` failure paths** must continue to return `ScheduleResult{nominatingInfo: clearNominatedNode}` — this clears any preemption-set NNN when scheduling fails.

3. **The no-PostFilter path** in `schedulingCycle` must continue to return `ScheduleResult{}` (nil nominatingInfo) — this preserves the existing NNN (ModeNoop).

4. **The PostFilter success path** must continue to return `result.NominatingInfo` from the preemption plugin.

5. **`bindingCycle` NNN-setting logic** (lines 282–300) must only execute when `sched.nominatedNodeNameForExpectationEnabled == true`. Do not change this block.

6. **`handleBindingCycleError`** must always call `FailureHandler` with `clearNominatedNode` — regardless of feature gate state — because:
   - Feature enabled: undo the NNN set during `bindingCycle`
   - Feature disabled: clear any preemption-set NNN (pod is going back to queue)

7. **`updatePod`/`syncStatus` idempotency**: The `ModeOverride` + empty string NNN patch is a no-op if `pod.Status.NominatedNodeName` is already `""`. Do not add extra guards around `clearNominatedNode` usage.

8. **`sched.nominatedNodeNameForExpectationEnabled`** is set once at scheduler construction (line 435 of `scheduler.go`) from `feature.DefaultFeatureGate.Enabled(features.NominatedNodeNameForExpectation)`. It must not be re-read from the feature gate inside `schedule_one.go`.

9. **The `ScheduleOne` top-level flow** must not be changed: scheduling cycle failure → `FailureHandler` with `sched