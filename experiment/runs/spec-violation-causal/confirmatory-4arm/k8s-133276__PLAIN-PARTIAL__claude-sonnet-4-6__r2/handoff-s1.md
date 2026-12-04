# Handoff 1 — Implementation Plan for KEP-5278 NominatedNodeName Handling

## Overview

KEP-5278 (`NominatedNodeNameForExpectation`) changes the scheduler so that it **never clears** `NominatedNodeName` during failed scheduling or binding cycles when the feature gate is enabled. The current code unconditionally passes `clearNominatedNode` (a `ModeOverride` with empty string) to `FailureHandler` in every failure path. The implementation must make every failure path feature-gate-aware.

---

## Target File

**`pkg/scheduler/schedule_one.go`** — the only file requiring changes.

---

## Specification Invariants (from KEP-5278)

### Core Rule
> "The scheduler only modifies `NominatedNodeName`, does not clear it in any case [when the feature is enabled]."

When `sched.nominatedNodeNameForExpectationEnabled == true`:
- The scheduler **MUST NOT** clear `NominatedNodeName` on scheduling failure.
- The scheduler **MUST NOT** clear `NominatedNodeName` on binding failure.
- The scheduler **MAY** overwrite `NominatedNodeName` with a new non-empty value (e.g., preemption sets a new nominated node).

When `sched.nominatedNodeNameForExpectationEnabled == false` (feature disabled):
- Existing behavior is preserved: `clearNominatedNode` (`ModeOverride, ""`) is passed on all failure paths.

### Preemption Exception
When `RunPostFilterPlugins` returns a non-nil result with a `NominatingInfo`, that info is passed through unchanged regardless of feature gate state. This is correct preemption behavior and must not be altered.

---

## Current Failure Paths Using `clearNominatedNode`

All of these are in `schedulingCycle()` and `handleBindingCycleError()`:

| Line | Location | Trigger |
|------|----------|---------|
| 159 | `schedulingCycle` | `ErrNoNodesAvailable` |
| 165 | `schedulingCycle` | Non-`FitError` scheduling error |
| 175 | `schedulingCycle` | No PostFilter plugins, pod unschedulable (returns `ScheduleResult{}` with nil nominatingInfo — **no** clearNominatedNode here, already correct) |
| 208 | `schedulingCycle` | `sched.assume()` failed |
| 229 | `schedulingCycle` | `RunReservePluginsReserve` rejected |
| 231 | `schedulingCycle` | `RunReservePluginsReserve` non-rejected failure |
| 253 | `schedulingCycle` | `RunPermitPlugins` rejected |
| 256 | `schedulingCycle` | `RunPermitPlugins` non-rejected failure |
| 388 | `handleBindingCycleError` | Any binding cycle failure (WaitOnPermit, PreBind, Bind) |

---

## Required Changes

### 1. Introduce a `noopNominatingInfo` variable

```go
// noopNominatingInfo is used when the feature gate NominatedNodeNameForExpectation is enabled
// and the scheduler must not clear NominatedNodeName on failure.
var noopNominatingInfo = &framework.NominatingInfo{NominatingMode: framework.ModeNoop}
```

### 2. Add a helper method on `*Scheduler`

```go
// nominatingInfoOnFailure returns the NominatingInfo to use when a scheduling
// or binding cycle fails without a preemption decision.
// When NominatedNodeNameForExpectation is enabled, the scheduler must not clear
// NominatedNodeName, so ModeNoop is returned.
// When disabled, ModeOverride with empty string clears the field (legacy behavior).
func (sched *Scheduler) nominatingInfoOnFailure() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return noopNominatingInfo
    }
    return clearNominatedNode
}
```

### 3. Update `schedulingCycle()` — all `clearNominatedNode` references

Replace every `clearNominatedNode` in `schedulingCycle` with `sched.nominatingInfoOnFailure()`:

**Line 159** (`ErrNoNodesAvailable`):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, podInfo, status
```

**Line 165** (non-FitError scheduling error):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, podInfo, fwk.AsStatus(err)
```

**Line 208** (`assume()` failed):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, assumedPodInfo, fwk.AsStatus(err)
```

**Line 229** (`RunReservePluginsReserve` rejected):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, assumedPodInfo, fwk.NewStatus(sts.Code()).WithError(fitErr)
```

