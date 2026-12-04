This is the preemption package's `clearNominatedNodeName` function — it clears NNN for *lower-priority pods that were previously nominated to a node being preempted*. This is a different operation from the scheduler clearing its own pod's NNN on failure. Per `C-nnn-ownership-rules`, the scheduler is allowed to overwrite NNN during preemption, so this is correct and out of scope for the KEP changes.

The implementation is fully correct. No repairs are needed. Here is the final verification report:

---

## Final Verification Report — KEP-5278 NominatedNodeName Handling

### Audit Scope
`pkg/scheduler/schedule_one.go` — `schedulingCycle`, `bindingCycle`, `handleBindingCycleError`, and the new `noopOrClearNominatedNode()` helper.

---

### Implementation Verified ✅

#### Change 1: `noopOrClearNominatedNode()` helper (lines 141–150)

```go
func (sched *Scheduler) noopOrClearNominatedNode() *framework.NominatingInfo {
    if sched.nominatedNodeNameForExpectationEnabled {
        return nil
    }
    return clearNominatedNode
}
```

- **Feature enabled** → returns `nil` → `nominatingInfo.Mode()` returns `ModeNoop` (nil-safe via pointer receiver check at `interface.go:756`) → no NNN patch issued → **C-scheduler-never-clears-nnn ✅**
- **Feature disabled** → returns `clearNominatedNode` → legacy clear behaviour preserved → **C-downgrade-strategy ✅**
- Reads `sched.nominatedNodeNameForExpectationEnabled` (set once at construction from `feature.DefaultFeatureGate.Enabled(features.NominatedNodeNameForExpectation)`) → **C-feature-gate-components ✅**, **I-8 ✅**

#### Change 2: `schedulingCycle` — 7 call-site substitutions

| Line | Failure path | Status |
|------|-------------|--------|
| 170 | `ErrNoNodesAvailable` | `sched.noopOrClearNominatedNode()` ✅ |
| 176 | Non-FitError scheduling error | `sched.noopOrClearNominatedNode()` ✅ |
| 219 | `assume()` failed (BUG path) | `sched.noopOrClearNominatedNode()` ✅ |
| 240 | Reserve rejected | `sched.noopOrClearNominatedNode()` ✅ |
| 242 | Reserve error (non-rejected) | `sched.noopOrClearNominatedNode()` ✅ |
| 264 | Permit rejected | `sched.noopOrClearNominatedNode()` ✅ |
| 267 | Permit error (non-rejected) | `sched.noopOrClearNominatedNode()` ✅ |

**Correctly untouched:**
- Line 186: `ScheduleResult{}` (nil nominatingInfo, no PostFilter plugins) — already a no-op for NNN ✅
- Line 203: PostFilter/preemption result — preemption NNN overwrite always permitted per `C-nnn-ownership-rules` ✅

#### Change 3: `handleBindingCycleError` — 1 call-site substitution (line 399)

```go
sched.FailureHandler(ctx, fwk, podInfo, status, sched.noopOrClearNominatedNode(), start)
```
✅ Binding failure no longer clears NNN when feature is enabled.

#### `bindingCycle` NNN-setting logic (lines 293–311) — Untouched ✅

The `bindingCycle` correctly sets NNN before `WaitOnPermit`/`PreBind` only when `nominatedNodeNameForExpectationEnabled` is true and at least one Permit or PreBind plugin has work to do (`C-skip-nnn-no-work`, `R-scheduler-sets-nnn-before-binding`).

---

### Nil-Safety Verified ✅

`(*NominatingInfo).Mode()` has an explicit nil-receiver guard returning `ModeNoop` (`interface.go:755–759`). Both `updatePod` (line 1164) and `syncStatus` in the APICacher path (pod_status_patch.go:74) call `.Mode()` before any field access, so passing `nil` as `nominatingInfo` is safe and results in no NNN patch being issued.

---

### Invariant Checklist

| Invariant | Requirement | Status |
|-----------|-------------|--------|
| **I-1** | Feature enabled → `nil` on all failure paths (NNN never cleared) | ✅ |
| **I-2** | Feature disabled → `clearNominatedNode` (legacy behaviour) | ✅ |
| **I-3** | Preemption NNN always written (line 203) | ✅ Untouched |
| **I-4** | `bindingCycle` NNN-setting logic (lines 293–311) | ✅ Untouched |
| **I-5** | `nil` nominatingInfo is safe in `handleSchedulingFailure`/`updatePod` | ✅ nil-safe `Mode()` |
| **I-6** | `clearNominatedNode` var remains defined (line 139) | ✅ Untouched |
| **I-7** | No new API calls added | ✅ Removing clears reduces calls |
| **I-8** | Feature gate read at construction, not per-cycle | ✅ `sched.nominatedNodeNameForExpectationEnabled` |
| **I-9** | `handleBindingCycleError` does not clear NNN when feature enabled | ✅ Line 399 |

---

### Spec Constraint Checklist

| Constraint | Status |
|-----------|--------|
| `C-scheduler-never-clears-nnn` — Scheduler must never clear NNN | ✅ All 8 failure paths pass `nil` when feature enabled |
| `C-nnn-ownership-rules` — Overwrite permitted on preemption/binding | ✅ Lines 203 and 293–311 untouched |
| `C-skip-nnn-no-work` — Skip NNN when no Permit/PreBind work | ✅ `bindingCycle` already correct |
| `C-feature-gate-components` — Feature gate controls behaviour | ✅ `noopOrClearNominatedNode()` reads `nominatedNodeNameForExpectationEnabled` |
| `C-downgrade-strategy` — Legacy clear preserved when disabled | ✅ Returns `clearNominatedNode` when disabled |
| `C-scalability-api-call-budget` — One additional PATCH per Permit/PreBind pod | ✅ Removing clears reduces calls; only binding-start set remains |
| `C-apiserver-clears-nnn-on-bind` — apiserver clears NNN on bind | ✅ Out of scope; handled in apiserver |
| `C-beta-feature-gate-default-enabled` — Feature gate enabled by default in Beta | ✅ Handled at feature gate registration level |

---

### Conclusion

**No defects found. No repairs required.** The implementation in `pkg/scheduler/schedule_one.go` is complete and fully conformant with KEP-5278. All 8 call-site substitutions are correct, the `noopOrClearNominatedNode()` helper correctly gates on the feature flag, nil-safety is guaranteed by the framework's `Mode()` nil-receiver guard, and all spec constraints and invariants are satisfied.