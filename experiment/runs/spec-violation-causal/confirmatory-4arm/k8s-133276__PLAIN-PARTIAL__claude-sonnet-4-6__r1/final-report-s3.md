The implementation is complete and correct. Let me provide the final verification summary.

---

## Final Verification Report — KEP-5278 NominatedNodeName Handling

### Audit Methodology
Reviewed the specification sections ("The scheduler only modifies `NominatedNodeName`, does not clear it in any case", "The scheduler puts `NominatedNodeName`", "Feature Enablement and Rollback", "Upgrade / Downgrade Strategy") against the current working tree of `pkg/scheduler/schedule_one.go`.

---

### Specification Requirements vs. Implementation

| Spec Requirement | Implementation | Status |
|---|---|---|
| When gate **enabled**: scheduler never clears `NominatedNodeName` on failure | All 8 failure call-sites return `noopNominatingInfo` (`ModeNoop`) via `nominatingInfoOnFailure()` | ✅ |
| When gate **disabled**: legacy clearing behavior preserved | `nominatingInfoOnFailure()` returns `clearNominatedNode` (`ModeOverride ""`) | ✅ |
| Preemption path (PostFilter result) must set NNN, not clear it | Lines 204–208: `result.NominatingInfo` passed directly; untouched | ✅ |
| No-PostFilter path returns nil `nominatingInfo` | Line 191: `ScheduleResult{}` → `nominatingInfo == nil` → `Mode()` nil-safe returns `ModeNoop` | ✅ |
| Binding cycle sets NNN before WaitOnPermit/PreBind when gate enabled | Lines 298–316: `RunPreBindPreFlights` + `updatePod` with `ModeOverride` + node name | ✅ |
| `handleBindingCycleError` uses gate-aware NNN handling | Line 404: `sched.nominatingInfoOnFailure()` | ✅ |
| `clearNominatedNode` variable retained for backward compat | Line 139: still declared; used by `nominatingInfoOnFailure()` when gate disabled | ✅ |
| `nominatedNodeNameForExpectationEnabled` set once at construction | `scheduler.go:435`: `feature.DefaultFeatureGate.Enabled(...)` at construction; read-only thereafter | ✅ |
| `NominatingInfo.Mode()` nil-safe | `framework/interface.go:755–759`: nil receiver returns `ModeNoop` | ✅ |
| `updatePod` respects `ModeNoop` (skips NNN field) | `schedule_one.go:1169`: `nnnNeedsUpdate` only true when `ModeOverride` | ✅ |

---

### Call-Site Audit — All 8 Sites Confirmed

**`schedulingCycle()` — 7 sites:**

| Line | Trigger | Value |
|------|---------|-------|
| 175 | `ErrNoNodesAvailable` | `sched.nominatingInfoOnFailure()` ✅ |
| 181 | Non-`FitError` scheduling error | `sched.nominatingInfoOnFailure()` ✅ |
| 224 | `sched.assume()` BUG path | `sched.nominatingInfoOnFailure()` ✅ |
| 245 | `RunReservePluginsReserve` rejected | `sched.nominatingInfoOnFailure()` ✅ |
| 247 | `RunReservePluginsReserve` non-rejected failure | `sched.nominatingInfoOnFailure()` ✅ |
| 269 | `RunPermitPlugins` rejected | `sched.nominatingInfoOnFailure()` ✅ |
| 272 | `RunPermitPlugins` non-rejected failure | `sched.nominatingInfoOnFailure()` ✅ |

**`handleBindingCycleError()` — 1 site:**

| Line | Trigger | Value |
|------|---------|-------|
| 404 | All binding failures (WaitOnPermit/PreBind/Bind) | `sched.nominatingInfoOnFailure()` ✅ |

---

### Invariants Verified

- **No regressions**: `clearNominatedNode` is still declared and used (via `nominatingInfoOnFailure()` when gate is disabled). No existing callers broken.
- **Preemption path untouched**: PostFilter result's `NominatingInfo` flows through unchanged (lines 204–208).
- **`handleSchedulingFailure` unchanged**: Receives `nominatingInfo` as a parameter; gate-awareness is entirely in callers (line 119 passes `scheduleResult.nominatingInfo` which is already gate-aware).
- **Thread safety**: `nominatedNodeNameForExpectationEnabled` is a plain `bool` set once at construction (scheduler.go:435); no concurrent writes, no locking needed.
- **Downgrade safety**: Gate disabled → `clearNominatedNode` returned → `ModeOverride ""` → NNN cleared on failure (pre-KEP legacy behavior exactly preserved per spec §Upgrade/Downgrade).

---

### Defects Found

**None.** The implementation is complete and fully conforms to KEP-5278. No repairs were required.