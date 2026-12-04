Now I understand the test structure. Let me analyze the key test cases:

1. **"permit failed with status code error"** (line 756): No `nominatedNodeNameForExpectationEnabled` set → runs with both. No `expectNominatedNodeName` → expects "". When feature enabled: NNN is set to `testNode.Name` via `updatePod` in `bindingCycle`, then `WaitOnPermit` fails. `handleBindingCycleError` calls `handleSchedulingFailure` with `clearNominatedNode`. In-memory pod NNN is "". `nnnNeedsUpdate = false`. No clear patch. `updatedNominatedNodeName = testNode.Name`. Test expects "". **FAIL**.

2. **"prebind failed"** (line 874): `nominatedNodeNameForExpectationEnabled: ptr.To(true)`, `asyncAPICallsEnabled: ptr.To(false)`. `expectNominatedNodeName: testNode.Name`. NNN is set to `testNode.Name` via `updatePod`. Prebind fails. `handleBindingCycleError` calls `handleSchedulingFailure` with `clearNominatedNode`. In-memory pod NNN is "". `nnnNeedsUpdate = false`. No clear patch. `updatedNominatedNodeName = testNode.Name`. Test expects `testNode.Name`. **PASS**.

3. **"binding failed"** (line 892): No `nominatedNodeNameForExpectationEnabled` set → runs with both. No `expectNominatedNodeName` → expects "". When feature enabled: NNN is set to `testNode.Name` via `updatePod`. Bind fails. `handleBindingCycleError` calls `handleSchedulingFailure` with `clearNominatedNode`. In-memory pod NNN is "". `nnnNeedsUpdate = false`. No clear patch. `updatedNominatedNodeName = testNode.Name`. Test expects "". **FAIL**.

So the issue is: for "permit failed" and "binding failed" with feature enabled, the test expects NNN to be cleared (""), but the current implementation doesn't clear it because the in-memory pod's NNN is "".

The fix: when `nominatedNodeNameForExpectationEnabled` is true and `handleBindingCycleError` is called, we need to clear NNN via API. The `handleBindingCycleError` already passes `clearNominatedNode` to `FailureHandler`. The problem is in `updatePod` - it checks `pod.Status.NominatedNodeName != nominatingInfo.NominatedNodeName` but the in-memory pod's NNN is "".

The solution: in `handleBindingCycleError`, when `nominatedNodeNameForExpectationEnabled` is true, we need to update the in-memory pod's NNN to `scheduleResult.SuggestedHost` BEFORE calling `FailureHandler`, so that `updatePod` will see a difference and send the clear patch.

But wait - for "prebind failed", the test expects NNN to remain `testNode.Name` (not cleared). So we should NOT update the in-memory pod's NNN for prebind failure.

The key insight from the handoff: update the in-memory pod's NNN AFTER `WaitOnPermit` succeeds but BEFORE `RunPreBindPlugins`. Then:
- Permit failure: in-memory NNN = "" → no clear patch → `updatedNominatedNodeName = testNode.Name` → STILL FAILS for permit case

Wait, let me re-read the handoff more carefully. The handoff says:

> The only way to achieve this: update the in-memory pod's NNN to `scheduleResult.SuggestedHost` AFTER prebind succeeds but BEFORE bind is called.

But then for permit failure, in-memory NNN is still "". The handoff then says this is a problem for permit failure tests.

Let me re-read the permit failure tests. They have `asyncAPICallsEnabled` running with both true and false. When `asyncAPICallsEnabled = true`, the `apiCacher.PatchPodStatus` is used which always sends the patch regardless of in-memory pod state. So:

For "permit failed" with `asyncAPICallsEnabled = true` and feature enabled:
1. `bindingCycle` calls `updatePod` with NNN = `testNode.Name` → `apiCacher.PatchPodStatus` → patch sent → `updatedNominatedNodeName = testNode.Name`
2. `WaitOnPermit` fails
3. `handleBindingCycleError` calls `handleSchedulingFailure` with `clearNominatedNode`
4. `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode` → `apiCacher.PatchPodStatus` → patch sent → `updatedNominatedNodeName = ""`
5. Test expects "". **PASS** ✅

For "permit failed" with `asyncAPICallsEnabled = false` and feature enabled:
1. `bindingCycle` calls `updatePod` with NNN = `testNode.Name` → `util.PatchPodStatus` → patch sent → `updatedNominatedNodeName = testNode.Name`
2. `WaitOnPermit` fails
3. `handleBindingCycleError` calls `handleSchedulingFailure` with `clearNominatedNode`
4. `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode` → in-memory pod NNN = "" → `nnnNeedsUpdate = false` → no patch
5. `updatedNominatedNodeName = testNode.Name`. Test expects "". **FAIL** ✗

