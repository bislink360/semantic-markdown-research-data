# Handoff 1 — KEP-5278 NominatedNodeName Implementation Plan

## 1. Context & Objective

KEP-5278 extends `NominatedNodeName` beyond preemption to signal expected pod placement during binding cycles. The feature gate is `NominatedNodeNameForExpectation` (field `sched.nominatedNodeNameForExpectationEnabled`).

**The binding-cycle path (`bindingCycle`) is already implemented.** The remaining work is:

1. **`schedulingCycle`** — all failure return paths currently pass `clearNominatedNode` unconditionally. When the feature is **disabled**, this is correct. When the feature is **enabled**, the scheduler must **not** clear `NominatedNodeName` on scheduling failures (per KEP: "the scheduler only modifies `NominatedNodeName`, does not clear it in any case").
2. **`handleBindingCycleError`** — currently always passes `clearNominatedNode` to `FailureHandler`. When the feature is **enabled**, it must **not** clear `NominatedNodeName` on binding failures.

---

## 2. Target File

**`pkg/scheduler/schedule_one.go`** — the only file requiring code changes.

No changes are needed to tests (existing tests already cover both enabled/disabled states), framework interfaces, or any other file.

---

## 3. Specification Invariants (from KEP-5278)

| # | Invariant |
|---|-----------|
| S1 | When the feature is **enabled**, the scheduler **never clears** `NominatedNodeName` on its own — it may only **set or overwrite** it (e.g., for preemption or at the start of a binding cycle). |
| S2 | When the feature is **disabled**, existing behaviour is preserved: `clearNominatedNode` is passed on all failure paths. |
| S3 | Preemption result (`PostFilterResult.NominatingInfo`) always takes precedence and is passed through unchanged regardless of feature state. |
| S4 | `clearNominatedNode` (`ModeOverride, NominatedNodeName=""`) is the sentinel that causes `handleSchedulingFailure` / `updatePod` to write an empty string to `pod.Status.NominatedNodeName`. |
| S5 | `nil` / `ModeNoop` `NominatingInfo` means "do not touch `NominatedNodeName`" — the field is left as-is in the API. |
| S6 | `handleBindingCycleError` must honour the same feature-gate check before deciding what `NominatingInfo` to pass to `FailureHandler`. |

---

## 4. Detailed Behavioural Requirements per Code Site

### 4.1 `schedulingCycle` — failure return paths

There are **six** failure return sites that currently always use `clearNominatedNode`. Each must be conditioned on the feature gate:

| Site | Condition | Feature **disabled** | Feature **enabled** |
|------|-----------|----------------------|---------------------|
| A | `ErrNoNodesAvailable` | `clearNominatedNode` | `nil` (ModeNoop — do not touch NNN) |
| B | Non-`FitError` scheduling error | `clearNominatedNode` | `nil` |
| C | No PostFilter plugins (unschedulable, no preemption) | `ScheduleResult{}` (nil nominatingInfo) | unchanged — already `nil`; no change needed |
| D | `assume()` error | `clearNominatedNode` | `nil` |
| E | `RunReservePluginsReserve` rejected | `clearNominatedNode` | `nil` |
| F | `RunReservePluginsReserve` non-rejected error | `clearNominatedNode` | `nil` |
| G | `RunPermitPlugins` rejected | `clearNominatedNode` | `nil` |
| H | `RunPermitPlugins` non-rejected/non-wait error | `clearNominatedNode` | `nil` |

> **Note on Site C (line 175):** `ScheduleResult{}` already has `nominatingInfo: nil`, which is `ModeNoop`. This is correct for both enabled and disabled states — no preemption was attempted, and we should not clear NNN when the feature is enabled. **No change needed at site C.**

> **Note on preemption path (lines 188–192):** The `nominatingInfo` comes from `PostFilterResult.NominatingInfo` (set by the preemption plugin). This is already correct for both states — preemption always sets/overrides NNN. **No change needed here.**

### 4.2 `handleBindingCycleError` — line 388

```go
// CURRENT (always clears):
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)

// REQUIRED:
nominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    nominatingInfo = nil  // ModeNoop: do not touch NominatedNodeName
}
sched.FailureHandler(ctx, fwk, podInfo, status, nominatingInfo, start)
```

---

## 5. Exact Code Changes

### 5.1 Helper variable (add near `clearNominatedNode`)

```go
// noopNominatedNode is used when the feature NominatedNodeNameForExpectation is enabled
// and a scheduling/binding failure occurs. It instructs handleSchedulingFailure NOT to
// touch NominatedNodeName (leave it as-is), per KEP-5278.
var noopNominatedNode *framework.NominatingInfo = nil  // ModeNoop by nil-receiver convention
```

> `nil` already means `ModeNoop` (see `NominatingInfo.Mode()` nil-receiver check at `framework/interface.go:755`). No new variable is strictly required — using `nil` directly is idiomatic and correct. The implementer may use `nil` inline or define a named variable for clarity.

### 5.2 `schedulingCycle` — introduce a helper to select the right NominatingInfo on failure

The cleanest approach is a small inline helper used at each failure site:

```go
// failNominatingInfo returns the NominatingInfo to use when the scheduling cycle fails
// without a preemption result. When the feature is enabled, we return nil (ModeNoop)
// so that NominatedNodeName is not cleared. When disabled, we return clearNominatedNode
// so that NominatedNodeName is explicitly cleared (legacy behaviour).
func (sched *Scheduler) failNominatingInfo() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return nil
    }
    return clearNominatedNode
}
```

Then replace every `clearNominatedNode` in `schedulingCycle` (sites A, B, D, E, F, G, H) with `sched.failNominatingInfo()`.

