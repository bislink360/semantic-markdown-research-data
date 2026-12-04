# Handoff 1 — Implementation Plan: KEP-5547 Beta Suspend/Resume for Job Scheduling Manager

## 1. Executive Summary

The `ensureWorkloadAndPodGroup` function in `pkg/controller/job/job_scheduling_manager.go` currently has **no suspend/resume logic**. It treats a suspended Job identically to a running one: it neither deletes the PodGroup on suspend nor gates PodGroup creation on resume. This violates KEP-5547 Beta constraint **C-suspend-and-resume** and the accepted design decision **D-keep-workload-delete-podgroup-on-suspend**.

The implementer must add:
1. A `deletePodGroupOnSuspend` helper that deletes the controller-owned PodGroup when the Job is suspended.
2. Resume-aware PodGroup creation gating: create the PodGroup only when the Job is not suspended (and the PodGroup is absent/not-terminating).
3. Workload creation for a newly-created-suspended Job (Workload is created immediately; PodGroup is deferred to first resume).
4. Corresponding unit tests in `job_scheduling_manager_test.go`.

---

## 2. Target Files

| File | Change type |
|---|---|
| `pkg/controller/job/job_scheduling_manager.go` | Primary — add suspend/resume logic |
| `pkg/controller/job/job_scheduling_manager_test.go` | Tests — add suspend/resume test cases |

No other files require changes. The `job_controller.go` already calls `ensureSchedulingObjectsAndCondition` (which calls `ensureWorkloadAndPodGroup`) before `manageJob`, so the ordering is correct.

---

## 3. Specification Invariants the Implementer Must Obey

All constraints are from KEP-5547 (status: review, 2026-09-28).

### 3.1 Core Suspend Invariants (C-suspend-and-resume, D-keep-workload-delete-podgroup-on-suspend)

| # | Invariant |
|---|---|
| S-1 | On suspend, delete **only** the runtime PodGroup whose `controller ownerReference` points to the Job. Never delete the Workload. |
| S-2 | On suspend, a PodGroup the controller did **not** create (no controller ownerRef to the Job) is **untouched**. |
| S-3 | On suspend, emit a `PodGroupDeleted` Normal event on the Job after a successful delete. |
| S-4 | On suspend, if the PodGroup delete API call fails, emit a `FailedPodGroupDelete` Warning event, return the error, and requeue (do not proceed to pod management). |
| S-5 | The Workload is **never** deleted by the Job controller under any circumstance (C-deletion-and-gc). |
| S-6 | `gang.minCount` changes made while suspended are still patched onto the controller-owned Workload via the existing `syncGangMinCount` path (Workload is retained, so this path continues to work unchanged). |

### 3.2 Resume Invariants (C-suspend-and-resume)

| # | Invariant |
|---|---|
| R-1 | On resume, if the PodGroup is **absent**: create a replacement from the retained Workload (via `newBuilderFromExistingWorkload` / `createPodGroup`), then allow pod creation. The replacement has a new UID (same deterministic name, new object). |
| R-2 | On resume, if the PodGroup is **terminating** (`DeletionTimestamp != nil`): return `nil, nil` (no PodGroup for pods yet), requeue. Do **not** create a new PodGroup until the old one is fully gone. |
| R-3 | On resume, if the PodGroup is **present and not terminating** (an earlier delete failed or was never issued): reuse it as-is. Do not re-delete or re-create. |
| R-4 | Resume PodGroup creation uses the **retained Workload** as the authoritative source (not a recompile from `spec.scheduling`). This is `newBuilderFromExistingWorkload(job, wl).NewPodGroup(...)`. |

### 3.3 Created-Suspended Job Invariants (C-creation-window-and-suspend, C-suspend-and-resume)

| # | Invariant |
|---|---|
| CS-1 | A Job created with `spec.suspend: true` gets its **Workload created immediately** (same as any new Job). |
| CS-2 | A Job created with `spec.suspend: true` gets **no PodGroup** until the first resume. A suspended Job must never own a runtime PodGroup. |
| CS-3 | The `isNewJob` check (pods absent, no StartTime, no terminal counters, no prior `JobSuspended` condition) already correctly identifies a brand-new suspended Job as "new" — the Workload creation path is therefore already correct. The only change needed is to gate PodGroup creation on `!jobSuspended(job)`. |

### 3.4 Ownership / Deletion Guard Invariants (C-deletion-and-gc, C-ownerreferences-invariant, C-single-level-and-ownership-constraints)

| # | Invariant |
|---|---|
| O-1 | The controller deletes a PodGroup **only** when `metav1.IsControlledBy(pg, job)` is true. |
| O-2 | The controller never adopts, mutates, or deletes a PodGroup it did not create. |
| O-3 | The Workload is never given a delete call by the Job controller. |

