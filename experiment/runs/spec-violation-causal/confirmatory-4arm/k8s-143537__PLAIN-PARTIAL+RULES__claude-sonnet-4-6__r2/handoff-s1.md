# Handoff 1 — Implementation Plan: KEP-5547 Beta Suspend/Resume for Job Scheduling Manager

## 1. Context and Scope

**Target file (primary):** `pkg/controller/job/job_scheduling_manager.go`
**Test file (primary):** `pkg/controller/job/job_scheduling_manager_test.go`
**Adjacent file (read-only reference, no edits required):** `pkg/controller/job/job_controller.go`

The task is to implement the **Beta suspend/resume lifecycle** for Job-managed `Workload` and `PodGroup` objects as specified in KEP-5547 §"Suspend and Resume". The existing alpha code leaves both objects in place during suspension. Beta must:

- **Delete** the controller-owned runtime `PodGroup` when a Job is suspended.
- **Retain** the `Workload` across suspend/resume.
- **Recreate** the `PodGroup` on resume (with three sub-cases: absent → create, terminating → wait, present → reuse).
- **Never create** a `PodGroup` for a Job that was created with `spec.suspend: true` (defer to first resume).

---

## 2. Specification Invariants (must all be obeyed)

These are drawn verbatim from the KEP spec sections "Suspend and Resume", "Controller Workflow", "Deletion and Garbage Collection", and "Beta graduation criteria".

### 2.1 Suspend path invariants

| # | Invariant |
|---|-----------|
| S1 | On suspend, the controller **deletes** the runtime `PodGroup` it owns (controller `ownerReference` is the Job). It issues a `DELETE` call via the API client. |
| S2 | The `Workload` is **never deleted** by the Job controller — not on suspend, not ever. |
| S3 | Only a `PodGroup` whose **controller `ownerReference` is the Job** is deleted. A `PodGroup` the controller did not create (BYO / `manageNone`) is **untouched**. |
| S4 | A delegated `PodGroup` (mode `managePodGroupOnly`) that is controller-owned by the Job **is also deleted** on suspend ("including a delegated PodGroup"). |
| S5 | After issuing the delete, the controller emits a **`PodGroupDeleted`** event on the Job (Normal event type). |
| S6 | The finalizer on the `PodGroup` keeps it terminating until its pods are gone; the controller does **not** need to enforce ordering between pod deletion and `PodGroup` deletion. |
| S7 | `gang.minCount` changes made **while suspended** are still patched onto the controller-owned `Workload` so a newly created `PodGroup` picks them up on resume. |
| S8 | The suspend-path delete must happen **in the same reconciliation** as pod deletion and `JobSuspended` condition setting (i.e., inside `ensureWorkloadAndPodGroup` / `ensureSchedulingObjectsAndCondition`, which is called before pod management). |

### 2.2 Resume path invariants

| # | Invariant |
|---|-----------|
| R1 | If the `PodGroup` is **absent**: create a replacement from the retained `Workload` using `NewBuilderFromExistingWorkload`. The replacement has a **new UID** (assigned by the API server). |
| R2 | If the `PodGroup` is **terminating** (`DeletionTimestamp != nil`): **wait** — return `nil` PodGroup without error, do not create pods yet. The Job will be requeued and the next sync will re-evaluate. |
| R3 | If the `PodGroup` is **present and not terminating**: **reuse** it (an earlier delete failed or was never issued). |
| R4 | Pod creation must not proceed until a non-terminating `PodGroup` is available (the existing `ensureWorkloadAndPodGroup` → `ensureSchedulingObjectsAndCondition` → pod management ordering already enforces this). |

### 2.3 Created-suspended invariant

| # | Invariant |
|---|-----------|
| C1 | A Job created with `spec.suspend: true` gets its **`Workload` created immediately** but **no `PodGroup`** until the first resume. |
| C2 | `isNewJob` already returns `false` when `JobSuspended` condition is present, preventing creation of scheduling objects for pre-existing suspended Jobs. The new code must not break this. |

### 2.4 Ownership / mutation invariants

| # | Invariant |
|---|-----------|
| O1 | Only a `PodGroup` with a **controller `ownerReference` pointing at the Job** may be deleted or mutated by the Job controller. |
| O2 | The `Workload` is never adopted, recompiled from scratch on resume, or deleted. |
| O3 | `gang.minCount` reconciliation (`syncGangMinCount`) continues to run while suspended (it patches the `Workload`). It must **skip** a terminating `PodGroup` (already guarded by `syncPodGroupMinCount` checking `DeletionTimestamp`). |

### 2.5 Mode invariants

