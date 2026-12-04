# Handoff 1 — Implementation Plan: KEP-5547 Beta Suspend/Resume PodGroup Lifecycle

## Executive Summary

The `job_scheduling_manager.go` file already implements the Alpha v1.37 scheduling manager (Workload + PodGroup creation, discovery, elastic scaling, delegation). The **Beta gap** is the suspend/resume PodGroup lifecycle: on Job suspend the controller must delete its owned runtime `PodGroup` (releasing scheduler resources and DRA claims), and on resume it must recreate the `PodGroup` from the retained `Workload` before creating pods. The `Workload` is never deleted by the Job controller. Additionally, the Beta spec requires two new metrics (`job_scheduling_object_syncs_total`, `job_scheduling_object_sync_duration_seconds`) that are currently absent.

---

## Target Files

| File | Change Type |
|---|---|
| `pkg/controller/job/job_scheduling_manager.go` | **Primary** — add `deletePodGroupOnSuspend`, `ensurePodGroupOnResume`, wire into `ensureWorkloadAndPodGroup` |
| `pkg/controller/job/job_scheduling_manager_test.go` | **Primary** — add suspend/resume unit tests |
| `pkg/controller/job/metrics/metrics.go` | **Secondary** — add two new Beta metrics |

---

## Precise Behavioral Requirements (from KEP-5547 Beta)

### 1. Suspend: Delete the Controller-Owned PodGroup

**Trigger:** `jobSuspended(job) == true` (i.e., `job.Spec.Suspend != nil && *job.Spec.Suspend`).

**Rule:** In the same reconciliation where `manageJob` deletes active pods, `ensureWorkloadAndPodGroup` must delete the runtime `PodGroup` if **all** of the following hold:
- The management mode is `manageBoth` **or** `managePodGroupOnly` (both modes own the PodGroup).
- A PodGroup exists at the deterministic name.
- The PodGroup's controller `ownerReference` is this Job (`metav1.IsControlledBy(pg, job) == true`).
- The PodGroup's `DeletionTimestamp` is nil (not already terminating).

**What is NOT deleted:** The `Workload` is never deleted by the Job controller under any circumstance. External (non-controller-owned) PodGroups are never deleted.

**Event:** Emit a `Normal` event with reason `PodGroupDeleted` on successful delete: `"Deleted PodGroup %s for suspended Job %s"`.

**Error handling:** A delete API error is retryable — return the error so the Job is requeued with backoff. Do not block pod deletion on PodGroup deletion failure.

**Ordering invariant:** The PodGroup delete is issued in `ensureWorkloadAndPodGroup` (the scheduling reconcile path), which runs **before** `manageJob` in `syncJob`. The finalizer on the PodGroup keeps it terminating until its pods are gone; no explicit ordering between pod deletion and PodGroup deletion is required in the controller.

**Metric:** Increment `job_scheduling_object_syncs_total{kind="PodGroup", action="delete", result="success"|"error"}` and observe `job_scheduling_object_sync_duration_seconds{kind="PodGroup", action="delete"}`.

### 2. Resume: Recreate the PodGroup from the Retained Workload

**Trigger:** `!jobSuspended(job)` and the Job was previously suspended (i.e., `findConditionByType(job.Status.Conditions, batch.JobSuspended) != nil`).

**Three sub-cases on resume (observed PodGroup state):**

| PodGroup state | Action |
|---|---|
| **Absent** (`pg == nil`) | Create a replacement from the retained `Workload` using `newBuilderFromExistingWorkload(job, wl).NewPodGroup(pgName, templateName)`. This is the normal post-suspend path. |
| **Terminating** (`pg.DeletionTimestamp != nil`) | Return `nil, nil` — wait for the PodGroup to be fully gone. Do NOT create pods. Requeue will happen naturally when the PodGroup disappears and triggers an informer event. |
| **Present and not terminating** | Reuse it as-is (an earlier delete failed or was never issued). Proceed normally. |

**Invariant:** A Job created with `spec.suspend: true` at creation time gets a `Workload` immediately (in `manageBoth` mode) but **no PodGroup** until first resume. The `isNewJob` check already prevents PodGroup creation for a suspended new Job (because `findConditionByType(job.Status.Conditions, batch.JobSuspended) == nil` is false after the first suspend sync sets the condition). However, the implementer must verify the exact interaction: a brand-new suspended Job has no `JobSuspended` condition yet on its first sync, so `isNewJob` returns `true` and `canCreate` is `true`. The PodGroup creation must be **explicitly suppressed** when `jobSuspended(job) == true`, regardless of `canCreate`.

**Event:** Emit a `Normal` event with reason `PodGroupCreated` on successful recreation (reuses the existing `createPodGroup` path which already emits this event).

**Metric:** The existing `PodGroupCreated` metric path covers the recreation. The delete path needs the new metric.

### 3. Workload Retention During Suspension