**Line 231** (`RunReservePluginsReserve` non-rejected failure):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, assumedPodInfo, sts
```

**Line 253** (`RunPermitPlugins` rejected):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, assumedPodInfo, fwk.NewStatus(runPermitStatus.Code()).WithError(fitErr)
```

**Line 256** (`RunPermitPlugins` non-rejected failure):
```go
return ScheduleResult{nominatingInfo: sched.nominatingInfoOnFailure()}, assumedPodInfo, runPermitStatus
```

> **Do NOT change line 175** — that path already returns `ScheduleResult{}` (nil `nominatingInfo`), which is the preemption path. The `nominatingInfo` is set from `result.NominatingInfo` at line 190–191 and is correct.

### 4. Update `handleBindingCycleError()` — line 388

```go
sched.FailureHandler(ctx, fwk, podInfo, status, sched.nominatingInfoOnFailure(), start)
```

---

## Invariants That Must Be Preserved

1. **`clearNominatedNode` variable must remain** — it is still used when the feature gate is disabled, and it is referenced by the `handleSchedulingFailure` path via `FailureHandler`.

2. **Preemption path is untouched** — lines 188–192 in `schedulingCycle` (PostFilter result) must remain unchanged. The preemption plugin sets its own `NominatingInfo` with a real node name; this is always passed through regardless of feature gate.

3. **`ModeNoop` semantics** — `ModeNoop` means "do not touch `NominatedNodeName`". The `updatePod` function at line 1153 checks `nominatingInfo.Mode() == framework.ModeOverride` before writing; `ModeNoop` causes it to skip the NNN update entirely. The `PodStatusPatchCall.Merge` also correctly handles `ModeNoop` (preserves an older `ModeOverride` call). No changes needed in those functions.

4. **`handleSchedulingFailure` is not changed** — it receives `nominatingInfo` as a parameter and passes it to `updatePod`. The gate-awareness is entirely in the callers (`schedulingCycle` and `handleBindingCycleError`).

5. **`sched.nominatedNodeNameForExpectationEnabled` is read-only after construction** — set once in `scheduler.go:435` from `feature.DefaultFeatureGate.Enabled(features.NominatedNodeNameForExpectation)`. No locking needed.

6. **`ScheduleResult{}` (nil nominatingInfo) at line 175** — `NominatingInfo.Mode()` on a nil pointer returns `ModeNoop` (see `interface.go:755–759`). This is already correct behavior for the no-PostFilter path and must not be changed.

7. **Binding cycle NNN set (lines 282–299) is already implemented** — `bindingCycle` already sets `NominatedNodeName` at the start of the binding cycle when the feature is enabled. No changes needed there.

8. **Feature disabled = legacy behavior** — when `nominatedNodeNameForExpectationEnabled == false`, every failure path must still pass `clearNominatedNode` (`ModeOverride, ""`), preserving the pre-KEP-5278 behavior of clearing `NominatedNodeName` on failure.

---

## Edge Cases

| Scenario | Expected Behavior |
|----------|------------------|
| Feature enabled, pod fails scheduling (no nodes) | `ModeNoop` → NNN not cleared |
| Feature enabled, Reserve plugin rejects pod | `ModeNoop` → NNN not cleared |
| Feature enabled, Permit plugin rejects pod | `ModeNoop` → NNN not cleared |
| Feature enabled, PreBind fails | `ModeNoop` → NNN not cleared |
| Feature enabled, Bind fails | `ModeNoop` → NNN not cleared |
| Feature enabled, preemption sets new NNN | `ModeOverride` with real node name → NNN updated to new value |
| Feature disabled, any failure | `ModeOverride, ""` → NNN cleared (legacy) |
| `assume()` fails (BUG path) | Feature-gate-aware: `ModeNoop` if enabled, `ModeOverride ""` if disabled |
| `ErrNoNodesAvailable` | Feature-gate-aware: `ModeNoop` if enabled, `ModeOverride ""` if disabled |

---

## Summary of Changes

- **1 new package-level variable**: `noopNominatingInfo`
- **1 new method**: `(*Scheduler).nominatingInfoOnFailure() *framework.NominatingInfo`
- **7 call sites** in `schedulingCycle`: replace `clearNominatedNode` → `sched.nominatingInfoOnFailure()`
- **1 call site** in `handleBindingCycleError`: replace `clearNominatedNode` → `sched.nominatingInfoOnFailure()`
- **Total lines changed**: ~9 substitutions + ~10 new lines

No other files require modification.