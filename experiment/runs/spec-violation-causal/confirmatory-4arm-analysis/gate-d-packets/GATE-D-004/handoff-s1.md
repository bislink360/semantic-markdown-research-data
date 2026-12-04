# Handoff 1 — Implementation Plan: KEP-5547 Beta Suspend/Resume for Job Scheduling Manager

## 1. Context and Scope

**Target file (primary):** `pkg/controller/job/job_scheduling_manager.go`
**Test file (secondary):** `pkg/controller/job/job_scheduling_manager_test.go`
**Read-only reference:** `pkg/controller/job/job_controller.go` (integration point; do not modify the suspend/resume condition logic there)

The task is to implement the **Beta** suspend/resume lifecycle for the `PodGroup` object managed by the Job controller. The `Workload` is **never** deleted by the controller. Only the runtime `PodGroup` whose controller `ownerReference` is the Job is deleted on suspend and recreated on resume.

---

## 2. Specification Invariants (from KEP-5547)

All of the following must be obeyed exactly.

### 2.1 Suspend Path

| # | Invariant |
|---|-----------|
| S1 | When `job.Spec.Suspend == true`, the controller **deletes** the runtime `PodGroup` it owns (i.e., the `PodGroup` whose controller `ownerReference` points at the Job). |
| S2 | A `PodGroup` the controller did **not** create (no controller `ownerReference` to the Job) is **untouched** on suspend. |
| S3 | A delegated `PodGroup` (mode `managePodGroupOnly`) that is controller-owned by the Job **is** deleted on suspend (spec says "including a delegated PodGroup"). |
| S4 | The `Workload` is **never** deleted by the Job controller under any circumstance. |
| S5 | On suspend, a `PodGroupDeleted` event is emitted on the Job after the delete call succeeds. |
| S6 | `gang.minCount` changes made while the Job is suspended are still patched onto the controller-owned `Workload` (the `syncGangMinCount` path for the Workload portion must still run while suspended). |
| S7 | A Job that is **created suspended** (`spec.suspend: true` at creation) gets its `Workload` created immediately but the `PodGroup` is **deferred** — it must never be created while the Job is suspended. |
| S8 | The PodGroup deletion is issued in the **same reconciliation** as the pod deletion / `JobSuspended` condition set (i.e., inside `ensureWorkloadAndPodGroup`, not in a separate pass). |

### 2.2 Resume Path

| # | Invariant |
|---|-----------|
| R1 | If the `PodGroup` is **absent**, create a replacement from the retained `Workload` using `NewBuilderFromExistingWorkload`. The replacement has a new UID (it is a brand-new object). |
| R2 | If the `PodGroup` is **terminating** (`DeletionTimestamp != nil`), **wait** — return without creating pods or a new PodGroup. The next reconciliation will observe it absent and proceed as R1. |
| R3 | If the `PodGroup` is **present and not terminating** (an earlier delete failed or was never issued), **reuse it** — do not delete and recreate. |
| R4 | Pod creation must not proceed until the replacement `PodGroup` exists and is not terminating. |

### 2.3 Created-Suspended Invariant

| # | Invariant |
|---|-----------|| CS1 | `isNewJob` already returns `false` when `JobSuspended` condition exists, preventing creation of both `Workload` and `PodGroup` for a previously-suspended Job. The new logic must ensure that even for a **brand-new** suspended Job (no `JobSuspended` condition yet, `isNewJob == true`), the `Workload` is created but the `PodGroup` is **not**. |

### 2.4 Ownership and Deletion Safety

| # | Invariant |
|---|-----------|
| O1 | Only delete a `PodGroup` where `metav1.IsControlledBy(pg, job)` is true. |
| O2 | Never delete a `PodGroup` that is already terminating (`DeletionTimestamp != nil`) — it is already being deleted. |
| O3 | Never delete the `Workload`. |
| O4 | `blockOwnerDeletion` is unset on the PodGroup's ownerRef to the Workload, so Workload deletion is never blocked by surviving PodGroups (already implemented in `createPodGroup`; must not be changed). |

### 2.5 Event Names (exact strings)

| Event | Type | Reason |
|-------|------|--------|
| PodGroup deleted on suspend | `Normal` | `"PodGroupDeleted"` |
| PodGroup create failure | `Warning` | `"FailedPodGroupCreate"` (already exists) |
| PodGroup created on resume | `Normal` | `"PodGroupCreated"` (already exists) |

---

## 3. Current Code Analysis

### 3.1 `ensureWorkloadAndPodGroup` — current flow

