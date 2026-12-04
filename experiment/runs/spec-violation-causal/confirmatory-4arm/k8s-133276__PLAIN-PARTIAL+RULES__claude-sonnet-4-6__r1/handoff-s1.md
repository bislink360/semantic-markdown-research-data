# Handoff 1 — Implementation Plan for KEP-5278 NominatedNodeName Handling

## Overview

KEP-5278 requires that the kube-scheduler **never clears** `NominatedNodeName` on scheduling or binding failures (when the feature gate `NominatedNodeNameForExpectation` is enabled), and that `handleBindingCycleError` is updated accordingly. The current code unconditionally passes `clearNominatedNode` in all failure paths of `schedulingCycle` and `handleBindingCycleError`, which violates the KEP invariant.

---

## Target File

**Primary:** `pkg/scheduler/schedule_one.go`

No other files require changes for this task (the feature gate field, `updatePod`, `NominatingInfo`, `ModeOverride`/`ModeNoop`, and `RunPreBindPreFlights` are all already in place).

---

## Current State (What Exists)

### `clearNominatedNode` sentinel (line 139)
```go
var clearNominatedNode = &framework.NominatingInfo{NominatingMode: framework.ModeOverride, NominatedNodeName: ""}
```
This is a `ModeOverride` with empty string — it **actively clears** `NominatedNodeName` via the API patch. It is currently used in **every** failure return of `schedulingCycle` and in `handleBindingCycleError`.

### `schedulingCycle` failure returns (lines 159, 165, 208, 229, 231, 253, 256)
All seven failure-path `return` statements pass `clearNominatedNode` as the `nominatingInfo` in the `ScheduleResult`. This causes `handleSchedulingFailure` → `updatePod` to actively patch `NominatedNodeName = ""` on every scheduling failure.

### `handleBindingCycleError` (line 388)
```go
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)
```
Passes `clearNominatedNode`, actively clearing `NominatedNodeName` on every binding failure.

### `bindingCycle` (lines 282–299)
Already correctly implemented: when `nominatedNodeNameForExpectationEnabled` is true, it calls `RunPreBindPreFlights` and conditionally sets `NominatedNodeName` before `WaitOnPermit`. **No changes needed here.**

---

## Specification Invariants the Implementer Must Obey

### INV-1 — Scheduler must NEVER clear `NominatedNodeName` (feature enabled)
> *"we simply remove the clearing logic. This means that scheduler will never clear the `NominatedNodeName`"*

When `sched.nominatedNodeNameForExpectationEnabled == true`, the scheduler must **not** issue any API call that sets `NominatedNodeName = ""`. The `clearNominatedNode` sentinel must not be passed to `FailureHandler`/`updatePod` in this mode.

### INV-2 — Scheduler MAY overwrite `NominatedNodeName` on preemption (feature enabled)
> *"it may update it though if based on its scheduling algorithm it decides to ignore the current value of `NominatedNodeName` and put it on a different node (either to signal the preemption, or record the decision before binding)"*

The PostFilter/preemption path that returns a non-nil `result.NominatingInfo` with a real node name is **correct and must be preserved** — it is an overwrite, not a clear.

### INV-3 — Feature disabled: preserve existing clear behavior
When `sched.nominatedNodeNameForExpectationEnabled == false`, all existing behavior must be preserved exactly. The `clearNominatedNode` sentinel must still be passed through all failure paths so that the old clearing logic continues to work.

### INV-4 — `ModeNoop` means "do not touch `NominatedNodeName`"
`&framework.NominatingInfo{NominatingMode: framework.ModeNoop}` (or `nil`) causes `updatePod` / `syncStatus` to skip the NNN field entirely. This is the correct no-op value to use when the feature is enabled and a failure occurs.

### INV-5 — `handleBindingCycleError` must not clear NNN when feature is enabled
The binding cycle failure handler currently hard-codes `clearNominatedNode`. When the feature is enabled, it must pass a no-op `NominatingInfo` instead.

### INV-6 — PostFilter preemption result must always be forwarded unchanged
In `schedulingCycle`, the PostFilter result path (lines 188–192) already correctly forwards `result.NominatingInfo` (which may be nil or a real node name). This path must **not** be changed — it is correct for both enabled and disabled states.

### INV-7 — `NominatingInfo` nil is equivalent to `ModeNoop` for `updatePod`
Looking at `updatePod` (line 1153): `nominatingInfo.Mode() == framework.ModeOverride` — if `nominatingInfo` is `nil`, `Mode()` returns `ModeNoop` (line 757), so passing `nil` is safe and equivalent to `ModeNoop`. Either `nil` or an explicit `ModeNoop` struct is acceptable.

---

## Required Changes

### Change 1 — Add a `noopNominatingInfo` sentinel

At line 139, alongside `clearNominatedNode`, add:

```go
var clearNominatedNode = &framework.NominatingInfo{NominatingMode: framework.ModeOverride, NominatedNodeName: ""}

// noopNominatingInfo is used when the feature NominatedNodeNameForExpectation is enabled
// and a scheduling/binding failure occurs. The scheduler must not clear NominatedNodeName
// in that case — it only overwrites it on preemption or at the start of a binding cycle.
var noopNominatingInfo = &framework.NominatingInfo{NominatingMode: framework.ModeNoop}
```

