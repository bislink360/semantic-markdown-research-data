`bindingCycle` is untouched. All changes are correct and complete.

---

## Handoff 2 — Implementation Summary

### Changes Made

**File: `pkg/scheduler/schedule_one.go`**

#### 1. Added `failNominatingInfo()` helper method (after line 139)

```go
func (sched *Scheduler) failNominatingInfo() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return nil
    }
    return clearNominatedNode
}
```

This helper encapsulates the feature-gate decision: when `NominatedNodeNameForExpectation` is **enabled**, returns `nil` (ModeNoop — do not touch `NominatedNodeName`); when **disabled**, returns `clearNominatedNode` (ModeOverride with empty string — legacy behaviour).

#### 2. `schedulingCycle` — 7 failure return sites updated

All 7 occurrences of `clearNominatedNode` in `schedulingCycle` were replaced with `sched.failNominatingInfo()`:

| Site | Location | Condition |
|------|----------|-----------|
| A | Line 171 | `ErrNoNodesAvailable` |
| B | Line 177 | Non-`FitError` scheduling error |
| D | Line 220 | `assume()` error |
| E | Line 241 | `RunReservePluginsReserve` rejected |
| F | Line 243 | `RunReservePluginsReserve` non-rejected error |
| G | Line 265 | `RunPermitPlugins` rejected |
| H | Line 268 | `RunPermitPlugins` non-rejected/non-wait error |

#### 3. `handleBindingCycleError` — line 400 updated

```go
// Before:
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)

// After:
nominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    nominatingInfo = nil
}
sched.FailureHandler(ctx, fwk, podInfo, status, nominatingInfo, start)
```

### Invariants Verified

| Invariant | Status |
|-----------|--------|
| S1: Feature enabled → never clears NNN on failure | ✅ All failure paths return `nil` (ModeNoop) |
| S2: Feature disabled → `clearNominatedNode` on all failure paths | ✅ `failNominatingInfo()` returns `clearNominatedNode` when disabled |
| S3: Preemption path (`PostFilterResult.NominatingInfo`) unchanged | ✅ Lines 200–204 untouched |
| S4: `clearNominatedNode` sentinel preserved | ✅ Variable declaration unchanged at line 139 |
| S5: `nil` = ModeNoop (do not touch NNN) | ✅ Used correctly on enabled path |
| S6: `handleBindingCycleError` honours feature gate | ✅ Implemented at lines 400–404 |

### Preserved (Untouched) Code

- **Site C** (line 187): `return ScheduleResult{}, podInfo, ...` — `nominatingInfo` is already `nil` (ModeNoop), correct for both states.
- **Preemption path** (lines 200–204): `nominatingInfo` from `PostFilterResult.NominatingInfo` — unchanged.
- **`bindingCycle`** (lines 281–367): Already correctly implemented with feature gate check — unchanged.
- **`handleSchedulingFailure`**: Correctly handles both `nil` and `clearNominatedNode` — unchanged.
- **`updatePod`**: Correctly handles `nil` nominatingInfo via nil-receiver guard — unchanged.

### Test Coverage

No new tests were written. The existing `TestScheduleOne` table-driven tests in `schedule_one_test.go` already cover both `nominatedNodeNameForExpectationEnabled=true` and `=false` states for all the modified paths, including:
- Feature disabled → NNN not set
- Feature enabled + WaitOnPermit → NNN set
- Feature enabled + PreBindPreFlight error → binding cycle error path
- Feature enabled + PreBind error → binding cycle error path