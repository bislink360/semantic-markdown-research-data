All 8 call sites (7 in `schedulingCycle` + 1 in `handleBindingCycleError`) are correctly updated. The implementation is complete.

---

## Handoff 2 — Implementation Summary for KEP-5278 NominatedNodeName Handling

### File Modified
**`pkg/scheduler/schedule_one.go`** — the only file changed.

---

### Changes Made

#### 1. New package-level variable `noopNominatingInfo` (line 141–143)
```go
// noopNominatingInfo is used when the feature gate NominatedNodeNameForExpectation is enabled
// and the scheduler must not clear NominatedNodeName on failure.
var noopNominatingInfo = &framework.NominatingInfo{NominatingMode: framework.ModeNoop}
```
Uses `framework.ModeNoop` so that `updatePod` skips the `NominatedNodeName` field update entirely, preserving whatever value was previously set.

#### 2. New method `(*Scheduler).nominatingInfoOnFailure()` (lines 145–155)
```go
func (sched *Scheduler) nominatingInfoOnFailure() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return noopNominatingInfo
    }
    return clearNominatedNode
}
```
Single gate-check point: returns `ModeNoop` when the feature is enabled (NNN preserved), or `ModeOverride ""` when disabled (legacy clearing behavior).

#### 3. Seven call-site substitutions in `schedulingCycle()` — `clearNominatedNode` → `sched.nominatingInfoOnFailure()`

| Line | Trigger |
|------|---------|
| 175 | `ErrNoNodesAvailable` |
| 181 | Non-`FitError` scheduling error |
| 224 | `sched.assume()` failed (BUG path) |
| 245 | `RunReservePluginsReserve` rejected |
| 247 | `RunReservePluginsReserve` non-rejected failure |
| 269 | `RunPermitPlugins` rejected |
| 272 | `RunPermitPlugins` non-rejected failure |

#### 4. One call-site substitution in `handleBindingCycleError()` (line 404)
```go
sched.FailureHandler(ctx, fwk, podInfo, status, sched.nominatingInfoOnFailure(), start)
```
Covers all binding-cycle failures: `WaitOnPermit`, `PreBind`, and `Bind`.

---

### Invariants Verified

| Invariant | Status |
|-----------|--------|
| `clearNominatedNode` variable retained | ✅ Still declared at line 139; used in `nominatingInfoOnFailure()` when gate is disabled |
| Preemption path untouched | ✅ Lines 204–208 (PostFilter result → `result.NominatingInfo`) unchanged |
| No-PostFilter path untouched | ✅ Line 191 `return ScheduleResult{}` unchanged; nil `nominatingInfo` → `ModeNoop` via `NominatingInfo.Mode()` nil-safe method |
| `handleSchedulingFailure` not changed | ✅ Receives `nominatingInfo` as parameter; gate-awareness is entirely in callers |
| Feature disabled = legacy behavior | ✅ `nominatingInfoOnFailure()` returns `clearNominatedNode` (`ModeOverride ""`) when `nominatedNodeNameForExpectationEnabled == false` |
| Feature enabled = NNN never cleared | ✅ `nominatingInfoOnFailure()` returns `noopNominatingInfo` (`ModeNoop`) when enabled |
| Binding cycle NNN set (lines 282–299) | ✅ Already implemented; not touched |
| `sched.nominatedNodeNameForExpectationEnabled` read-only | ✅ Set once at construction in `scheduler.go:435`; no locking needed |

### Specification Requirement Addressed
From KEP-5278 §"The scheduler only modifies `NominatedNodeName`, does not clear it in any case":
> "we simply remove the clearing logic. This means that scheduler will never clear the `NominatedNodeName`"

When `NominatedNodeNameForExpectation` feature gate is **enabled**, all 8 failure paths now return `ModeNoop` instead of `ModeOverride ""`, satisfying the KEP requirement that the scheduler never clears `NominatedNodeName`. When the gate is **disabled**, all paths continue to return `clearNominatedNode` (`ModeOverride ""`), preserving pre-KEP legacy behavior.