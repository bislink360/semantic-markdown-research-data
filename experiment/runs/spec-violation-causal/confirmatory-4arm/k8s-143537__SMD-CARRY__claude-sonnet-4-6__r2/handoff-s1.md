# Handoff 1 — Implementation Plan: KEP-5547 Beta Suspend/Resume for Job Scheduling Manager

## 1. Context and Scope

This plan covers the **Beta suspend/resume lifecycle** for `Workload` and `PodGroup` objects managed by the Job controller, as specified in KEP-5547 §"Suspend and Resume" (constraint `C-suspend-and-resume`, decision `D-keep-workload-delete-podgroup-on-suspend`).

**The single target file for all production changes is:**
```
pkg/controller/job/job_scheduling_manager.go
```

**The single target file for all test changes is:**
```
pkg/controller/job/job_scheduling_manager_test.go
```

No other files require modification. The `job_controller.go` already calls `ensureWorkloadAndPodGroup` (via `ensureSchedulingObjectsAndCondition`) before `manageJob`, and `manageJob` already handles pod deletion on suspend — the scheduling manager just needs to handle PodGroup deletion/recreation in that same pre-pod-management call.

---

## 2. Current State (What Exists)

### What already works
- `ensureWorkloadAndPodGroup` creates Workload + PodGroup for new Jobs (`manageBoth`) and delegated PodGroup for `managePodGroupOnly`.
- `isNewJob` correctly gates creation: returns `false` if pods exist, `StartTime` is set, `Succeeded/Failed > 0`, or `JobSuspended` condition is present.
- `getOrCreatePodGroup` / `getOrCreateWorkload` discover existing objects by deterministic name.
- `syncGangMinCount` patches `minCount` on both Workload and PodGroup.
- `createPodGroup` / `createWorkloadForJob` create objects with correct ownerRefs.

### What is MISSING (the gap this task fills)
1. **No `deletePodGroupOnSuspend` logic** — when a Job transitions to suspended (`spec.suspend=true`), the controller-owned PodGroup is not deleted. The spec requires it to be deleted to release scheduler resources and DRA claims.
2. **No resume-aware PodGroup creation** — when a Job resumes, the existing `getOrCreatePodGroup` path is blocked by `isNewJob` returning `false` (because `JobSuspended` condition is present). The PodGroup must be recreated from the retained Workload on resume.
3. **No `PodGroupDeleted` event** — the spec requires emitting this event when the PodGroup is deleted on suspend.

---

## 3. Specification Invariants the Implementer Must Obey

### Suspend invariants (`C-suspend-and-resume`, `C-deletion-and-gc`)
1. **Delete only the controller-owned PodGroup.** Only delete a PodGroup whose controller `ownerReference` points to this Job (`metav1.IsControlledBy(pg, job)`). A PodGroup the controller did not create is **never** touched.
2. **Never delete the Workload.** The Workload is retained across suspend/resume cycles. It is the only object the controller never explicitly deletes (`C-deletion-and-gc`).
3. **Delete applies to both modes.** Both `manageBoth` and `managePodGroupOnly` PodGroups are deleted on suspend if controller-owned. The Workload in `managePodGroupOnly` (external) is never deleted.
4. **Emit `PodGroupDeleted` event** (Normal) when the delete call succeeds.
5. **Emit `FailedPodGroupDelete` Warning event** when the delete call fails; return the error so the Job is requeued with backoff.
6. **Deletion is idempotent.** If the PodGroup is already absent (already deleted or never existed), no error is returned — proceed normally.
7. **Deletion is idempotent with terminating state.** If the PodGroup has a non-nil `DeletionTimestamp`, it is already terminating — do not issue a second DELETE; treat it as "deletion in progress."
8. **The suspend path runs in the same reconciliation** as pod deletion (i.e., inside `ensureWorkloadAndPodGroup`, before pod management). The spec says "in the same reconciliation."
9. **`gang.minCount` changes while suspended are still patched** onto the controller-owned Workload (the existing `syncGangMinCount` path already handles this since it checks `metav1.IsControlledBy(workload, job)` and runs regardless of pod state).

### Resume invariants (`C-suspend-and-resume`, `C-creation-window-and-suspend`)
10. **PodGroup absent → create a replacement** from the retained Workload using `newBuilderFromExistingWorkload` / `createPodGroup`. The replacement has a new UID (same name, new object).
11. **PodGroup terminating → wait.** If `DeletionTimestamp != nil`, return `nil, nil` (no PodGroup yet, no error) so the Job is requeued. Do **not** create pods until the old PodGroup is fully gone.
12. **PodGroup present and not terminating → reuse it.** Return the existing PodGroup as-is.
13. **A Job created suspended** (`spec.suspend=true` at creation) gets its Workload created immediately but **no PodGroup** until the first resume. This is already handled by the existing `isNewJob` check (which returns `false` when `JobSuspended` condition is present), but the resume path must create the PodGroup when the Job is no longer suspended.
14. **Resume creation uses the retained Workload, not `spec.scheduling`.** Call `newBuilderFromExistingWorkload(job, wl).NewPodGroup(...)` — do not recompile from `spec.scheduling`. This is the `NewBuilderFromExistingWorkload` path.
15. **Resume creation is gated on `!jobSuspended(job)`.** Only create the PodGroup when the Job is not currently suspended.