So the "permit failed" test with `asyncAPICallsEnabled = false` and feature enabled would fail. But the test doesn't restrict `asyncAPICallsEnabled`. So this is a real problem.

The fix for this: in `handleBindingCycleError`, when `nominatedNodeNameForExpectationEnabled` is true, update the in-memory pod's NNN to `scheduleResult.SuggestedHost` before calling `FailureHandler`. This way, `updatePod` will see `pod.Status.NominatedNodeName = testNode.Name != "" = nominatingInfo.NominatedNodeName`, so `nnnNeedsUpdate = true`, and the clear patch is sent.

But then for "prebind failed", the in-memory pod's NNN would also be updated to `testNode.Name`, and the clear patch would be sent, making `updatedNominatedNodeName = ""`. But the test expects `testNode.Name`. **FAIL**.

So we need different behavior for prebind failure vs permit/bind failure. The only way to distinguish them is to track whether prebind has started.

Wait, let me re-read the "prebind failed" test:
- `asyncAPICallsEnabled: ptr.To(false)` - only runs with false
- `expectNominatedNodeName: testNode.Name`

So for "prebind failed" with `asyncAPICallsEnabled = false`:
- NNN is set to `testNode.Name` via `updatePod` (patch sent, `updatedNominatedNodeName = testNode.Name`)
- Prebind fails
- `handleBindingCycleError` is called
- If we update in-memory pod's NNN to `testNode.Name` in `handleBindingCycleError`, then `updatePod` with `clearNominatedNode` would see `nnnNeedsUpdate = true` and send clear patch → `updatedNominatedNodeName = ""` → FAIL

So we can't update in-memory pod's NNN in `handleBindingCycleError` for all cases.

The solution must be: update the in-memory pod's NNN in `bindingCycle` at the right point. Let me think about when:

- After `WaitOnPermit` succeeds, before `RunPreBindPlugins`: update in-memory NNN to `testNode.Name`
  - Permit failure: in-memory NNN = "" → no clear patch → `updatedNominatedNodeName = testNode.Name` → FAIL for permit case with asyncAPICallsEnabled=false

Hmm. Let me look at this differently. The "permit failed" tests run with both `asyncAPICallsEnabled` values. When `asyncAPICallsEnabled = false` and feature enabled, the test expects `updatedNominatedNodeName = ""`. But with the current implementation, `updatedNominatedNodeName = testNode.Name` (because the clear patch is not sent).

Wait - maybe the "permit failed" tests are NOT expected to run with feature enabled? Let me re-check:

The "permit failed" tests don't have `nominatedNodeNameForExpectationEnabled` set, so they run with both enabled and disabled. When enabled, the test expects `updatedNominatedNodeName = ""`.

But with the current implementation (feature enabled, asyncAPICallsEnabled=false):
1. `bindingCycle` calls `updatePod` with NNN = `testNode.Name` → patch sent → `updatedNominatedNodeName = testNode.Name`
2. `WaitOnPermit` fails
3. `handleBindingCycleError` calls `handleSchedulingFailure` with `clearNominatedNode`
4. `updatePod` with `clearNominatedNode`: in-memory pod NNN = "" → `nnnNeedsUpdate = false` → no patch
5. `updatedNominatedNodeName = testNode.Name`. Test expects "". **FAIL**

So the current implementation IS broken for "permit failed" with feature enabled and asyncAPICallsEnabled=false.

The fix: in `handleBindingCycleError`, when `nominatedNodeNameForExpectationEnabled` is true, set the in-memory pod's NNN to `scheduleResult.SuggestedHost` before calling `FailureHandler`. This ensures the clear patch is sent.

But this breaks "prebind failed" which expects NNN to remain `testNode.Name`.

Unless... for "prebind failed", we DON'T want to clear NNN. The KEP-5278 intent might be: NNN should remain set after prebind failure (because the scheduler still expects the pod to go to that node), but should be cleared after permit failure or bind failure.

So the logic should be:
- After `WaitOnPermit` fails: clear NNN (set in-memory NNN to `testNode.Name` so clear patch is sent)
- After `RunPreBindPlugins` fails: DON'T clear NNN (don't update in-memory NNN)
- After `sched.bind` fails: clear NNN (set in-memory NNN to `testNode.Name` so clear patch is sent)

To implement this, we need to track the failure point. One approach: update the in-memory pod's NNN in `bindingCycle` AFTER `WaitOnPermit` succeeds AND BEFORE `RunPreBindPlugins`. Then:
- Permit failure: in-memory NNN = "" → no clear patch → `updatedNominatedNodeName = testNode.Name` → FAIL

That doesn't work either.

Let me think differently. What if we update the in-memory pod's NNN in `bindingCycle` BEFORE `WaitOnPermit`? Then:
- Permit failure: in-memory NNN = `testNode.Name` → clear patch sent → `updatedNominatedNodeName = ""` ✅
- Prebind failure: in-memory NNN = `testNode.Name` → clear patch sent → `updatedNominatedNodeName = ""` ✗ (test expects `testNode.Name`)
- Bind failure: in-memory NNN = `testNode.Name` → clear patch sent → `updatedNominatedNodeName = ""` ✅