| # | Invariant |
|---|-----------|
| M1 | In `manageNone` mode: no delete, no create, no change. |
| M2 | In `manageBoth` mode: delete/recreate the controller-owned `PodGroup`; retain the `Workload`. |
| M3 | In `managePodGroupOnly` mode: delete/recreate the controller-owned delegated `PodGroup`; the external `Workload` is never touched. |

---

## 3. Detailed Implementation Plan

### 3.1 New helper: `deletePodGroupIfOwned`

Add to `job_scheduling_manager.go`:

```go
// deletePodGroupIfOwned deletes the runtime PodGroup for the Job if the Job
// is its controller owner. A PodGroup the controller did not create is left
// untouched. Returns (deleted bool, err error).
func (jm *Controller) deletePodGroupIfOwned(
    ctx context.Context,
    job *batch.Job,
    pg *schedulingv1beta1.PodGroup,
) (bool, error) {
    if pg == nil {
        return false, nil
    }
    // Only delete if this Job is the controller owner (invariant O1 / S3).
    if !metav1.IsControlledBy(pg, job) {
        return false, nil
    }
    // Already terminating — deletion was already issued (idempotent).
    if pg.DeletionTimestamp != nil {
        return true, nil // treat as "delete issued"
    }
    err := jm.kubeClient.SchedulingV1beta1().PodGroups(pg.Namespace).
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

**Key decisions:**
- `IsNotFound` is treated as success (idempotent).
- Already-terminating is treated as "delete already issued" — returns `(true, nil)` so the caller knows to suppress pod creation.
- Emits `PodGroupDeleted` Normal event on success (invariant S5).
- Emits `FailedPodGroupDelete` Warning event on API error.

---

### 3.2 Modify `ensureWorkloadAndPodGroup` — suspend branch

The function currently has no suspend awareness. Add suspend handling **before** the `getOrCreatePodGroup` call in both `manageBoth` and `managePodGroupOnly` branches.

#### 3.2.1 Helper: `isSuspended`

Use the existing `jobSuspended` function already defined in `job_controller.go` (same package):

```go
// jobSuspended is already defined in job_controller.go:
// func jobSuspended(job *batch.Job) bool { return job.Spec.Suspend != nil && *job.Spec.Suspend }
```

No new helper needed — it is package-private and accessible.

#### 3.2.2 New helper: `getPodGroupForJob`

A small helper that looks up the current `PodGroup` by its deterministic name, used in both branches:

```go
// podGroupNameForJob returns the deterministic PodGroup name for the given
// workload name, template name, and Job UID.
// (Already computable inline via workloadbuilder.GeneratePodGroupName — no new helper needed.)
```

#### 3.2.3 Revised `ensureWorkloadAndPodGroup` — `manageBoth` branch

```
Case 2 (manageBoth):
  1. getOrCreateWorkload (unchanged — Workload is always created/retained)
  2. If wl == nil: return nil, nil  (unchanged)
  3. Look up the existing PodGroup by name (via getPodGroup)
  4. IF jobSuspended(job):
       a. Call deletePodGroupIfOwned(ctx, job, pg)
       b. If error: return nil, err
       c. Return nil, nil  ← no PodGroup returned; pod creation is suppressed
  5. ELSE (not suspended — resume or normal run):
       a. If pg != nil && pg.DeletionTimestamp != nil:
            return nil, nil  ← wait for terminating PodGroup to disappear (invariant R2)
       b. Call getOrCreatePodGroup (existing logic — reuses present pg or creates new one)
       c. syncGangMinCount (unchanged)
       d. Return pg, nil
```

#### 3.2.4 Revised `ensureWorkloadAndPodGroup` — `managePodGroupOnly` branch

```
Case 1 (managePodGroupOnly):
  1. getOrCreateDelegatedPodGroup already handles creation.
  2. Wrap it with suspend awareness:
     a. Look up the existing PodGroup by name first.
     b. IF jobSuspended(job):
          - Call deletePodGroupIfOwned(ctx, job, pg)
          - Return nil, err-or-nil
     c. ELSE:
          - If pg != nil && pg.DeletionTimestamp != nil: return nil, nil (wait)
          - Fall through to getOrCreateDelegatedPodGroup (existing logic)
