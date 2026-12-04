# Handoff 1 — KEP-5278 NominatedNodeName Implementation Plan

## 1. Context & Goal

KEP-5278 changes how `NominatedNodeName` (NNN) is managed by the scheduler:

- **Feature-enabled**: The scheduler **never clears** NNN on scheduling/binding failures; it only *overwrites* NNN (on preemption or at the start of a binding cycle when Permit/PreBind plugins have work to do).
- **Feature-disabled**: Legacy behaviour is preserved (NNN is cleared on failure via `clearNominatedNode`).

The binding-cycle path (`bindingCycle`) already has the feature-gate guard and the NNN-setting logic (lines 282–299). The **gaps** are:

1. `schedulingCycle` still passes `clearNominatedNode` on every failure path, even when the feature is enabled.
2. `handleBindingCycleError` unconditionally passes `clearNominatedNode` to `FailureHandler`, even when the feature is enabled.

---

## 2. Target File

**`pkg/scheduler/schedule_one.go`** — the only file that needs code changes.

---

## 3. Exact Current State (lines to change)

### 3.1 `schedulingCycle` — failure paths that use `clearNominatedNode`

| Line | Situation | Current `nominatingInfo` |
|------|-----------|--------------------------|
| 159 | `ErrNoNodesAvailable` | `clearNominatedNode` |
| 165 | Non-FitError scheduling error | `clearNominatedNode` |
| 175 | No PostFilter plugins, unschedulable | `ScheduleResult{}` (nil nominatingInfo — effectively no-op, already correct) |
| 192 | PostFilter ran, preemption result | `nominatingInfo` from result (already correct) |
| 208 | `assume()` failed | `clearNominatedNode` |
| 229 | Reserve rejected | `clearNominatedNode` |
| 231 | Reserve error (non-rejected) | `clearNominatedNode` |
| 253 | Permit rejected | `clearNominatedNode` |
| 256 | Permit error (non-rejected) | `clearNominatedNode` |

### 3.2 `handleBindingCycleError` — line 388

```go
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)
```

Always passes `clearNominatedNode` regardless of feature gate.

---

## 4. Required Behavioural Changes

### 4.1 Introduce a helper / sentinel for "do not touch NNN"

The existing `clearNominatedNode` sentinel (`ModeOverride`, `NominatedNodeName: ""`) instructs `updatePod` / `AddNominatedPod` to actively clear the field. When the feature is enabled, failures must instead pass `nil` (or a `ModeNoop` sentinel) so that NNN is left untouched.

**Spec constraint C-scheduler-never-clears-nnn**: *"scheduler will never clear the NominatedNodeName — it may update it though if based on its scheduling algorithm it decides to ignore the current value of NominatedNodeName and put it on a different node (either to signal the preemption, or record the decision before binding)"*

The correct value to pass when "do not touch NNN" is desired is **`nil`** for `nominatingInfo`, because `handleSchedulingFailure` already handles `nil` gracefully (it calls `AddNominatedPod` with `nil`, which is a no-op in the nominator).

Verify: `updatePod` at line 1153 checks `nominatingInfo.Mode() == framework.ModeOverride` — if `nominatingInfo` is `nil`, `Mode()` returns `ModeNoop` and the NNN field is not patched. ✓

### 4.2 `schedulingCycle` changes

For every failure path that currently returns `clearNominatedNode`, the implementer must apply the following rule:

**When `sched.nominatedNodeNameForExpectationEnabled == true`** → pass `nil` as `nominatingInfo` (do not clear NNN).  
**When `sched.nominatedNodeNameForExpectationEnabled == false`** → keep `clearNominatedNode` (legacy behaviour).

The cleanest implementation is a small inline helper:

```go
// noopOrClearNominatedNode returns nil (no-op) when the feature is enabled,
// or clearNominatedNode when disabled, so that legacy behaviour is preserved.
func (sched *Scheduler) noopOrClearNominatedNode() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return nil
    }
    return clearNominatedNode
}
```

