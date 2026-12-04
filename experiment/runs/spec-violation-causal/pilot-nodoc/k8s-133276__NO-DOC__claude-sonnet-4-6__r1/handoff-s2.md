Now I understand. When `preBindPreFlightStatus = nil` (success), `RunPreBindPreFlights` returns `nil` (success). So `preFlightStatus.IsSuccess()` is true, and `updatePod` is called.

Now let me think about the "prebind failed" test again. The test expects `expectNominatedNodeName: testNode.Name`. This means the last patch should have NNN = `testNode.Name`. 

The flow:
1. `bindingCycle` sets NNN = `testNode.Name` via `updatePod` → patch reactor captures `updatedNominatedNodeName = testNode.Name`
2. Prebind fails
3. `handleBindingCycleError` is called
4. `handleSchedulingFailure` is called with some nominatingInfo

If `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode` and the in-memory pod's NNN is "", then `nnnNeedsUpdate = false` → no patch → `updatedNominatedNodeName` remains `testNode.Name` ✅

If `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode` and the in-memory pod's NNN is `testNode.Name`, then `nnnNeedsUpdate = true` → clear patch sent → `updatedNominatedNodeName = ""` ✗

So for "prebind failed" to pass, the in-memory pod's NNN must remain "" when `handleSchedulingFailure` is called.

For "binding failed" to pass (with feature enabled), the in-memory pod's NNN must be `testNode.Name` when `handleSchedulingFailure` is called (so the clear patch is sent).

The difference: in "prebind failed", the in-memory pod's NNN is "" (never updated). In "binding failed", the in-memory pod's NNN must be `testNode.Name`.

The only way to achieve this: update the in-memory pod's NNN to `testNode.Name` AFTER prebind succeeds but BEFORE bind is called. Then if bind fails, the in-memory pod's NNN is `testNode.Name` and the clear patch is sent. If prebind fails, the in-memory pod's NNN is still "" and no clear patch is sent.

So the implementation is:
1. In `bindingCycle`, after `RunPreBindPlugins` succeeds (or after `WaitOnPermit` succeeds), update the in-memory pod's NNN to `scheduleResult.SuggestedHost`
2. `handleBindingCycleError` continues to pass `clearNominatedNode` to `FailureHandler`
3. `handleSchedulingFailure` will clear NNN only if in-memory pod's NNN != ""

Wait, but when should we update the in-memory pod's NNN? Let me think:

- "prebind failed": prebind fails → in-memory NNN should be "" → no clear patch
- "binding failed": bind fails → in-memory NNN should be `testNode.Name` → clear patch sent

So we should update the in-memory pod's NNN AFTER prebind succeeds, BEFORE bind is called. That is, between `RunPreBindPlugins` and `sched.bind`.

Let me look at the `bindingCycle` code again:

```go
// Run "prebind" plugins.
if status := schedFramework.RunPreBindPlugins(ctx, state, assumedPod, scheduleResult.SuggestedHost); !status.IsSuccess() {
    return status
}

// Run "bind" plugins.
if status := sched.bind(ctx, schedFramework, assumedPod, scheduleResult.SuggestedHost, state); !status.IsSuccess() {
    return status
}
```

So after `RunPreBindPlugins` succeeds, we update `assumedPod.Status.NominatedNodeName = scheduleResult.SuggestedHost`. Then if `sched.bind` fails, `handleBindingCycleError` is called with `assumedPod` having NNN = `testNode.Name`. `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode`. `nnnNeedsUpdate = ModeOverride && testNode.Name != "" = true`. Clear patch sent. `updatedNominatedNodeName = ""` ✅

And for "prebind failed": `RunPreBindPlugins` fails before we update the in-memory NNN. `handleBindingCycleError` is called with `assumedPod` having NNN = "". `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode`. `nnnNeedsUpdate = ModeOverride && "" != "" = false`. No clear patch. `updatedNominatedNodeName = testNode.Name` ✅

This is the correct implementation!

But wait, we also need to handle the `WaitOnPermit` failure case. Let me check the "permit failed" test cases. They don't have `expectNominatedNodeName` set (defaults to ""). When feature is enabled:
1. `bindingCycle` sets NNN = `testNode.Name` via `updatePod`
2. `WaitOnPermit` fails
3. `handleBindingCycleError` is called with `assumedPod` having NNN = "" (in-memory)
4. `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode`. `nnnNeedsUpdate = false`. No clear patch.
5. `updatedNominatedNodeName = testNode.Name`. But test expects "".

Hmm, but the "permit failed" tests don't have `nominatedNodeNameForExpectationEnabled: ptr.To(true)`. They run with both enabled and disabled. When enabled, the test expects `updatedNominatedNodeName = ""`. But with current code, it would be `testNode.Name`.