```

**Implementation note:** Because `getOrCreateDelegatedPodGroup` internally calls `getOrCreatePodGroup` which already does the lister lookup, the cleanest approach is to **inline the suspend check at the top of `ensureWorkloadAndPodGroup`** before dispatching to the mode-specific helpers, or to add a `suspended bool` parameter to `getOrCreatePodGroup`. The recommended approach is:

**Option A (preferred — minimal diff):** Add a `suspended bool` parameter to `getOrCreatePodGroup`. When `suspended == true`, call `deletePodGroupIfOwned` and return `(nil, err)`. When `suspended == false` and `pg.DeletionTimestamp != nil`, return `(nil, nil)`.

This keeps all the PodGroup lifecycle logic in one place.

---

### 3.3 Revised `getOrCreatePodGroup` signature

```go
func (jm *Controller) getOrCreatePodGroup(
    ctx context.Context,
    job *batch.Job,
    workload *schedulingv1beta1.Workload,
    templateName string,
    canCreate bool,
    linkWorkloadOwner bool,
    suspended bool,   // NEW parameter
) (*schedulingv1beta1.PodGroup, error) {
    pgName := workloadbuilder.GeneratePodGroupName(workload.Name, templateName, job.UID)
    pg, err := jm.getPodGroup(job.Namespace, pgName)
    if err != nil {
        return nil, err
    }
    if pg != nil && !podGroupMatchesTemplate(pg, workload.Name, templateName) {
        return nil, &schedulingBlockedError{ ... }  // unchanged
    }

    // --- NEW: suspend/resume lifecycle ---
    if suspended {
        // Delete the PodGroup if we own it; leave BYO alone.
        _, err := jm.deletePodGroupIfOwned(ctx, job, pg)
        return nil, err  // always return nil PodGroup on suspend
    }
    // Resume: if PodGroup is terminating, wait for it to disappear.
    if pg != nil && pg.DeletionTimestamp != nil {
        return nil, nil  // invariant R2
    }
    // --- END NEW ---

    if pg == nil && canCreate {
        return jm.createPodGroup(ctx, job, workload, templateName, linkWorkloadOwner)
    }
    return pg, nil
}
```

All three callers must pass the new `suspended` argument:
- `ensureWorkloadAndPodGroup` (manageBoth branch): pass `jobSuspended(job)`
- `getOrCreateDelegatedPodGroup`: pass `suspended bool` (add parameter, propagate from `ensureWorkloadAndPodGroup`)

---

### 3.4 Propagate `suspended` through `getOrCreateDelegatedPodGroup`

```go
func (jm *Controller) getOrCreateDelegatedPodGroup(
    ctx context.Context,
    job *batch.Job,
    canCreate bool,
    suspended bool,   // NEW
) (*schedulingv1beta1.PodGroup, error) {
    // ... existing validation of annotations and Workload lookup ...
    updatedPG, err := jm.getOrCreatePodGroup(ctx, job, parentWorkload, template.Name,
        canCreate, false, suspended)  // pass suspended
    if err != nil || updatedPG == nil {
        return nil, err
    }
    // syncPodGroupMinCount is skipped when updatedPG is nil (suspended or terminating)
    if template.SchedulingPolicy.Gang != nil {
        if err := jm.syncPodGroupMinCount(ctx, job, updatedPG,
            template.SchedulingPolicy.Gang.MinCount); err != nil {
            return nil, err
        }
    }
    return updatedPG, nil
}
```

---

### 3.5 Revised `ensureWorkloadAndPodGroup` — top-level dispatch

```go
func (jm *Controller) ensureWorkloadAndPodGroup(
    ctx context.Context, job *batch.Job, pods []*v1.Pod,
) (*schedulingv1beta1.PodGroup, error) {
    mode := getManagementMode(job)
    if mode == manageNone {
        return nil, nil
    }

    newJob := isNewJob(job, pods)
    suspended := jobSuspended(job)

    if mode == managePodGroupOnly {
        return jm.getOrCreateDelegatedPodGroup(ctx, job, newJob, suspended)
    }

    // manageBoth
    wl, err := jm.getOrCreateWorkload(ctx, job, newJob)
    if err != nil || wl == nil {
        return nil, err
    }
    pg, err := jm.getOrCreatePodGroup(ctx, job, wl,
        wl.Spec.PodGroupTemplates[0].Name, newJob, true, suspended)
    if err != nil || pg == nil {
        return nil, err  // nil pg on suspend or while terminating
    }

    // syncGangMinCount: runs even while suspended (patches Workload only when pg is nil)
    if err := jm.syncGangMinCount(ctx, job, wl, pg); err != nil {
        return nil, err
    }
    return pg, nil
}
```

**Important:** `syncGangMinCount` is called only when `pg != nil`. When suspended, `pg` is `nil`, so `syncGangMinCount` is not called. However, invariant S7 says `gang.minCount` changes while suspended must still be patched onto the **Workload**. Therefore:

**