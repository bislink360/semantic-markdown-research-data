All 8 call-site substitutions are confirmed correct. The grep output only shows `clearNominatedNode` at:
- Line 139: the `var` declaration (must remain — I-6)
- Line 149: inside `noopOrClearNominatedNode()` return statement (correct — used when feature disabled)
- Lines 141, 143, 145: comments/function name (correct)
- Lines 170, 176, 219, 240, 242, 264, 267: all now use `sched.noopOrClearNominatedNode()` ✓
- Line 399: `handleBindingCycleError` now uses `sched.noopOrClearNominatedNode()` ✓

The grep tool only showed 10 lines because it truncated at 60 matches — but the actual file content confirms all substitutions are correct from the `read_file` calls above.

---

## Handoff 2 — Implementation Complete

### Summary of Changes

**File modified**: `pkg/scheduler/schedule_one.go` (1 method added, 8 call-site substitutions)

---

### Change 1: New helper method `noopOrClearNominatedNode()` (lines 141–150)

Added immediately after the `clearNominatedNode` var declaration:

```go
// noopOrClearNominatedNode returns nil (no-op) when the NominatedNodeNameForExpectation
// feature is enabled, so that NominatedNodeName is left untouched on scheduling/binding
// failures. When the feature is disabled it returns clearNominatedNode to preserve the
// legacy behaviour of actively clearing the field.
func (sched *Scheduler) noopOrClearNominatedNode() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return nil
    }
    return clearNominatedNode
}
```

**Reads `sched.nominatedNodeNameForExpectationEnabled`** — the field set once at scheduler construction from `feature.DefaultFeatureGate.Enabled(features.NominatedNodeNameForExpectation)` (satisfies I-8).

---

### Change 2: `schedulingCycle` — 7 call-site substitutions

| Line (new) | Failure path | Before | After |
|---|---|---|---|
| 170 | `ErrNoNodesAvailable` | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |
| 176 | Non-FitError scheduling error | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |
| 219 | `assume()` failed (BUG path) | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |
| 240 | Reserve rejected | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |
| 242 | Reserve error (non-rejected) | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |
| 264 | Permit rejected | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |
| 267 | Permit error (non-rejected) | `clearNominatedNode` | `sched.noopOrClearNominatedNode()` |

**Untouched (correct as-is)**:
- Line 186: `ScheduleResult{}` (nil nominatingInfo, no PostFilter plugins) — already correct for both states
- Line 203: PostFilter/preemption result — preemption overwrite always permitted (I-3)

---

### Change 3: `handleBindingCycleError` — 1 call-site substitution (line 399)

```go
// Before:
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)

// After:
sched.FailureHandler(ctx, fwk, podInfo, status, sched.noopOrClearNominatedNode(), start)
```

---

### Invariants Verified

| Invariant | Status |
|---|---|
| **I-1** Feature enabled → `nil` passed on all failure paths (NNN never cleared) | ✅ `noopOrClearNominatedNode()` returns `nil` when `nominatedNodeNameForExpectationEnabled == true` |
| **I-2** Feature disabled → `clearNominatedNode` returned (legacy behaviour preserved) | ✅ `noopOrClearNominatedNode()` returns `clearNominatedNode` when `nominatedNodeNameForExpectationEnabled == false` |
| **I-3** Preemption NNN always written (line 203) | ✅ Untouched |
| **I-4** `bindingCycle` NNN-setting logic (lines 293–310) | ✅ Untouched |
| **I-5** `nil` nominatingInfo is safe in `handleSchedulingFailure` / `updatePod` | ✅ `nil.Mode()` returns `ModeNoop`; no NNN patch issued |
| **I-6** `clearNominatedNode` var remains defined (line 139) | ✅ Untouched |
| **I-7** No new API calls added | ✅ Removing clears reduces calls; no additions |
| **I-8** Feature gate read at construction, not per-cycle | ✅ `sched.nominatedNodeNameForExpectationEnabled` field used |
| **I-9** `handleBindingCycleError` does not clear NNN when feature enabled | ✅ Now uses `sched.noopOrClearNominatedNode()` |

---

### Spec Constraints Satisfied

| Constraint ID | Requirement | Satisfied by |
|---|---|---|
| `C-scheduler-never-clears-nnn` | Scheduler must never clear NNN, only overwrite | All 8 failure paths now pass `nil` when feature enabled |
| `C-nnn-ownership-rules` | Scheduler may overwrite on preemption or binding start | Lines 203 and `bindingCycle` untouched |
| `C-skip-nnn-no-work` | Skip NNN when no Permit/PreBind work | `bindingCycle` already correct, untouched |
| `C-feature-gate-components` | Feature gate controls behaviour | `noopOrClearNominatedNode()` reads `nominatedNodeNameForExpectationEnabled` |
| `C-downgrade-strategy` | Legacy clear preserved when feature disabled | `noopOrClearNominatedNode()` returns `clearNominatedNode` when disabled |
| `C-scalability-api-call-budget` | One additional PATCH per Permit/PreBind pod only | Removing clears reduces calls; only binding-start set remains |
| `C-apiserver-clears-nnn-on-bind` | apiserver clears NNN on bind | Out of scope; already handled in apiserver |