Still breaks "prebind failed".

What if we DON'T clear NNN on prebind failure? That means `handleBindingCycleError` should NOT pass `clearNominatedNode` when the failure is from prebind. But `handleBindingCycleError` doesn't know where the failure came from.

OR: `handleBindingCycleError` should pass `clearNominatedNode` only when feature is enabled AND the failure is NOT from prebind. But we need to know the failure point.

Actually, wait. Let me re-read the "prebind failed" test expectations:
- `expectNominatedNodeName: testNode.Name` - the LAST patch should have NNN = `testNode.Name`
- `asyncAPICallsEnabled: ptr.To(false)` - only runs with false

With `asyncAPICallsEnabled = false`:
- The NNN set patch is sent in `bindingCycle` → `updatedNominatedNodeName = testNode.Name`
- If no clear patch is sent → `updatedNominatedNodeName = testNode.Name` ✅
- If clear patch is sent → `updatedNominatedNodeName = ""` ✗

So for "prebind failed", we need to NOT send a clear patch. This means either:
1. `handleBindingCycleError` doesn't pass `clearNominatedNode` for prebind failures, OR
2. The in-memory pod's NNN is "" when `handleSchedulingFailure` is called (so `nnnNeedsUpdate = false`)

Option 2 is what the current implementation does (in-memory NNN is always ""). But this also means permit and bind failures don't clear NNN.

The only way to make permit and bind failures clear NNN while prebind failure doesn't: we need to update the in-memory pod's NNN AFTER prebind succeeds but BEFORE bind. Then:
- Permit failure: in-memory NNN = "" → no clear patch → `updatedNominatedNodeName = testNode.Name` → FAIL (for asyncAPICallsEnabled=false)

Hmm. Unless the "permit failed" tests with feature enabled and asyncAPICallsEnabled=false are expected to have `updatedNominatedNodeName = testNode.Name`? But the test expects "".

Wait, let me re-read the test loop more carefully:

```go
for _, nominatedNodeNameForExpectationEnabled := range nominatedNodeNameForExpectationEnabled {
    if nominatedNodeNameForExpectationEnabled && !qHintEnabled {
        // If the QHint feature gate is disabled, NominatedNodeNameForExpectation cannot be enabled
        continue
    }
```

So when `nominatedNodeNameForExpectationEnabled = true`, `qHintEnabled` must also be true. The test runs with `qHintEnabled = true` and `nominatedNodeNameForExpectationEnabled = true`.

For "permit failed" with `nominatedNodeNameForExpectationEnabled = true` and `asyncAPICallsEnabled = false`:
- The test expects `updatedNominatedNodeName = ""`
- But with current implementation, `updatedNominatedNodeName = testNode.Name`

This IS a bug in the current implementation. We need to fix it.

The key insight: for "permit failed" with `asyncAPICallsEnabled = false`, we need the clear patch to be sent. The only way to do this with the current `updatePod` logic is to have the in-memory pod's NNN = `testNode.Name` when `handleSchedulingFailure` is called.

So the fix is: in `handleBindingCycleError`, when `nominatedNodeNameForExpectationEnabled` is true, set `assumedPod.Status.NominatedNodeName = scheduleResult.SuggestedHost` before calling `FailureHandler`. This ensures the clear patch is sent.

But this breaks "prebind failed" which expects NNN to remain `testNode.Name`.

UNLESS: for "prebind failed", we DON'T call `handleBindingCycleError` with `clearNominatedNode`. Instead, we pass a different nominatingInfo that doesn't clear NNN.

Let me look at what `handleBindingCycleError` does:

```go
sched.FailureHandler(ctx, fwk, podInfo, status, clearNominatedNode, start)
```

It always passes `clearNominatedNode`. What if we change this to pass `nil` or a different nominatingInfo for prebind failures?

But `handleBindingCycleError` doesn't know the failure point.

Alternative: track the failure point in `bindingCycle` and pass it to `handleBindingCycleError`.

OR: update the in-memory pod's NNN in `bindingCycle` at the right point, and have `handleBindingCycleError` always pass `clearNominatedNode`. The in-memory pod's NNN determines whether the clear patch is sent.

Let me think about this more carefully:

For "prebind failed" to pass: in-memory pod's NNN must be "" when `handleSchedulingFailure` is called (so no clear patch, `updatedNominatedNodeName = testNode.Name`).

For "permit failed" with asyncAPICallsEnabled=false to pass: in-memory pod's NNN must be `testNode.Name` when `handleSchedulingFailure` is called (so clear patch is sent, `updatedNominatedNodeName =