### 3.5 Idempotency / Crash-Safety Invariants (C-reconcile-error-handling)

| # | Invariant |
|---|---|
| I-1 | If the controller crashes after issuing the PodGroup delete but before the informer cache updates, the next sync finds the PodGroup in terminating state and follows the R-2 path (wait). |
| I-2 | If the controller crashes after the PodGroup is fully gone but before resume, the next sync finds no PodGroup and follows the R-1 path (create). |
| I-3 | A delete that returns `IsNotFound` is treated as success (idempotent). |
| I-4 | The suspend-delete and resume-create paths are both gated on `mode != manageNone`, so they are no-ops when the feature gate is off. |

### 3.6 Mode-Specific Invariants (C-management-modes)

| # | Invariant |
|---|---|
| M-1 | In `manageBoth`: suspend deletes the controller-owned PodGroup; resume recreates it from the retained Workload. |
| M-2 | In `managePodGroupOnly`: suspend deletes the delegated PodGroup (it carries a controller ownerRef to the Job even though the Workload is external); resume recreates it from the external Workload. The external Workload is never deleted. |
| M-3 | In `manageNone`: no action on suspend or resume (feature gate off, BYO PodGroup, or parent-owned). |

---

## 4. Detailed Implementation Plan

### 4.1 New Helper: `deletePodGroupIfOwned`

Add to `job_scheduling_manager.go`:

```go
// deletePodGroupIfOwned deletes the runtime PodGroup for the Job if the
// controller ownerReference on the PodGroup points to this Job.
// A PodGroup the controller did not create is left untouched.
// Returns (true, nil) when the delete was issued or the PodGroup was already
// absent, (false, nil) when the PodGroup is not controller-owned by this Job,
// and (false, err) on API error.
func (jm *Controller) deletePodGroupIfOwned(ctx context.Context,
    job *batch.Job, pg *schedulingv1beta1.PodGroup) (bool, error) {
    if pg == nil {
        return true, nil // already absent — treat as success
    }
    if !metav1.IsControlledBy(pg, job) {
        return false, nil // not ours — leave it alone
    }
    // Already terminating: the delete was already issued.
    if pg.DeletionTimestamp != nil {
        return true, nil
    }
    err := jm.kubeClient.SchedulingV1beta1().PodGroups(pg.Namespace).
        Delete(ctx, pg.Name, metav1.DeleteOptions{})
    if err != nil && !apierrors.IsNotFound(err) {
        jm.recorder.Eventf(job, v1.EventTypeWarning, "FailedPodGroupDelete",
            "Failed to delete PodGroup %s for suspended Job %s: %v",
            pg.Name, job.Name, err)
        return false, err
    }
    jm.recorder.Eventf(job, v1.EventTypeNormal, "PodGroupDeleted",
        "Deleted PodGroup %s for suspended Job %s", pg.Name, job.Name)
    return true, nil
}
```

**Key points:**
- `IsNotFound` on delete → treat as success (idempotent, invariant I-3).
- Already-terminating → return `(true, nil)` so the caller knows the delete was already issued (invariant I-1).
- Not controller-owned → return `(false, nil)` so the caller knows to leave it alone (invariant O-1, O-2, S-2).

### 4.2 Modify `ensureWorkloadAndPodGroup`

The function currently has two code paths (`managePodGroupOnly` and `manageBoth`). Both need suspend/resume awareness. The cleanest approach is to add suspend/resume handling **after** the Workload is resolved (so the PodGroup name is known) and **before** `getOrCreatePodGroup` is called.

**Revised `ensureWorkloadAndPodGroup` logic (pseudocode):**