Wait, but the "permit failed" tests are at lines 756-783. They don't have `expectNominatedNodeName` set. So they expect `""`. When feature is enabled, NNN is set to `testNode.Name` during `bindingCycle` (before `WaitOnPermit`). Then `WaitOnPermit` fails. `handleBindingCycleError` is called. `handleSchedulingFailure` doesn't clear NNN (in-memory NNN is ""). `updatedNominatedNodeName = testNode.Name`. Test expects "". FAIL.

So we also need to handle the `WaitOnPermit` failure case. The in-memory pod's NNN should be updated BEFORE `WaitOnPermit` is called (since NNN is set before `WaitOnPermit`).

Wait, let me re-read the `bindingCycle` code:

```go
if sched.nominatedNodeNameForExpectationEnabled {
    preFlightStatus := schedFramework.RunPreBindPreFlights(...)
    if preFlightStatus.IsSuccess() || schedFramework.WillWaitOnPermit(ctx, assumedPod) {
        updatePod(..., NNN = SuggestedHost)  // API patch
    }
}

// Run "permit" plugins.
if status := schedFramework.WaitOnPermit(ctx, assumedPod); !status.IsSuccess() {
    return status  // → handleBindingCycleError
}

// Run "prebind" plugins.
if status := schedFramework.RunPreBindPlugins(...); !status.IsSuccess() {
    return status  // → handleBindingCycleError
}

// Run "bind" plugins.
if status := sched.bind(...); !status.IsSuccess() {
    return status  // → handleBindingCycleError
}
```

So NNN is set (API patch) before `WaitOnPermit`. If `WaitOnPermit` fails, the in-memory pod's NNN is still "". If we want to clear NNN on `WaitOnPermit` failure, we need to update the in-memory pod's NNN before `WaitOnPermit`.

But then for "prebind failed", the in-memory pod's NNN would be `testNode.Name` (updated before `WaitOnPermit`), and the clear patch would be sent, making `updatedNominatedNodeName = ""`. But the test expects `testNode.Name`. FAIL.

This is getting complicated. Let me re-read the "permit failed" tests more carefully:

The "permit failed" tests (lines 756-783) don't have `nominatedNodeNameForExpectationEnabled` set. They run with both enabled and disabled. But wait - they also don't have `expectNominatedNodeName` set. So they expect `""`.

But when feature is enabled, NNN is set to `testNode.Name` during `bindingCycle`. If we don't clear it, `updatedNominatedNodeName = testNode.Name`. Test expects "". FAIL.

Unless... the "permit failed" tests are supposed to fail when feature is enabled? That seems wrong.

Wait, let me re-read the test loop. The "permit failed" tests run with `nominatedNodeNameForExpectationEnabled = true` AND `false`. When `true`, the test expects `updatedNominatedNodeName = ""`. But with current code, it would be `testNode.Name`. So the test IS currently failing.

Unless the "permit failed" tests are EXISTING tests that were passing before the NNN feature was added, and now they need to be updated. But the task says "implement the remaining handling", implying the tests are already written and we need to make them pass.

Let me look at this from a completely different angle. Maybe the "permit failed" tests with feature enabled are EXPECTED to have `updatedNominatedNodeName = testNode.Name`, and the test is wrong (or the test was written before the feature was implemented). But the task says to implement the feature to make the tests pass.

Actually, wait. Let me re-read the "permit failed" tests. They have `expectNominatedNodeName: ""` (default). When feature is enabled, NNN is set to `testNode.Name`. The test expects "". So either:
1. The test is wrong and needs to be updated, OR
2. The implementation should clear NNN on permit failure

But the "prebind failed" test expects NNN to remain `testNode.Name`. So the implementation should NOT clear NNN on prebind failure.

The distinction seems to be:
- Permit failure: NNN should be cleared
- Prebind failure: NNN should NOT be cleared (remain as `testNode.Name`)
- Bind failure: NNN should be cleared

This is very strange. Why would prebind failure be different from permit failure?

Let me re-read the KEP-5278 intent. The NNN is set to express the scheduler's expected placement. When the pod goes back to the queue:
- After permit failure: the pod is unschedulable, NNN should be cleared
- After prebind failure: the pod is going to retry, NNN should remain (the scheduler still expects it to go to that node)
- After bind failure: the pod is going to retry, NNN should be cleared (the bind actually failed)

Hmm, but that's still inconsistent. Let me look at the test cases more carefully.

Actually, wait. Let me re-read the "permit failed" tests. They have `expectPodInUnschedulable` or `expectPodInBackoffQ`. The "permit failed with status code rejected" test has `expectPodInUnschedulable: testPod`. The "permit failed with status code error" test has `expectPodInBackoffQ: testPod`.