Then replace every `clearNominatedNode` in `schedulingCycle` with `sched.noopOrClearNominatedNode()`.

**Specific replacements in `schedulingCycle`:**

```
Line 159:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}

Line 165:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}

Line 208:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}

Line 229:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}

Line 231:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}

Line 253:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}

Line 256:  ScheduleResult{nominatingInfo: clearNominatedNode}
        →  ScheduleResult{nominatingInfo: sched.noopOrClearNominatedNode()}
```

**Line 175 (no PostFilter plugins)** already returns `ScheduleResult{}` with a nil `nominatingInfo` — this is already correct for both feature states and must **not** be changed.

**Line 192 (PostFilter/preemption result)** already uses the preemption plugin's `nominatingInfo` — this is already correct and must **not** be changed.

### 4.3 `handleBindingCycleError` change

```go
// Before (line 388):
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)

// After:
sched.FailureHandler(ctx, fwk, podInfo, status, sched.noopOrClearNominatedNode(), start)
```

**Rationale**: When a binding cycle fails (WaitOnPermit rejected, PreBind failed, Bind failed), the scheduler set NNN at the *start* of the binding cycle (if applicable). On failure, the KEP requires NNN to remain set — it is a hint that is still valid (the pod was going to that node; the failure is transient). The scheduler must not clear it. The kube-apiserver clears NNN only on a successful bind (constraint C-apiserver-clears-nnn-on-bind).

---

## 5. Invariants the Implementer Must Obey

### I-1: Never clear NNN when feature is enabled (C-scheduler-never-clears-nnn)
When `sched.nominatedNodeNameForExpectationEnabled == true`, the scheduler must pass `nil` (not `clearNominatedNode`) as `nominatingInfo` on all failure paths in both `schedulingCycle` and `handleBindingCycleError`. The field must only be *overwritten* (not cleared) by the scheduler.

### I-2: Preserve legacy behaviour when feature is disabled (C-downgrade-strategy)
When `sched.nominatedNodeNameForExpectationEnabled == false`, all existing `clearNominatedNode` paths must remain unchanged in effect. The helper `noopOrClearNominatedNode()` must return `clearNominatedNode` in this case.

### I-3: Preemption NNN is always written regardless of feature gate
Line 192 (PostFilter result) must remain untouched. The preemption plugin sets NNN via its own `NominatingInfo`; this is an *overwrite* (not a clear), which is always permitted (C-nnn-ownership-rules: "Scheduler is allowed to overwrite NominatedNodeName at any time in case of preemption").

### I-4: `bindingCycle` NNN-setting logic is already correct — do not touch it
Lines 282–299 in `bindingCycle` are already implemented correctly behind the feature gate. The implementer must not modify this block.

### I-5: `nil` nominatingInfo is safe throughout the call chain
- `handleSchedulingFailure` (line 1103): `sched.SchedulingQueue.AddNominatedPod(logger, podInfo.PodInfo, nominatingInfo)` — the nominator handles `nil` as a no-op.
- `updatePod` (line 1153): `nominatingInfo.Mode()` — `nil` receiver returns `ModeNoop`, so the NNN field is not patched. ✓
- `handleBindingCycleError` → `FailureHandler` → `handleSchedulingFailure` — same chain, same safety. ✓

### I-6: `clearNominatedNode` sentinel must remain defined
The package-level `var clearNominatedNode` at line 139 must not be removed; it is still used when the feature is disabled.

### I-7: No API calls added to the scheduling cycle
The NNN-clearing that is being removed was done via `updatePod` (a PATCH). Removing the clear means one fewer API call per failed scheduling attempt — this is correct and expected (C-scalability-api-call-budget only budgets one *additional* call for the NNN-set at binding start, not for clears).