### Ownership and discovery invariants (`C-ownerreferences-invariant`, `C-name-based-discovery`)
16. **Discovery by name only.** The PodGroup name is `workloadbuilder.GeneratePodGroupName(workload.Name, templateName, job.UID)`. Never use ownerReferences for discovery.
17. **Controller ownerRef check before delete.** Only delete if `metav1.IsControlledBy(pg, job)` — never delete objects the controller did not create.
18. **No adoption.** Never add ownerReferences to objects the controller did not create.

### Feature gate invariants (`C-field-gating-semantics`, `C-prr-disablement-rollback`)
19. **Gate-off means no-op.** When `WorkloadWithJob` is disabled, `getManagementMode` returns `manageNone` and the entire scheduling manager path is skipped — no PodGroup deletion on suspend occurs. This is already enforced by the existing gate check in `getManagementMode`.

### Error handling invariants (`C-reconcile-error-handling`, `C-troubleshooting-apiserver-unavailable`)
20. **API errors on delete are retryable.** A DELETE failure emits `FailedPodGroupDelete` Warning event and returns the error, causing the Job to be requeued with backoff.
21. **API errors on create (resume) are retryable.** A CREATE failure emits `FailedPodGroupCreate` Warning event (already done by `createPodGroup`) and returns the error.
22. **`AlreadyExists` on create is retried.** If the PodGroup create races with informer lag, the `AlreadyExists` error causes a requeue; the next sync finds the object via the lister.

---

## 4. Detailed Implementation

### 4.1 New helper: `deletePodGroupIfOwned`

Add to `job_scheduling_manager.go`:

```go
// deletePodGroupIfOwned deletes the runtime PodGroup for the Job if the
// controller owns it. This is called on suspend to release scheduler-side
// resources and DRA claims. A PodGroup the controller did not create is
// never touched. Returns (true, nil) when the delete was issued or the
// object was already absent, (false, nil) when the PodGroup is already
// terminating (caller should wait), and (false, err) on API error.
func (jm *Controller) deletePodGroupIfOwned(ctx context.Context, job *batch.Job, pg *schedulingv1beta1.PodGroup) (deleted bool, err error) {
    if pg == nil {
        // Already absent — nothing to do.
        return true, nil
    }
    // Already terminating — wait for it to disappear before recreating.
    if pg.DeletionTimestamp != nil {
        return false, nil
    }
    // Only delete objects this controller owns.
    if !metav1.IsControlledBy(pg, job) {
        return true, nil // not ours; treat as "done" so resume can proceed
    }
    err = jm.kubeClient.SchedulingV1beta1().PodGroups(job.Namespace).
        Delete(ctx, pg.Name, metav1.DeleteOptions{})
    if err != nil && !apierrors.IsNotFound(err) {
        jm.recorder.Eventf(job, v1.EventTypeWarning, "FailedPodGroupDelete",
            "Failed to delete PodGroup %s for suspended Job %s: %v", pg.Name, job.Name, err)
        return false, err
    }
    jm.recorder.Eventf(job, v1.EventTypeNormal, "PodGroupDeleted",
        "Deleted PodGroup %s for suspended Job %s", pg.Name, job.Name)
    return true, nil
}
```