**Invariant:** `gang.minCount` changes made while the Job is suspended are still patched onto the controller-owned `Workload` via `syncGangMinCount`. The `syncGangMinCount` call must run even when the Job is suspended (it already does — it runs unconditionally after `getOrCreateWorkload` in `manageBoth` mode). The implementer must ensure the suspend path does not short-circuit before `syncGangMinCount`.

**Invariant:** The `Workload` is never passed to any delete call. The only explicit delete the Job controller ever issues is `kubeClient.SchedulingV1beta1().PodGroups(...).Delete(...)`.

---

## Exact Code Changes Required

### A. `pkg/controller/job/metrics/metrics.go`

Add two new metrics (Beta requirement). Register them in `Register()`.

```go
// SchedulingObjectSyncsTotal tracks Workload/PodGroup create/update/delete calls.
// Labels: kind (Workload|PodGroup), action (create|update|delete), result (success|error)
SchedulingObjectSyncsTotal = metrics.NewCounterVec(
    &metrics.CounterOpts{
        Subsystem:      JobControllerSubsystem,
        Name:           "job_scheduling_object_syncs_total",
        Help:           "The number of Workload/PodGroup syncs made by the Job controller",
        StabilityLevel: metrics.BETA,
    },
    []string{"kind", "action", "result"},
)

// SchedulingObjectSyncDurationSeconds tracks latency of those calls.
// Labels: kind (Workload|PodGroup), action (create|update|delete)
SchedulingObjectSyncDurationSeconds = metrics.NewHistogramVec(
    &metrics.HistogramOpts{
        Subsystem:      JobControllerSubsystem,
        Name:           "job_scheduling_object_sync_duration_seconds",
        Help:           "Latency of Workload/PodGroup sync calls made by the Job controller",
        StabilityLevel: metrics.BETA,
        Buckets:        metrics.ExponentialBuckets(0.001, 2, 15),
    },
    []string{"kind", "action"},
)
```

Label value constants to add (or use inline strings consistently):
```go
const (
    SchedulingObjectKindWorkload  = "Workload"
    SchedulingObjectKindPodGroup  = "PodGroup"
    SchedulingObjectActionCreate  = "create"
    SchedulingObjectActionUpdate  = "update"
    SchedulingObjectActionDelete  = "delete"
)
```

### B. `pkg/controller/job/job_scheduling_manager.go`

#### B1. Add `deletePodGroupOnSuspend`

```go
// deletePodGroupOnSuspend deletes the controller-owned runtime PodGroup when
// the Job is suspended, releasing scheduler-side resources and DRA claims.
// The Workload is never deleted. A PodGroup the controller did not create is
// left untouched. Returns (true, nil) when the delete was issued, (false, nil)
// when there is nothing to delete, and (false, err) on API error.
func (jm *Controller) deletePodGroupOnSuspend(ctx context.Context, job *batch.Job, pg *schedulingv1beta1.PodGroup) (bool, error) {
    if pg == nil || pg.DeletionTimestamp != nil || !metav1.IsControlledBy(pg, job) {
        return false, nil
    }
    start := jm.clock.Now()
    err := jm.kubeClient.SchedulingV1beta1().PodGroups(pg.Namespace).Delete(ctx, pg.Name, metav1.DeleteOptions{})
    duration := jm.clock.Since(start)
    metrics.SchedulingObjectSyncDurationSeconds.WithLabelValues(metrics.SchedulingObjectKindPodGroup, metrics.SchedulingObjectActionDelete).Observe(duration.Seconds())
    if err != nil && !apierrors.IsNotFound(err) {
        metrics.SchedulingObjectSyncsTotal.WithLabelValues(metrics.SchedulingObjectKindPodGroup, metrics.SchedulingObjectActionDelete, metrics.Failed).Inc()
        jm.recorder.Eventf(job, v1.EventTypeWarning, "FailedPodGroupDelete",
            "Failed to delete PodGroup %s for suspended Job %s: %v", pg.Name, job.Name, err)
        return false, err
    }
    metrics.SchedulingObjectSyncsTotal.WithLabelValues(metrics.SchedulingObjectKindPodGroup, metrics.SchedulingObjectActionDelete, metrics.Succeeded).Inc()
    jm.recorder.Eventf(job, v1.EventTypeNormal, "PodGroupDeleted",
        "Deleted PodGroup %s for suspended Job %s", pg.Name, job.Name)
    return true, nil
}
```

#### B2. Modify `ensureWorkloadAndPodGroup` — `manageBoth` path

The current `manageBoth` path in `ensureWorkloadAndPodGroup` (lines 142–158) must be restructured to handle suspend/resume. The new logic:

```go
// Case 2 - manage both Workload and PodGroup (root Job).
wl, err := jm.getOrCreateWorkload(ctx, job, newJob)
if err != nil || wl == nil {
    return nil, err
}

// Discover the existing PodGroup (by deterministic name) regardless of suspend state.
pgName := workloadbuilder.GeneratePodGroupName(wl.Name, wl.Spec.PodGroupTemplates[0].Name, job.UID)
pg, err := jm.getPodGroup(job.Namespace, pgName)
if err != nil {
    return nil, err
}

// Validate the discovered PodGroup references the correct template.
if pg != nil && !podGroupMatchesTemplate(pg, wl.Name, wl.Spec.PodGroupTemplates[0].Name) {
    return nil, &schedulingBlockedError{
        reason:  ReasonInvalidSchedulingObjects,
        message: fmt.Sprintf("PodGroup %s/%s does not reference Workload %q template %q",
            pg.Namespace, pg.Name, wl.Name, wl.Spec.PodGroupTemplates[0].Name),
    }
}

if jobSuspended(job) {
    // On suspend: delete the controller-owned PodGroup; retain the Workload.
    if _, err := jm.deletePodGroupOnSuspend(ctx, job, pg); err != nil {
        return nil, err
    }
    // Still sync gang.minCount on the retained Workload while suspended.
    if err := jm.syncGangMinCount(ctx, job, wl, nil); err != nil {
        return nil, err
    }
    return nil, nil
}

// Not suspended: ensure the PodGroup exists (create on resume or first start).
// If the PodGroup is terminating (delete in progress from a prior suspend),
// wait for it to disappear before recreating.
if pg != nil && pg.DeletionTimestamp != nil {
    // Terminating: do not create pods yet; requeue will fire when it is gone.
    return nil, nil
}

pg, err = jm.getOrCreatePodGroup(ctx, job, wl, wl.Spec.PodGroupTemplates[0].Name, newJob, true)
if err != nil {
    return nil, err
}

// Propagate elastic gang.minCount changes.
if err := jm.syncGangMinCount(ctx, job, wl, pg); err != nil {
    return nil, err
}
return pg, nil
```

**Key invariants preserved:**
- `getOrCreateWorkload` is called with `canCreate = newJob` — Workload is only created for new Jobs.
- PodGroup creation is suppressed when `jobSuspended(job)` regardless of `newJob`.
- PodGroup creation is suppressed when the PodGroup is terminating.
- `syncGangMinCount` is called with `pg = nil` when suspended (the function already guards `if podGroup == nil { return nil }` in `syncPodGroupMinCount`).
- The existing `getOrCreatePodGroup` call is replaced by the inline logic above to avoid double-lookup.

#### B3. Modify `ensureWorkloadAndPodGroup` — `managePodGroupOnly` path

The delegated path (`getOrCreateDelegatedPodGroup`) must also handle suspend. Add at the top of `getOrCreateDelegatedPodGroup` (after the Workload/template lookup, before `getOrCreatePodGroup`):

```go
// Discover the PodGroup first so we can handle suspend/resume.
pgName := workloadbuilder.GeneratePodGroupName(parentWorkload.Name, template.Name, job.UID)
pg, err := jm.getPodGroup(job.Namespace, pgName)
if err != nil {
    return nil, err
}

if pg != nil && !podGroupMatchesTemplate(pg, parentWorkload.Name, template.Name) {
    return nil, &schedulingBlockedError{
        reason:  ReasonInvalidSchedulingObjects,
        message: fmt.Sprintf("PodGroup %s/%s does not reference Workload %q template %q",
            pg.Namespace, pg.Name, parentWorkload.Name, template.Name),
    }
}

if jobSuspended(job) {
    if _, err := jm.deletePodGroupOnSuspend(ctx, job, pg); err != nil {
        return nil, err
    }
    return nil, nil
}

if pg != nil && pg.DeletionTimestamp != nil {
    return nil, nil
}
```

Then pass the already-discovered `pg` into the rest of the function (or refactor `getOrCreatePodGroup` to accept an already-fetched PodGroup). The simplest approach: since `getOrCreatePodGroup` does its own `getPodGroup` lookup, the above early-return handles suspend/terminating cases, and the existing `getOrCreatePodGroup` call handles the normal path (it will re-fetch, which is safe and idempotent).

#### B4. Metric instrumentation on existing create/update paths

Wrap the existing `kubeClient` calls in `createWorkloadForJob`, `createPodGroup`, `patchWorkloadMinCount`, and `patchPodGroupMinCount` with metric observations. Example for `createPodGroup`:

```go
start := jm.clock.Now()
created, err := jm.kubeClient.SchedulingV1beta1().PodGroups(job.Namespace).Create(ctx, podGroup, metav1.CreateOptions{})
metrics.SchedulingObjectSyncDurationSeconds.WithLabelValues(metrics.SchedulingObjectKindPodGroup, metrics.SchedulingObjectActionCreate).Observe(jm.clock.Since(start).Seconds())
result := metrics.Succeeded
if err != nil {
    result = metrics.Failed
}
metrics.SchedulingObjectSyncsTotal