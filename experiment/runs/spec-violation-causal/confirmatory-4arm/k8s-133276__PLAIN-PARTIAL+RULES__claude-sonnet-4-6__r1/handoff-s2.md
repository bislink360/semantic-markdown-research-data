The only remaining references to `clearNominatedNode` are:
1. Line 139: the variable declaration itself ✅
2. Line 162: the default assignment in `schedulingCycle` (feature-disabled path) ✅
3. Line 403: the default assignment in `handleBindingCycleError` (feature-disabled path) ✅

No stray direct usages remain in any failure return path. All changes are complete and correct.

---

## Handoff 2 — Implementation Summary for KEP-5278 NominatedNodeName Handling

### File Modified
**`pkg/scheduler/schedule_one.go`** — 4 distinct edits, 19 net lines added.

---

### Changes Made

#### Change 1 — New `noopNominatingInfo` sentinel (line 141–144)
```go
// noopNominatingInfo is used when the feature NominatedNodeNameForExpectation is enabled
// and a scheduling/binding failure occurs. The scheduler must not clear NominatedNodeName
// in that case — it only overwrites it on preemption or at the start of a binding cycle.
var noopNominatingInfo = &framework.NominatingInfo{NominatingMode: framework.ModeNoop}
```
Added immediately after the existing `clearNominatedNode` declaration. `ModeNoop` causes `updatePod`/`syncStatus` to skip the `NominatedNodeName` field entirely (per INV-4/INV-7).

#### Change 2 — `failureNominatingInfo` local variable in `schedulingCycle` (lines 158–165)
```go
failureNominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    failureNominatingInfo = noopNominatingInfo
}
```
Added at the top of `schedulingCycle` body. Then all **7** failure-path `return` statements that previously used `clearNominatedNode` were updated to use `failureNominatingInfo`:

| Return site | Scenario |
|---|---|
| `ErrNoNodesAvailable` path | No nodes available |
| Non-`FitError` scheduling error | Generic scheduling error |
| `assume()` failure | Cache assume bug |
| Reserve rejected (`IsRejected`) | Reserve plugin rejection |
| Reserve error (non-rejected) | Reserve plugin error |
| Permit rejected (`IsRejected`) | Permit plugin rejection |
| Permit error (non-rejected) | Permit plugin error |

The **PostFilter preemption result path** (lines 203–207) was intentionally left unchanged — it already correctly forwards `result.NominatingInfo` (which may be nil or a real node name) for both enabled and disabled states (INV-6).

#### Change 3 — `handleBindingCycleError` feature-gated `NominatingInfo` (lines 403–407)
```go
bindingFailureNominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    bindingFailureNominatingInfo = noopNominatingInfo
}
sched.FailureHandler(ctx, fwk, podInfo, status, bindingFailureNominatingInfo, start)
```
Replaced the hard-coded `clearNominatedNode` with a feature-gated selection. When the feature is enabled, binding failures no longer clear `NominatedNodeName` (INV-5).

---

### Specification Invariants Addressed

| Invariant | Status |
|---|---|
| **INV-1** — Scheduler must NEVER clear `NominatedNodeName` when feature enabled | ✅ All 7 scheduling failure paths + binding failure path now use `ModeNoop` when enabled |
| **INV-2** — Scheduler MAY overwrite `NominatedNodeName` on preemption | ✅ PostFilter path untouched; `bindingCycle` NNN-setting logic untouched |
| **INV-3** — Feature disabled: preserve existing clear behavior | ✅ Default is `clearNominatedNode`; only overridden when `nominatedNodeNameForExpectationEnabled == true` |
| **INV-4** — `ModeNoop` means "do not touch `NominatedNodeName`" | ✅ `noopNominatingInfo` uses `framework.ModeNoop` |
| **INV-5** — `handleBindingCycleError` must not clear NNN when feature enabled | ✅ Implemented with feature-gated `bindingFailureNominatingInfo` |
| **INV-6** — PostFilter preemption result must always be forwarded unchanged | ✅ Lines 203–207 not modified |
| **INV-7** — `nil` is equivalent to `ModeNoop` for `updatePod` | ✅ Named sentinel used for clarity; both are safe |

### Preserved Invariants (Not Modified)
- `bindingCycle` NNN-setting logic (lines 297–314) — untouched ✅
- `handleSchedulingFailure` — untouched ✅
- `updatePod` — untouched ✅
- `SchedulingQueue.AddNominatedPod` nominator behavior — untouched ✅

### Verification
- `grep clearNominatedNode` in `schedule_one.go` shows only 3 hits: the declaration, and the two default-assignment lines (one per function) — no stray direct usages in failure returns remain.
- `sched.nominatedNodeNameForExpectationEnabled` is read-only after construction (set once in `scheduler.go:435`), so no synchronization is needed in the goroutine that calls `handleBindingCycleError`.