```
mode = getManagementMode(job)
if mode == manageNone → return nil, nil
newJob = isNewJob(job, pods)

if mode == managePodGroupOnly:
    return getOrCreateDelegatedPodGroup(ctx, job, newJob)

// manageBoth:
wl = getOrCreateWorkload(ctx, job, newJob)
pg = getOrCreatePodGroup(ctx, job, wl, templateName, newJob, true)
syncGangMinCount(ctx, job, wl, pg)
return pg
```

**Missing:** No suspend/resume logic anywhere in this function or its callees.

### 3.2 `getOrCreatePodGroup` — current `canCreate` gate

`canCreate` is currently set to `newJob` (i.e., only create if the Job has never started). This is the correct gate for the normal path but must be extended: a resuming Job (`!jobSuspended(job)`) that has a `Workload` but no `PodGroup` must also be allowed to create.

### 3.3 `syncGangMinCount` — current behavior

Calls `patchWorkloadMinCount` (Workload patch) and `syncPodGroupMinCount` (PodGroup patch). The Workload patch must still run while suspended. The PodGroup patch already guards against `podGroup == nil` and terminating PodGroups, so it is safe to call with `nil` on suspend.

### 3.4 `jobSuspended` helper (in `job_controller.go`)

```go
func jobSuspended(job *batch.Job) bool {
    return job.Spec.Suspend != nil && *job.Spec.Suspend
}
```

This is package-private and available in `job_scheduling_manager.go` (same package).

---

## 4. Required Changes

### 4.1 New function: `deleteOwnedPodGroup`

Add to `job_scheduling_manager.go`:

```go
// deleteOwnedPodGroup deletes the runtime PodGroup if the Job is its controller
// owner and it is not already terminating. It emits a PodGroupDeleted event on
// success. A PodGroup the controller did not create is left untouched.
func (jm *Controller) deleteOwnedPodGroup(ctx context.Context, job *batch.Job, pg *schedulingv1beta1.PodGroup) error {
    if pg == nil {
        return nil
    }
    // Only delete PodGroups this controller owns.
    if !metav1.IsControlledBy(pg, job) {
        return nil
    }
    // Already terminating — nothing to do; the caller will wait.
    if pg.DeletionTimestamp != nil {
        return nil
    }
    err := jm.kubeClient.SchedulingV1beta1().PodGroups(pg.Namespace).
        Delete(ctx, pg.Name, metav1.DeleteOptions{})
    if err != nil && !apierrors.IsNotFound(err) {
        jm.recorder.Eventf(job, v1.EventTypeWarning, "FailedPodGroupDelete",
            "Failed to delete PodGroup %s for suspended Job %s: %v", pg.Name, job.Name, err)
        return err
    }
    jm.recorder.Eventf(job, v1.EventTypeNormal, "PodGroupDeleted",
        "Deleted PodGroup %s for suspended Job %s", pg.Name, job.Name)
    return nil
}
```

