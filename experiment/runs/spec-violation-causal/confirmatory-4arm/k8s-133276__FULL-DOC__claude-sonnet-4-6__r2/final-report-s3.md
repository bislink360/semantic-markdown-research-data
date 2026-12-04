The implementation is correct. Let me provide the final verification summary.

---

## Final Verification Report — KEP-5278 Implementation Audit

### Scope Audited
`pkg/scheduler/schedule_one.go` — all scheduling/binding failure paths for `NominatedNodeName` handling.

---

### Specification Requirements vs. Implementation

| KEP-5278 Requirement | Implementation | Status |
|---|---|---|
| Scheduler **never clears** NNN on failure when feature enabled | All failure paths return `nil` (ModeNoop) via `failNominatingInfo()` | ✅ |
| Scheduler **clears** NNN on failure when feature disabled (legacy) | `failNominatingInfo()` returns `clearNominatedNode` when `!nominatedNodeNameForExpectationEnabled` | ✅ |
| Preemption path (`PostFilterResult.NominatingInfo`) unchanged | Lines 200–204: `nominatingInfo = result.NominatingInfo` — untouched | ✅ |
| No-PostFilter path returns `nil` nominatingInfo (ModeNoop) | Line 187: `return ScheduleResult{}, podInfo, ...` — `nominatingInfo` zero-value is `nil` | ✅ |
| `bindingCycle` sets NNN at start of binding when feature enabled | Lines 294–312: `RunPreBindPreFlights` + `WaitOnPermit` check + `updatePod` | ✅ |
| `handleBindingCycleError` honours feature gate | Lines 400–404: `nominatingInfo = clearNominatedNode` / `nil` branch | ✅ |
| `nil` NominatingInfo = ModeNoop (nil-receiver guard) | `NominatingInfo.Mode()` returns `ModeNoop` when receiver is nil (interface.go:755–759) | ✅ |
| `updatePod` / `syncStatus` safe with nil nominatingInfo | Both call `.Mode()` which handles nil; no nil-dereference possible | ✅ |

---

### All 7 `schedulingCycle` Failure Sites

| Site | Condition | Line | Value |
|---|---|---|---|
| A | `ErrNoNodesAvailable` | 171 | `sched.failNominatingInfo()` |
| B | Non-`FitError` scheduling error | 177 | `sched.failNominatingInfo()` |
| C | No PostFilter plugins | 187 | `nil` (zero-value, correct for both states) |
| D | `assume()` error | 220 | `sched.failNominatingInfo()` |
| E | `RunReservePluginsReserve` rejected | 241 | `sched.failNominatingInfo()` |
| F | `RunReservePluginsReserve` non-rejected error | 243 | `sched.failNominatingInfo()` |
| G | `RunPermitPlugins` rejected | 265 | `sched.failNominatingInfo()` |
| H | `RunPermitPlugins` non-rejected/non-wait error | 268 | `sched.failNominatingInfo()` |

All 7 mutable sites correctly use `sched.failNominatingInfo()`. Site C is correctly left as `nil` (zero-value `ScheduleResult{}`) because `nil` = ModeNoop is the correct behaviour for **both** enabled and disabled states at that path (no preemption result, no NNN to clear since the pod never got past FitError with no PostFilter).

---

### `handleBindingCycleError` (line 400–404)

```go
nominatingInfo := clearNominatedNode
if sched.nominatedNodeNameForExpectationEnabled {
    nominatingInfo = nil
}
sched.FailureHandler(ctx, fwk, podInfo, status, nominatingInfo, start)
```

Correctly mirrors `failNominatingInfo()` logic inline. No defect.

---

### No Remaining Raw `clearNominatedNode` Usages

The only occurrences of `clearNominatedNode` in `schedule_one.go` are:
1. **Line 139** — declaration (correct, sentinel preserved)
2. **Line 144** — comment in `failNominatingInfo` (correct)
3. **Line 150** — return value inside `failNominatingInfo` (correct)
4. **Line 400** — default in `handleBindingCycleError` before feature-gate branch (correct)

No bare `clearNominatedNode` is passed directly to any failure handler.

---

### Invariants — All Satisfied

| Invariant | Verification |
|---|---|
| **S1** Feature enabled → never clears NNN on failure | `failNominatingInfo()` returns `nil`; `handleBindingCycleError` returns `nil` |
| **S2** Feature disabled → `clearNominatedNode` on all failure paths | `failNominatingInfo()` returns `clearNominatedNode`; `handleBindingCycleError` defaults to `clearNominatedNode` |
| **S3** Preemption path unchanged | Lines 200–204 untouched |
| **S4** `clearNominatedNode` sentinel preserved | Line 139 unchanged |
| **S5** `nil` = ModeNoop safe throughout | Nil-receiver guard on `Mode()` confirmed in `interface.go`, `updatePod`, `syncStatus`, `pod_status_patch.go` |
| **S6** `handleBindingCycleError` honours feature gate | Lines 400–404 confirmed |
| **S7** `bindingCycle` untouched | Lines 281–367 confirmed unchanged |

---

### Verdict: **NO DEFECTS FOUND — IMPLEMENTATION IS CORRECT AND COMPLETE**

The implementation faithfully satisfies all KEP-5278 requirements. No repairs were necessary.