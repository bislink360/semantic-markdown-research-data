# Handoff 1 — Implementation Plan: KEP-5547 Job Suspend/Resume PodGroup Lifecycle

## 1. Context & Motivation

KEP-5547 defines the **Beta suspend/resume lifecycle** for Job-managed `Workload` and `PodGroup` objects. The current code in `pkg/controller/job/job_scheduling_manager.go` creates and discovers scheduling objects but **never deletes a PodGroup on suspend** and **never recreates it on resume**. This means a suspended Job continues to hold gang-scheduling resources indefinitely, which is the core defect to fix.

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/controller/job/job_scheduling_manager.go` | **Primary target** — all new logic lives here |
| `pkg/controller/job/job_scheduling_manager_test.go` | **Primary test target** — new test cases required |
| `pkg/controller/job/job_controller.go` | **Read-only reference** — call-site for `ensureWorkloadAndPodGroup`; no changes needed |

---

## 3. Precise Behavioral Specification

### 3.1 Suspend Path — Delete the PodGroup

**Trigger:** `jobSuspended(job) == true` AND the controller manages a PodGroup for this Job (i.e., `getManagementMode(job) != manageNone`).

**Required behavior:**

1. Look up the existing PodGroup by its deterministic name (same lookup as `getOrCreatePodGroup` uses today).
2. If the PodGroup exists **and** `metav1.IsControlledBy(pg, job)` is true (the Job is the controller owner):
   - Issue `kubeClient.SchedulingV1beta1().PodGroups(ns).Delete(ctx, pg.Name, metav1.DeleteOptions{})`.
   - Ignore `apierrors.IsNotFound` — idempotent.
   - On any other error, return it so the sync loop retries.
   - Emit a `Normal` event on the Job: reason `"PodGroupDeleted"`, message `"Deleted PodGroup %s for suspended Job %s"`.
3. If the PodGroup exists but is **not** controller-owned by this Job (BYO PodGroup): **do not delete it** — leave it untouched.
4. If the PodGroup does not exist: no-op (already gone).
5. Return `(nil, nil)` — a suspended Job must not return a non-nil PodGroup to the sync loop (pods must not be created referencing a deleted PodGroup).
6. The **Workload is retained** — do not delete it on suspend. The Workload is the durable scheduling intent record; only the runtime PodGroup (which holds the resource reservation) is released.

**Where to implement:** A new private method `deletePodGroupIfControllerOwned(ctx, job) error` called from `ensureWorkloadAndPodGroup` at the top of the function, before any create logic.

### 3.2 Resume Path — Recreate the PodGroup

**Trigger:** `jobSuspended(job) == false` AND the controller manages scheduling objects.

**Required behavior:**

1. The existing `ensureWorkloadAndPodGroup` flow already handles this correctly **for the Workload** (it is retained, so `getOrCreateWorkload` finds it).
2. For the PodGroup: `getOrCreatePodGroup` already calls `createPodGroup` when `pg == nil && canCreate`. The `canCreate` flag is `isNewJob(job, pods)`.
3. **Problem:** `isNewJob` returns `false` for a previously-suspended Job (because `findConditionByType(job.Status.Conditions, batch.JobSuspended) != nil`), so `canCreate` is `false` and the PodGroup is never recreated.
4. **Fix:** Introduce a separate `canRecreatePodGroup` flag that is `true` when the Job is **not** suspended AND a `JobSuspended=True` condition exists in the status (i.e., the Job was previously suspended and has now been resumed). Pass this flag to `getOrCreatePodGroup` in place of `canCreate` for the PodGroup creation step only.

**Exact logic for the new flag:**

```go
// canRecreatePodGroup is true when the Job was previously suspended
// (has a JobSuspended condition) and is now active (not suspended).
// This allows the PodGroup to be recreated after a resume without
// treating the Job as "new" (which would also recreate the Workload).
func canRecreatePodGroupAfterResume(job *batch.Job) bool {
    return !jobSuspended(job) &&
        findConditionByType(job.Status.Conditions, batch.JobSuspended) != nil
}
```

In `ensureWorkloadAndPodGroup`, the PodGroup creation gate becomes:

```go
canCreatePG := isNewJob(job, pods) || canRecreatePodGroupAfterResume(job)
```

The Workload creation gate remains `isNewJob(job, pods)` only — the Workload is never recreated, only discovered.

### 3.3 Delegated Mode (`managePodGroupOnly`)

The same suspend/resume rules apply:
- On suspend: delete the controller-owned PodGroup if it exists.
- On resume: `getOrCreateDelegatedPodGroup` already calls `getOrCreatePodGroup(ctx, job, parentWorkload, template.Name, canCreate, false)`. The `canCreate` argument must be updated to `isNewJob(job, pods) || canRecreatePodGroupAfterResume(job)`.

### 3.4 `manageNone` Mode

No changes. Return `(nil, nil)` immediately as today.

---

## 4. New Method: `deletePodGroupIfControllerOwned`

```go
// deletePodGroupIfControllerOwned deletes the runtime PodGroup for the Job
// when the Job is the controller owner. It is called on Job suspend to release
// gang-scheduling resources while retaining the Workload.
// Returns nil when the PodGroup does not exist or is not controller-owned.
func (jm *Controller) deletePodGroupIfControllerOwned(
    ctx context.Context, job *batch.Job, pgName string) error {

    pg, err := jm.getPodGroup(job.Namespace, pgName)
    if err != nil {
        return err
    }
    if pg == nil || !metav1.IsControlledBy(pg, job) {
        return nil
    }
    if pg.DeletionTimestamp != nil {
        // Already terminating; nothing to do.
        return nil
    }
    err = jm.kubeClient.SchedulingV1beta1().PodGroups(job.Namespace).
        Delete(ctx, pg.Name, metav1.DeleteOptions{})
    if err != nil && !apierrors.IsNotFound(err) {
        jm.recorder.Eventf(job, v1.EventTypeWarning, "FailedPodGroupDelete",
            "Failed to delete PodGroup %s for suspended Job %s: %v",
            pg.Name, job.Name, err)
        return err
    }
    jm.recorder.Eventf(job, v1.EventTypeNormal, "PodGroupDeleted",
        "Deleted PodGroup %s for suspended Job %s", pg.Name, job.Name)
    return nil
}
```

---

## 5. Updated `ensureWorkloadAndPodGroup` Control Flow

```
ensureWorkloadAndPodGroup(ctx, job, pods):
  mode = getManagementMode(job)
  if mode == manageNone:
    return nil, nil

  if jobSuspended(job):
    pgName = computePodGroupName(job, mode)   // see §6
    err = deletePodGroupIfControllerOwned(ctx, job, pgName)
    return nil, err                            // always nil PodGroup on suspend

  canCreatePG = isNewJob(job, pods) || canRecreatePodGroupAfterResume(job)

  if mode == managePodGroupOnly:
    return getOrCreateDelegatedPodGroup(ctx, job, canCreatePG)

  // mode == manageBoth
  wl, err = getOrCreateWorkload(ctx, job, isNewJob(job, pods))  // Workload gate unchanged
  if err != nil || wl == nil:
    return nil, err
  pg, err = getOrCreatePodGroup(ctx, job, wl, wl.Spec.PodGroupTemplates[0].Name, canCreatePG, true)
  if err != nil:
    return nil, err
  err = syncGangMinCount(ctx, job, wl, pg)
  return pg, err