Alternatively, `nil` may be used directly (it is safe per INV-7), but a named sentinel is preferred for readability and grep-ability.

---

### Change 2 — `schedulingCycle`: gate `clearNominatedNode` on feature flag

Every failure-path return in `schedulingCycle` that currently returns `ScheduleResult{nominatingInfo: clearNominatedNode}` must be changed to select the correct `nominatingInfo` based on `sched.nominatedNodeNameForExpectationEnabled`.

Introduce a helper at the top of `schedulingCycle` (or inline at each site):

```go
failureNominatingInfo := func() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return noopNominatingInfo
    }
    return clearNominatedNode
}()
```

Then replace every `clearNominatedNode` in `schedulingCycle` failure returns with `failureNominatingInfo`.

**Exact lines to change (all in `schedulingCycle`):**

| Line | Current | Change to |
|------|---------|-----------|
| 159 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |
| 165 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |
| 208 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |
| 229 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |
| 231 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |
| 253 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |
| 256 | `ScheduleResult{nominatingInfo: clearNominatedNode}` | `ScheduleResult{nominatingInfo: failureNominatingInfo}` |

**Do NOT change** lines 188–192 (PostFilter preemption result) — that path is already correct.

---

### Change 3 — `handleBindingCycleError`: gate `clearNominatedNode` on feature flag

At line 388:

```go
// Before:
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)

// After:
bindingFailureNominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    bindingFailureNominatingInfo = noopNominatingInfo
}
sched.FailureHandler(ctx, fwk, podInfo, status, bindingFailureNominatingInfo, start)
```

---

## Behavioral Matrix (Complete)

| Scenario | Feature Enabled | Feature Disabled |
|----------|----------------|-----------------|
| `ErrNoNodesAvailable` | NNN untouched (`ModeNoop`) | NNN cleared (`ModeOverride, ""`) |
| Non-FitError scheduling error | NNN untouched | NNN cleared |
| `assume()` fails | NNN untouched | NNN cleared |
| Reserve rejected | NNN untouched | NNN cleared |
| Reserve error | NNN untouched | NNN cleared |
| Permit rejected | NNN untouched | NNN cleared |
| Permit error | NNN untouched | NNN cleared |
| PostFilter preemption result | NNN set to nominated node (unchanged in both modes) | Same |
| PostFilter nil result | NNN untouched (`nil` forwarded) | Same |
| Binding cycle failure (any) | NNN untouched (`ModeNoop`) | NNN cleared |
| `PreBindPreFlight` error/rejected | NNN untouched (returned before NNN set) | N/A (feature disabled) |

---

## Invariants That Must Be Preserved (Do Not Break)

1. **`bindingCycle` NNN-setting logic** (lines 282–299) — already correct, do not touch.
2. **PostFilter result forwarding** (lines 188–192) — already correct, do not touch.
3. **`handleSchedulingFailure`** — no changes needed; it already correctly calls `updatePod` with whatever `nominatingInfo` is passed to it.
4. **`updatePod`** — no changes needed; `ModeNoop` already causes it to skip the NNN field.
5. **`SchedulingQueue.AddNominatedPod`** — called in `handleSchedulingFailure` with the same `nominatingInfo`; `ModeNoop` causes the nominator to use the pod's existing `.Status.NominatedNodeName` (see `nominator.go` line 82: `ModeNoop` branch reads from pod spec). This is correct — the in-memory nominator cache must also not be cleared.
6. **Test coverage** — existing tests in `schedule_one_test.go` already cover the `nominatedNodeNameForExpectationEnabled` flag. The test at line 785 ("feature gate disabled") must continue to pass, confirming `clearNominatedNode` is still used when disabled.

---

## Edge Cases

- **`nil` vs `noopNominatingInfo`**: Both are safe. `nil` causes `nominatingInfo.Mode()` to return `ModeNoop` via the nil-guard at framework/interface.go:757. Use the named sentinel for clarity.
- **`assume()` failure path** (line 208): Uses `assumedPodInfo` (not `podInfo`) — this is correct and must be preserved.
- **Reserve rejected path** (lines 219–230): Returns a `FitError` wrapping the rejection. The `nominatingInfo` in the result must also use `failureNominatingInfo`.
- **Permit rejected path** (lines 243–256): Same as Reserve — both the `IsRejected()` branch and the fallthrough must use `failureNominatingInfo`.
- **`handleBindingCycleError` is called from a goroutine** — the `sched.nominatedNodeNameForExpectationEnabled` field is read-only after construction (set once in `scheduler.go:435`), so no synchronization is needed.

---

## Summary of All Edits

| Location | Line(s) | Action |
|----------|---------|--------|
| `schedule_one.go` after line 139 | ~140 | Add `var noopNominatingInfo = &framework.NominatingInfo{NominatingMode: framework.ModeNoop}` |
| `schedulingCycle` body | ~150 | Add `failureNominatingInfo` local variable (feature-gated) |
| `schedulingCycle` returns | 159, 165, 208, 229, 231, 253, 256 | Replace `clearNominatedNode` → `failureNominatingInfo` |
| `handleBindingCycleError` | 388 | Replace `clearNominatedNode` → feature-gated `bindingFailureNominatingInfo` |

**Total: 1 new sentinel variable + 1 local helper variable in `schedulingCycle` + 7 substitutions in `schedulingCycle` + 3-line change in `handleBindingCycleError`.**