**Alternatively** (and equivalently, without a helper), inline the ternary at each site:

```go
ni := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    ni = nil
}
return ScheduleResult{nominatingInfo: ni}, podInfo, status
```

The helper approach is preferred for DRY.

### 5.3 `schedulingCycle` — exact lines to change

All occurrences of `clearNominatedNode` inside `schedulingCycle` (lines 159, 165, 208, 229, 231, 253, 256):

```go
// Line 159 — ErrNoNodesAvailable
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, podInfo, status

// Line 165 — non-FitError
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, podInfo, fwk.AsStatus(err)

// Line 208 — assume() error
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, assumedPodInfo, fwk.AsStatus(err)

// Line 229 — Reserve rejected
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, assumedPodInfo, fwk.NewStatus(sts.Code()).WithError(fitErr)

// Line 231 — Reserve non-rejected error
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, assumedPodInfo, sts

// Line 253 — Permit rejected
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, assumedPodInfo, fwk.NewStatus(runPermitStatus.Code()).WithError(fitErr)

// Line 256 — Permit non-rejected/non-wait error
return ScheduleResult{nominatingInfo: sched.failNominatingInfo()}, assumedPodInfo, runPermitStatus
```

### 5.4 `handleBindingCycleError` — line 388

```go
// Replace:
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)

// With:
nominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    nominatingInfo = nil
}
sched.FailureHandler(ctx, fwk, podInfo, status, nominatingInfo, start)
```

---

## 6. Invariants That Must Be Preserved

### 6.1 Preemption path must not be changed

Lines 188–192 in `schedulingCycle` (the `PostFilter` result path) must remain **unchanged**. The `nominatingInfo` there comes from the preemption plugin and is always correct regardless of feature state.

### 6.2 Site C (no PostFilter plugins) must not be changed

Line 175: `return ScheduleResult{}, podInfo, ...` — `nominatingInfo` is already `nil` (ModeNoop). This is correct for both feature states. Do not add `clearNominatedNode` here.

### 6.3 `bindingCycle` must not be changed

The `bindingCycle` function (lines 269–355) is already correctly implemented with the feature gate check at line 282. Do not modify it.

### 6.4 `handleSchedulingFailure` must not be changed

`handleSchedulingFailure` (lines 1036–1122) correctly handles both `nil` (ModeNoop — skip NNN update) and `clearNominatedNode` (ModeOverride with empty string — clear NNN). No changes needed.

### 6.5 `updatePod` must not be changed

`updatePod` (lines 1134–1162) correctly handles `nil` nominatingInfo via the `nominatingInfo.Mode()` nil-receiver. No changes needed.

### 6.6 Feature-disabled path must be byte-for-byte identical to current behaviour

When `sched.nominatedNodeNameForExpectationEnabled == false`, every code path must produce exactly the same `NominatingInfo` as today (i.e., `clearNominatedNode` on all failure paths in `schedulingCycle` and `handleBindingCycleError`).

### 6.7 `nil` NominatingInfo semantics

`nil` is a valid `*framework.NominatingInfo` value. `NominatingInfo.Mode()` has a nil-receiver guard returning `ModeNoop`. `updatePod` checks `nominatingInfo.Mode() == framework.ModeOverride` before writing — so `nil` safely means "do not touch NominatedNodeName". This is the correct semantic for feature-enabled failure paths.

---

## 7. Test Coverage Mapping

The existing test table in `TestScheduleOne` (schedule_one_test.go) already covers:

| Test case | What it validates |
|-----------|-------------------|
| `"nominated node name is not set, permit plugin is working, but the feature gate NominatedNodeNameForExpectation is disabled"` | Feature disabled → NNN not set (expectNominatedNodeName = "") |
| `"nominated node name is set, permit plugin is working in wait on permit phase"` | Feature enabled + WaitOnPermit → NNN set to node name |
| `"prebindpreflight failed with status code error"` | Feature enabled + PreBindPreFlight error → binding cycle error path |
| `"prebindpreflight failed with status code unschedulable"` | Feature enabled + PreBindPreFlight unschedulable → binding cycle error path |
| `"prebind isn't called and nominated node name isn't set, if preflight returns skip"` | Feature enabled + all PreBind skip → NNN not set |
| `"prebind is called and nominated node name is set, if preflight returns success"` | Feature enabled + PreBind active → NNN set |
| `"prebind failed with status code error"` | Feature enabled + PreBind error → NNN was set, binding cycle error path |

The test harness runs each case with both `nominatedNodeNameForExpectationEnabled=true` and `=false` (unless pinned). The `expectNominatedNodeName` field asserts the final value of `pod.Status.NominatedNodeName` after the patch reactor fires.

**No new tests need to be written** — the existing table-driven test already exercises the paths being changed. The implementer should verify all existing tests pass after the changes.

---

## 8. Summary Checklist for Implementer

- [ ] Add `failNominatingInfo()` helper method on `*Scheduler` (or inline equivalent)
- [ ] Replace all 7 `clearNominatedNode` usages in `schedulingCycle` with `sched.failNominatingInfo()`
- [ ] Replace `clearNominatedNode` in `handleBindingCycleError` line 388 with feature-gated selection
- [ ] Verify preemption path (lines 188–192) is untouched
- [ ] Verify site C (line 175, no PostFilter) is untouched
- [ ] Verify `bindingCycle` is untouched
- [ ] Run `go test ./pkg/scheduler/...` — all existing tests must pass
- [ ] Confirm `nominatedNodeNameForExpectationEnabled=false` produces identical behaviour to current code