```

---

## 6. PodGroup Name Computation for Suspend Path

The suspend path needs the PodGroup name **before** the Workload is looked up (to avoid unnecessary API calls). The name is deterministic:

- **`manageBoth` mode:** `workloadbuilder.GeneratePodGroupName(workloadbuilder.GenerateWorkloadName(job.Name, job.UID), podGroupTemplateName(job), job.UID)`
- **`managePodGroupOnly` mode:** Requires the Workload name from the annotation. If `job.Annotations[apischeduling.WorkloadNameAnnotation]` is empty, skip deletion (the Job is already blocked; the PodGroup could not have been created).

Introduce a helper:

```go
// podGroupNameForJob returns the deterministic PodGroup name for the Job
// given the Workload name and template name. Returns "" if inputs are empty.
func podGroupNameForJob(workloadName, templateName string, jobUID types.UID) string {
    if workloadName == "" || templateName == "" {
        return ""
    }
    return workloadbuilder.GeneratePodGroupName(workloadName, templateName, jobUID)
}
```

For `manageBoth`, the workload name is always `workloadbuilder.GenerateWorkloadName(job.Name, job.UID)` and the template name is always `podGroupTemplateName(job)` — both are pure functions of the Job spec, no API call needed.

For `managePodGroupOnly`, the workload name comes from `job.Annotations[apischeduling.WorkloadNameAnnotation]` and the template name from `job.Annotations[apischeduling.GroupTemplateNameAnnotation]`.

---

## 7. Invariants That Must Be Preserved

| # | Invariant |
|---|---|
| I-1 | **Workload is never deleted on suspend.** Only the PodGroup is deleted. The Workload is the durable record of scheduling intent and must survive the suspend/resume cycle. |
| I-2 | **BYO PodGroups are never deleted.** `deletePodGroupIfControllerOwned` must check `metav1.IsControlledBy(pg, job)` before issuing any delete. |
| I-3 | **`ensureWorkloadAndPodGroup` returns `(nil, nil)` when the Job is suspended.** The sync loop must not receive a non-nil PodGroup for a suspended Job, as that would cause pods to be created referencing a deleted PodGroup. |
| I-4 | **`isNewJob` gate for Workload creation is unchanged.** A resumed Job must not trigger Workload recreation; only PodGroup recreation is allowed. |
| I-5 | **Idempotency.** If the PodGroup is already gone (NotFound) or already terminating (DeletionTimestamp set), the delete path is a no-op. If the PodGroup already exists on resume, `getOrCreatePodGroup` returns it without creating a duplicate. |
| I-6 | **`manageNone` mode is completely unaffected.** No scheduling object operations occur when the feature gate is off or the Job has a BYO PodGroup via `spec.template.spec.schedulingGroup`. |
| I-7 | **`syncGangMinCount` is not called on suspend.** It is only called in the non-suspended `manageBoth` path after both objects are confirmed present. |
| I-8 | **Error propagation.** Any API error from the delete call must be returned to the caller so the sync loop retries with backoff. Do not swallow errors. |
| I-9 | **Events are emitted on state transitions only.** `PodGroupDeleted` is emitted only when a delete is actually issued (not on NotFound or already-terminating). `PodGroupCreated` is already emitted by `createPodGroup`. |
| I-10 | **`canRecreatePodGroupAfterResume` must not allow PodGroup creation for a Job that was never suspended.** The condition `findConditionByType(..., batch.JobSuspended) != nil` ensures this — a brand-new Job has no `JobSuspended` condition. |
| I-11 | **Delegated mode (`managePodGroupOnly`) follows the same suspend/delete and resume/recreate rules as `manageBoth`.** The parent Workload is never touched. |
| I-12 | **`schedulingBlockedError` is not returned from the suspend path.** If the PodGroup name cannot be computed (empty annotations in delegated mode), the suspend path silently skips deletion and returns `(nil, nil)`. |

---

## 8. Required New Tests in `job_scheduling_manager_test.go`

All tests use `newControllerWithSchedulingInformers` and the existing fixture helpers.

### 8.1 `TestEnsureWorkloadAndPodGroup` — new table cases

| Case name | Setup | Expected |
|---|---|---|
| `"suspended Job with existing controller-owned PodGroup deletes it"` | Job with `Spec.Suspend=true`, existing Workload + PodGroup (controller-owned by Job) | `pg == nil`, PodGroup deleted from API, Workload still exists |
| `"suspended Job with BYO PodGroup does not delete it"` | Job with `Spec.Suspend=true`, existing PodGroup with no controller ownerRef | `pg == nil`, PodGroup still exists in API |
| `"suspended Job with no PodGroup is a no-op"` | Job with `Spec.Suspend=true`, existing Workload, no PodGroup | `pg == nil`, no error |
| `"resumed Job recreates the PodGroup"` | Job with `Spec.Suspend=false`, `JobSuspended=True` condition in status, existing Workload, no PodGroup | `pg != nil`, PodGroup created |
| `"resumed Job reuses existing PodGroup"` | Job with `Spec.Suspend=false`, `JobSuspended=True` condition, existing Workload + PodGroup | `pg != nil`, no duplicate created |
| `"suspended delegated Job deletes its PodGroup"` | Delegated Job with `Spec.Suspend=true`, existing parent Workload + controller-owned PodGroup | `pg == nil`, PodGroup deleted |
| `"resumed delegated Job recreates its PodGroup"` | Delegated Job with `Spec.Suspend=false`, `JobSuspended=True` condition, existing parent Workload, no PodGroup | `pg != nil`, PodGroup created |
| `"PodGroup delete error propagates on suspend"` | Job suspended, existing controller-owned PodGroup, delete reactor returns error | error returned, non-nil |

### 8.2 `TestDeletePodGroupIfControllerOwned` — standalone unit test

Test the new method directly:
- PodGroup exists, controller-owned → deleted, nil error.
- PodGroup exists, not controller-owned → not deleted, nil error.
- PodGroup does not exist → nil error.
- PodGroup exists, already terminating (DeletionTimestamp set) → not deleted again, nil error.
- API delete returns non-NotFound error → error propagated.

### 8.3 `TestCanRecreatePodGroupAfterResume` — unit test

- Job not suspended, no `JobSuspended` condition → `false`.
- Job suspended, `JobSuspended=True` condition → `false` (suspended, not resumed).
- Job not suspended, `JobSuspended=True` condition → `true`.
- Job not suspended, `JobSuspended=False` condition → `false` (condition present but False means it was already resumed and re-recorded).

---

## 9. Implementation Checklist for the Implementer

1. **Add** `canRecreatePodGroupAfterResume(job *batch.Job) bool` as a package-level function in