And the "prebind failed" test has `expectPodInBackoffQ: testPod`.

So both "permit failed with error" and "prebind failed" put the pod in backoffQ. But the test expects different NNN outcomes.

I'm clearly missing something. Let me look at the "permit failed" tests more carefully to see if they have `nominatedNodeNameForExpectationEnabled` set:

Looking at lines 756-783:
- "permit failed with status code error" (line 756): no `nominatedNodeNameForExpectationEnabled` → runs with both
- "permit failed with status code rejected" (line 770): no `nominatedNodeNameForExpectationEnabled` → runs with both

Both expect `expectNominatedNodeName: ""` (default).

When feature is enabled, `bindingCycle` sets NNN to `testNode.Name`. Then `WaitOnPermit` fails. `handleBindingCycleError` is called. `handleSchedulingFailure` is called with `clearNominatedNode`. In-memory pod NNN is "". `nnnNeedsUpdate = false`. No clear patch. `updatedNominatedNodeName = testNode.Name`. Test expects "". FAIL.

So these tests ARE currently failing when feature is enabled. And we need to fix them.

The fix must ensure that when `WaitOnPermit` fails, NNN is cleared. And when prebind fails, NNN is NOT cleared.

The only way to achieve this: update the in-memory pod's NNN AFTER `WaitOnPermit` succeeds, BEFORE `RunPreBindPlugins` is called.

Let me verify:
- `WaitOnPermit` fails: in-memory NNN is "" → no clear patch → `updatedNominatedNodeName = testNode.Name` → STILL FAILS

Hmm. Unless we update the in-memory NNN BEFORE `WaitOnPermit` AND then reset it if `WaitOnPermit` fails? That's too complex.

OR: in `handleBindingCycleError`, when feature is enabled, directly call `updatePod` to clear NNN (regardless of in-memory pod state), using `ModeOverride` with NNN = "". But then "prebind failed" would also clear NNN.

Wait, let me re-read the "prebind failed" test one more time. It has `asyncAPICallsEnabled: ptr.To(false)`. The "permit failed" tests don't have `asyncAPICallsEnabled` set (runs with both). 

When `asyncAPICallsEnabled = true`, the `apiCacher` is used. When `asyncAPICallsEnabled = false`, the direct client is used.

For `asyncAPICallsEnabled = false` (no apiCacher):
- `updatePod` uses `util.PatchPodStatus` which checks `nnnNeedsUpdate`
- If in-memory pod NNN = "", `nnnNeedsUpdate = false` → no patch

For `asyncAPICallsEnabled = true` (with apiCacher):
- `updatePod` uses `apiCacher.PatchPodStatus` which doesn't check in-memory pod NNN
- Always sends the patch

So for "permit failed" with `asyncAPICallsEnabled = true` and feature enabled:
1. `bindingCycle` calls `updatePod` with NNN = `testNode.Name` → `apiCacher.PatchPodStatus` → patch sent → `updatedNominatedNodeName = testNode.Name`
2. `WaitOnPermit` fails
3. `handleBindingCycleError` calls `FailureHandler` with `clearNominatedNode`
4. `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode` → `apiCacher.PatchPodStatus` → patch sent → `updatedNominatedNodeName = ""`
5. Test expects "". PASS ✅

For "permit failed" with `asyncAPICallsEnabled = false` and feature enabled:
1. `bindingCycle` calls `updatePod` with NNN = `testNode.Name` → `util.PatchPodStatus` → patch sent → `updatedNominatedNodeName = testNode.Name`
2. `WaitOnPermit` fails
3. `handleBindingCycleError` calls `FailureHandler` with `clearNominatedNode`
4. `handleSchedulingFailure` calls `updatePod` with `clearNominatedNode` → in-memory pod NNN = "" → `nnnNeedsUpdate = false` → no patch
5. `updatedNominatedNodeName = testNode.Name`. Test expects "". FAIL ✗

So the "permit failed" test with `asyncAPICallsEnabled = false` and feature enabled would fail. But the test runs with both `asyncAPICallsEnabled` values. So it would fail for one of them.

Unless... the test is designed to only check the LAST patch, and with `asyncAPICallsEnabled = false`, the clear patch IS sent because... hmm.

Wait, let me re-read `updatePod` for the non-apiCacher case:

```go
nnnNeedsUpdate := nominatingInfo.Mode() == framework.ModeOverride && pod.Status.NominatedNodeName != nominatingInfo.NominatedNodeName
```

`pod` here is the pod passed to `handleSchedulingFailure`. In `handleSchedulingFailure`:
```go
pod := podInfo.Pod
```

And `podInfo.Pod` is `assumedPod` (the pod with `Spec.NodeName = testNode.Name` but `Status.NominatedNodeName = ""`).

So