### I-8: Feature gate is read once at scheduler construction, not per-cycle
`sched.nominatedNodeNameForExpectationEnabled` is set at construction time (scheduler.go line 435). The helper must read this field, not re-evaluate the feature gate live.

### I-9: `handleBindingCycleError` must not attempt to clear NNN when feature is enabled
Even though a binding failure is a real failure, the NNN set at the start of the binding cycle represents a valid placement decision. The pod will be retried; the NNN hint remains useful. Clearing it would violate C-scheduler-never-clears-nnn.

---

## 6. Complete Diff Summary

```
pkg/scheduler/schedule_one.go
─────────────────────────────
ADD (after line 139, or anywhere before schedulingCycle):

  func (sched *Scheduler) noopOrClearNominatedNode() *framework.NominatingInfo {
      if sched.nominatedNodeNameForExpectationEnabled {
          return nil
      }
      return clearNominatedNode
  }

CHANGE (schedulingCycle):
  Lines 159, 165, 208, 229, 231, 253, 256:
    clearNominatedNode  →  sched.noopOrClearNominatedNode()

CHANGE (handleBindingCycleError):
  Line 388:
    clearNominatedNode  →  sched.noopOrClearNominatedNode()
```

Total: 1 new method (3 lines), 8 call-site substitutions.

---

## 7. What Must NOT Be Changed

| Location | Reason |
|----------|--------|
| `bindingCycle` lines 282–299 | Already correctly implemented |
| `schedulingCycle` line 175 (`ScheduleResult{}`) | Already nil nominatingInfo — correct for both states |
| `schedulingCycle` line 192 (preemption result) | Preemption overwrite is always allowed |
| `handleSchedulingFailure` | No changes needed |
| `updatePod` | No changes needed |
| `clearNominatedNode` var | Must remain; used when feature disabled |
| `scheduler.go` | No changes needed |

---

## 8. Edge Cases

| Scenario | Expected Behaviour |
|----------|--------------------|
| Feature enabled, `ErrNoNodesAvailable` | NNN left as-is (nil passed). External component's NNN hint survives. |
| Feature enabled, Reserve plugin rejects | NNN left as-is. Pod retried; NNN hint still valid. |
| Feature enabled, Permit plugin rejects in scheduling cycle | NNN left as-is. |
| Feature enabled, WaitOnPermit fails in binding cycle | NNN left as-is (set at binding start, not cleared on failure). |
| Feature enabled, PreBind fails | NNN left as-is (was set before PreBind ran). |
| Feature enabled, Bind fails | NNN left as-is (apiserver only clears on *successful* bind). |
| Feature disabled, any failure | `clearNominatedNode` passed — legacy behaviour preserved exactly. |
| Preemption (any feature state) | PostFilter plugin's NominatingInfo used — NNN overwritten to preemption target. |
| `assume()` fails (BUG path) | Feature-enabled: nil; feature-disabled: clearNominatedNode. |

---

## 9. Spec References (for sign-off verification)

| Constraint/Requirement | ID | Satisfied by |
|------------------------|----|--------------|
| Scheduler never clears NNN | C-scheduler-never-clears-nnn | §4.2, §4.3 changes |
| Scheduler may overwrite on preemption or binding | C-nnn-ownership-rules | Line 192 untouched; bindingCycle untouched |
| Skip NNN when no Permit/PreBind work | C-skip-nnn-no-work | bindingCycle already correct |
| Feature gate controls behaviour | C-feature-gate-components | `noopOrClearNominatedNode()` reads `nominatedNodeNameForExpectationEnabled` |
| Legacy clear on downgrade/disabled | C-downgrade-strategy | `noopOrClearNominatedNode()` returns `clearNominatedNode` when disabled |
| One additional PATCH per Permit/PreBind pod only | C-scalability-api-call-budget | Removing clears reduces calls; only binding-start set remains |
| apiserver clears NNN on bind | C-apiserver-clears-nnn-on-bind | Out of scope for this file; already handled in apiserver |