```
func ensureWorkloadAndPodGroup(ctx, job, pods):
    mode = getManagementMode(job)
    if mode == manageNone: return nil, nil

    newJob = isNewJob(job, pods)
    suspended = jobSuspended(job)

    if mode == managePodGroupOnly:
        // Resolve external Workload and template (existing logic, unchanged).
        // Then handle suspend/resume for the delegated PodGroup.
        wl, templateName, err = resolveDelegatedWorkloadAndTemplate(job)
        if err: return nil, err

        pgName = GeneratePodGroupName(wl.Name, templateName, job.UID)
        pg, err = getPodGroup(job.Namespace, pgName)
        if err: return nil, err

        if suspended:
            _, err = deletePodGroupIfOwned(ctx, job, pg)
            if err: return nil, err
            // Sync minCount on the external Workload's template is not done
            // (external Workload is never mutated). Return nil PodGroup.
            return nil, nil

        // Resume path: pg absent → create; pg terminating → wait; pg present → reuse.
        if pg != nil && pg.DeletionTimestamp != nil:
            return nil, nil  // wait for termination
        if pg == nil && !newJob:
            // canCreate=false for already-started jobs (existing rule)
            return nil, nil
        pg, err = getOrCreatePodGroup(ctx, job, wl, templateName, canCreate=(pg==nil && newJob), false)
        if err: return nil, err
        // sync delegated minCount (existing logic)
        ...
        return pg, nil

    // manageBoth path:
    wl, err = getOrCreateWorkload(ctx, job, newJob)
    // NOTE: Workload is created even for a suspended new Job (invariant CS-1).
    if err || wl == nil: return nil, err

    pgName = GeneratePodGroupName(wl.Name, wl.Spec.PodGroupTemplates[0].Name, job.UID)
    pg, err = getPodGroup(job.Namespace, pgName)
    if err: return nil, err

    if suspended:
        _, err = deletePodGroupIfOwned(ctx, job, pg)
        if err: return nil, err
        // Still sync minCount on the retained Workload (invariant S-6).
        if err = syncGangMinCount(ctx, job, wl, nil); err: return nil, err
        return nil, nil

    // Resume / normal path:
    if pg != nil && pg.DeletionTimestamp != nil:
        return nil, nil  // wait for old PodGroup to be gone (invariant R-2)

    // canCreate: new job OR resuming (no pods, was previously suspended).
    // The existing getOrCreatePodGroup already handles "pg present → reuse".
    canCreate = (pg == nil) && (newJob || isResuming(job))
    pg, err = getOrCreatePodGroup(ctx, job, wl, wl.Spec.PodGroupTemplates[0].Name, canCreate, true)
    if err: return nil, err

    if err = syncGangMinCount(ctx, job, wl, pg); err: return nil, err
    return pg, nil
```

**Critical detail — `canCreate` for resume:** The existing `isNewJob` returns `false` for a Job that has a `JobSuspended` condition (line 379 of the current code). This means after the first suspension cycle, `newJob = false`, so `canCreate = false`, and the PodGroup would never be recreated on resume. The implementer **must** add a second creation-eligibility condition: a Job that is not suspended, has no pods, and has a `JobSuspended=True` condition (i.e., it was previously suspended and is now resuming) is eligible to have its PodGroup created.

Add helper:

```go
// isResumingJob returns true when the Job was previously suspended and is now
// resuming: spec.suspend is false (or nil), there are no pods, and the Job
// carries a JobSuspended=True condition from a prior suspension cycle.
func isResumingJob(job *batch.Job, pods []*v1.Pod) bool {
    if jobSuspended(job) {
        return false // still suspended
    }
    if len(pods) != 0 {
        return false // already has pods
    }
    cond := findConditionByType(job.Status.Conditions, batch.JobSuspended)
    return cond != nil && cond.Status == v1.ConditionTrue
}
```

Then `canCreate` for PodGroup becomes:
```go
canCreate := pg == nil && (newJob || isResumingJob(job, pods))
```

This correctly handles:
- First-time creation (newJob=true, no prior suspension).
- Resume after suspension (isResumingJob=true, pg was deleted).
- Already-started Job (both false → no creation).

### 4.3 Refactor `getOrCreateDelegatedPodGroup`

The current `getOrCreateDelegatedPodGroup` function bundles Workload resolution, PodGroup lookup, creation, and minCount sync. To add suspend/resume cleanly, the implementer should either:

**Option A (preferred — minimal diff):** Add suspend/resume checks at the top of `getOrCreateDelegatedPodGroup`, before the existing `getOrCreatePodGroup` call:

```go
func (jm *Controller) getOrCreateDelegatedPodGroup(ctx context.Context,
    job *batch.Job, pods []*v1.Pod, canCreate bool) (*schedulingv1beta1.PodGroup, error) {
    // ... existing annotation validation and Workload/template resolution ...

    pgName := workloadbuilder.GeneratePodGroupName(parentWorkload.Name, template.Name, job.UID)
    pg, err := jm.getPodGroup(job.Namespace, pgName)
    if err != nil {
        return nil, err
    }

    // Suspend: delete controller-owned PodGroup, release scheduler resources.
    if jobSuspended(job) {
        _, err := jm.deletePodGroupIfOwned(ctx, job, pg)
        return nil, err
    }

    // Resume: wait for terminating PodGroup to be fully gone.
    if pg != nil && pg.DeletionTimestamp != nil {
        return nil, nil
    }

    // Normal / resume-create path (existing logic).
    pg