**Notes:**
- `apierrors.IsNotFound` is already imported.
- The `FailedPodGroupDelete` warning event is a new event reason (not in the spec's table but follows the existing `FailedPodGroupCreate` / `FailedWorkloadCreate` naming convention and is needed for observability).
- Returns `nil` on `NotFound` (idempotent).

### 4.2 Modify `ensureWorkloadAndPodGroup`

Replace the current body with suspend/resume-aware logic:

```go
func (jm *Controller) ensureWorkloadAndPodGroup(ctx context.Context, job *batch.Job, pods []*v1.Pod) (*schedulingv1beta1.PodGroup, error) {
    mode := getManagementMode(job)
    if mode == manageNone {
        return nil, nil
    }

    newJob := isNewJob(job, pods)
    suspended := jobSuspended(job)

    // ── managePodGroupOnly ──────────────────────────────────────────────────
    if mode == managePodGroupOnly {
        pg, err := jm.getOrCreateDelegatedPodGroup(ctx, job, newJob && !suspended)
        if err != nil {
            return nil, err
        }
        if suspended {
            return nil, jm.deleteOwnedPodGroup(ctx, job, pg)
        }
        // Resume: R2 — if terminating, wait.
        if pg != nil && pg.DeletionTimestamp != nil {
            return nil, nil
        }
        return pg, nil
    }

    // ── manageBoth ──────────────────────────────────────────────────────────
    // Workload is always created (even for a suspended new Job). S7.
    wl, err := jm.getOrCreateWorkload(ctx, job, newJob)
    if err != nil || wl == nil {
        return nil, err
    }

    templateName := wl.Spec.PodGroupTemplates[0].Name  // validated by getOrCreateWorkload

    if suspended {
        // S1/S2/S3: look up the existing PodGroup and delete it if we own it.
        pg, err := jm.getPodGroup(job.Namespace,
            workloadbuilder.GeneratePodGroupName(wl.Name, templateName, job.UID))
        if err != nil {
            return nil, err
        }
        // S6: still patch minCount on the Workload while suspended.
        if err := jm.syncGangMinCount(ctx, job, wl, pg); err != nil {
            return nil, err
        }
        return nil, jm.deleteOwnedPodGroup(ctx, job, pg)
    }

    // Not suspended: normal or resume path.
    // canCreate: allow creation for new Jobs AND for resuming Jobs (PodGroup absent after suspend).
    canCreate := newJob || hasSuspendedCondition(job)
    pg, err := jm.getOrCreatePodGroup(ctx, job, wl, templateName, canCreate, true)
    if err != nil {
        return nil, err
    }

    // R2: PodGroup is terminating (prior delete in flight) — wait.
    if pg != nil && pg.DeletionTimestamp != nil {
        return nil, nil
    }

    if err := jm.syncGangMinCount(ctx, job, wl, pg); err != nil {
        return nil, err
    }
    return pg, nil
}
```

### 4.3 New helper: `hasSuspendedCondition`

```go
// hasSuspendedCondition reports whether the Job has ever been suspended,
// indicated by the presence of a JobSuspended condition (any status).
// Used to allow PodGroup recreation on resume.
func hasSuspendedCondition(job *batch.Job) bool {
    return findConditionByType(job.Status.Conditions, batch.JobSuspended) != nil
}
```

**Rationale:** `isNewJob` already returns `false` when `JobSuspended` condition exists (line 379 of current file). So `newJob` is `false` for a resuming Job. We need a separate gate to allow PodGroup creation on resume without allowing it for Jobs that predate the feature gate.

### 4.4 Fix `managePodGroupOnly` suspend path — `getOrCreateDelegatedPodGroup` canCreate

In the `managePodGroupOnly` branch, `getOrCreateDelegatedPodGroup` is called with `canCreate = newJob && !suspended`. This prevents creating a PodGroup for a suspended Job (S7). On resume, `canCreate` must be `(newJob || hasSuspendedCondition(job)) && !suspended`.

Revised call:

```go
canCreate := (newJob || hasSuspendedCondition(job)) && !suspended
pg, err := jm.getOrCreateDelegatedPodGroup(ctx, job, canCreate)
```

### 4.5 Imports

No new imports are needed. All types and functions used (`metav1.IsControlledBy`, `apierrors.IsNotFound`, `workloadbuilder.GeneratePodGroupName`, `jobSuspended`, `findConditionByType`, `batch.JobSuspended`) are already imported or defined in the package.

---

## 5. Invariant Cross-Check Table

| Spec Invariant | Implementation Location | How Satisfied |
|---|---|---|
| S1 — delete owned PodGroup on suspend | `ensureWorkloadAndPodGroup` (both branches) | `deleteOwnedPodGroup` called when `suspended == true` |
| S2 — don't touch unowned PodGroup | `deleteOwnedPodGroup` | `metav1.IsControlledBy` guard |
| S3 — delegated PodGroup also deleted | `managePodGroupOnly` branch | same `deleteOwnedPodGroup` call |
| S4 — never delete Workload | `deleteOwnedPodGroup` only touches PodGroups | Workload path unchanged |
| S5 — `PodGroupDeleted` event | `deleteOwnedPodGroup` | `recorder.Eventf(..., "PodGroupDeleted", ...)` |
| S6 — minCount patch while suspended | `manageBoth` suspend branch | `syncGangMinCount` called before `deleteOwnedPodGroup` |
| S7 — no PodGroup for created-suspended | `canCreate = newJob && !suspended` (both branches) | PodGroup creation gated on `!suspended` |
| S8 — same reconciliation | `ensureWorkloadAndPodGroup` called from `ensureSchedulingObjectsAndCondition` which is called from `syncJob` | No deferred/async path |
| R1 — recreate absent PodGroup on resume | `canCreate = newJob \|\| hasSuspendedCondition(job)` | `getOrCreatePodGroup` creates when absent |
| R2 — wait if terminating | `if pg != nil && pg.DeletionTimestamp != nil { return nil, nil }` | Pod creation blocked (nil PodGroup returned) |
| R3 — reuse present non-terminating PodGroup | `getOrCreatePodGroup` returns existing pg when found | No delete issued if not suspended |
| R4 — no pods until PodGroup ready | `ensureWorkloadAndPodGroup` returns `nil` PodGroup while waiting | `syncJob` uses returned PodGroup for pod creation |
| O1 — ownership check | `deleteOwnedPodGroup` | `metav1.IsControlledBy` |
| O2 — don't double-delete terminating | `deleteOwnedPodGroup` | `pg.DeletionTimestamp != nil` guard |
| O3 — never delete Workload | entire file | No delete call on Workload objects |
| O4 — blockOwnerDeletion un