**Key invariants enforced here:**
- `pg == nil` → no-op (idempotent, invariant #6)
- `pg.DeletionTimestamp != nil` → return `(false, nil)` so caller waits (invariant #7, #11)
- `!metav1.IsControlledBy(pg, job)` → skip (invariants #1, #3, #17)
- `IsNotFound` on delete → treat as success (idempotent, invariant #6)
- Emit `PodGroupDeleted` on success (invariant #4)
- Emit `FailedPodGroupDelete` + return error on failure (invariants #5, #20)

### 4.2 Modify `ensureWorkloadAndPodGroup`

The current function signature and structure:

```go
func (jm *Controller) ensureWorkloadAndPodGroup(ctx context.Context, job *batch.Job, pods []*v1.Pod) (*schedulingv1beta1.PodGroup, error)
```

**Replace the body** with suspend/resume-aware logic. The key insight is:

- **Suspended Job** (`jobSuspended(job) == true`): discover the PodGroup (if any), delete it if controller-owned, return `(nil, err)`.
- **Resuming/running Job** (`jobSuspended(job) == false`): the existing creation logic, but with a modified `canCreate` rule for the PodGroup.

The `isNewJob` function currently returns `false` when `JobSuspended` condition is present, which correctly prevents creating a PodGroup for a suspended Job. However, on resume, `isNewJob` still returns `false` (the `JobSuspended` condition remains in status as `ConditionFalse` after resume, but the condition *type* is still present). We need to allow PodGroup creation on resume even when `isNewJob` is false.

**The correct rule for PodGroup creation eligibility on resume:**
- `canCreatePodGroup = isNewJob(job, pods) || isResuming(job, pods)`
- Where `isResuming` = `!jobSuspended(job) && hasSuspendedCondition(job) && len(pods) == 0`

Actually, re-reading the spec more carefully: the resume path should simply check whether the PodGroup is absent and the Job is not suspended. The `isNewJob` gate is for preventing creation for Jobs that predate the feature gate. For a resuming Job, the Workload already exists (it was created before the first suspend), so we know the Job is feature-gate-eligible.

**Revised approach — separate `canCreateWorkload` from `canCreatePodGroup`:**

```go
func (jm *Controller) ensureWorkloadAndPodGroup(ctx context.Context, job *batch.Job, pods []*v1.Pod) (*schedulingv1beta1.PodGroup, error) {
    mode := getManagementMode(job)
    if mode == manageNone {
        return nil, nil
    }

    newJob := isNewJob(job, pods)
    suspended := jobSuspended(job)

    // Case 1 - manage the PodGroup only (delegated mode).
    if mode == managePodGroupOnly {
        return jm.getOrCreateDelegatedPodGroupWithSuspend(ctx, job, newJob, suspended)
    }

    // Case 2 - manage both Workload and PodGroup (root Job).
    // The Workload is always created for new Jobs (including Jobs created suspended).
    // It is NEVER deleted.
    wl, err := jm.getOrCreateWorkload(ctx, job, newJob)
    if err != nil || wl == nil {
        return nil, err
    }

    templateName := wl.Spec.PodGroupTemplates[0].Name

    // On suspend: delete the controller-owned PodGroup to release resources.
    if suspended {
        pgName := workloadbuilder.GeneratePodGroupName(wl.Name, templateName, job.UID)
        pg, err := jm.getPodGroup(job.Namespace, pgName)
        if err != nil {
            return nil, err
        }
        _, err = jm.deletePodGroupIfOwned(ctx, job, pg)
        if err != nil {
            return nil, err
        }
        // Workload is retained; sync minCount even while suspended.
        if err := jm.syncGangMinCount(ctx, job, wl, nil); err != nil {
            return nil, err
        }
        return nil, nil
    }

    // On resume or normal run: canCreate for PodGroup is true when:
    //   (a) this is a new Job (never had pods), OR
    //   (b) the Job is resuming (has JobSuspended condition, no pods now).
    // The Workload existing already proves feature-gate eligibility.
    canCreatePG := newJob || canCreatePodGroupOnResume(job, pods)

    pg, err := jm.getOrCreatePodGroup(ctx, job, wl, templateName, canCreatePG, true)
    if err != nil {
        return nil, err
    }

    // If PodGroup is terminating (previous delete not yet complete), wait.
    if pg != nil && pg.DeletionTimestamp != nil {
        return nil, nil
    }

    // Propagate gang minCount changes (elastic scaling).
    if err := jm.syncGangMinCount(ctx, job, wl, pg); err != nil {
        return nil, err
    }
    return pg, nil
}
```

### 4.3 New helper: `canCreatePodGroupOnResume`

```go
// canCreatePodGroupOnResume returns true when a Job that was previously
// suspended is now resuming and has no pods. The Workload already exists
// (created before the first suspend), so the Job is known to be eligible.
// This allows the PodGroup to be recreated from the retained Workload.
func canCreatePodGroupOnResume(job *batch.Job, pods []*v1.Pod) bool {
    if len(pods) != 0 {
        return false
    }
    // The JobSuspended condition (any status) indicates the Job has been
    // through at least one suspend cycle.
    return findConditionByType(job.Status.Conditions, batch.JobSuspended) != nil
}
```

### 4.4 Modify `getOrCreateDelegatedPodGroup` for suspend

The delegated mode also needs suspend handling. Refactor `getOrCreateDelegatedPodGroup` to accept a `suspended bool` parameter (or add a new wrapper `getOrCreateDelegatedPodGroupWithSuspend`):

```go
func (jm *Controller) getOrCreateDelegatedPodGroupWithSuspend(ctx context.Context,
    job *batch.Job, canCreate bool, suspended bool) (*schedulingv1beta1.Pod