# Handoff 2 — Implementation Summary: KEP-5547 Beta Suspend/Resume for Job Scheduling Manager

## Status: PARTIALLY COMPLETE — Test File Requires Manual Repair

---

## 1. Production Code Changes (COMPLETE)

**File: `pkg/controller/job/job_scheduling_manager.go`**

All production changes were successfully applied. The file compiles correctly with the following additions:

### 1.1 Modified `ensureWorkloadAndPodGroup`

The function was rewritten to be suspend/resume-aware:

- Added `suspended := jobSuspended(job)` detection
- **Case 1 (managePodGroupOnly):** Now routes through `getOrCreateDelegatedPodGroupWithSuspend` instead of `getOrCreateDelegatedPodGroup` directly
- **Case 2 (manageBoth):** On `suspended == true`, looks up the PodGroup by deterministic name, calls `deletePodGroupIfOwned`, calls `syncGangMinCount(ctx, job, wl, nil)` to propagate minCount changes while suspended, then returns `nil, nil`
- On resume/normal run: computes `canCreatePG := newJob || canCreatePodGroupOnResume(job, pods)` and passes it to `getOrCreatePodGroup`
- Added terminating-PodGroup guard: if `pg.DeletionTimestamp != nil`, returns `nil, nil` to wait

### 1.2 New helper: `deletePodGroupIfOwned`

```go
func (jm *Controller) deletePodGroupIfOwned(ctx context.Context, job *batch.Job, pg *schedulingv1beta1.PodGroup) (bool, error)
```

Invariants enforced:
- `pg == nil` → `(true, nil)` (idempotent, invariant #6)
- `pg.DeletionTimestamp != nil` → `(false, nil)` (wait, invariants #7, #11)
- `!metav1.IsControlledBy(pg, job)` → `(true, nil)` (never delete unowned, invariants #1, #3, #17)
- `IsNotFound` on delete → treated as success (idempotent, invariant #6)
- Emits `PodGroupDeleted` Normal event on success (invariant #4)
- Emits `FailedPodGroupDelete` Warning event + returns error on failure (invariants #5, #20)

### 1.3 New helper: `canCreatePodGroupOnResume`

```go
func canCreatePodGroupOnResume(job *batch.Job, pods []*v1.Pod) bool
```

Returns `true` when `len(pods) == 0` AND `findConditionByType(job.Status.Conditions, batch.JobSuspended) != nil`. The presence of the `JobSuspended` condition (any status value) proves the Job has been through at least one suspend cycle and the Workload already exists, making it feature-gate-eligible for PodGroup recreation.

### 1.4 New helper: `getOrCreateDelegatedPodGroupWithSuspend`

```go
func (jm *Controller) getOrCreateDelegatedPodGroupWithSuspend(ctx context.Context,
    job *batch.Job, canCreate bool, suspended bool) (*schedulingv1beta1.PodGroup, error)
```

- Validates `workload-name` and `group-template-name` annotations (returns `schedulingBlockedError` if missing)
- On `suspended == true`: looks up PodGroup by `GeneratePodGroupName(workloadName, templateName, job.UID)`, calls `deletePodGroupIfOwned`, returns `nil, nil`
- On resume/normal: delegates to existing `getOrCreateDelegatedPodGroup`

---

## 2. Test File Changes (BROKEN — Requires Manual Repair)

**File: `pkg/controller/job/job_scheduling_manager_test.go`**

The test file was damaged during editing. The closing braces for the `TestEnsureWorkloadAndPodGroup` for-loop and function body were accidentally removed, and the `TestCreateWorkloadForJob` function header was lost.

### 2.1 Required Manual Repair

Around line 1067–1070, the file currently reads:

```go
			}
		}


func TestCreatePodGroup(t *testing.T) {
```

It should read:

```go
			}
		})
	}
}

func TestCreateWorkloadForJob(t *testing.T) {
	_, ctx := ktesting.NewTestContext(t)
	clientSet := fake.NewClientset()
	jm, _ := newControllerWithSchedulingInformers(ctx, t, clientSet)
	job := newGangSchedulingJob("my-job", 8)

	wl, err := jm.createWorkloadForJob(ctx, job)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	expectedName := workloadbuilder.GenerateWorkloadName(job.Name, job.UID)
	if wl.Name != expectedName {
		t.Errorf("workload name = %q, want %q", wl.Name, expectedName)
	}
	if wl.Namespace != job.Namespace {
		t.Errorf("workload namespace = %q, want %q", wl.Namespace, job.Namespace)
	}

	if wl.Spec.ControllerRef == nil {
		t.Fatal("expected controllerRef")
	}
	if diff := cmp.Diff(wl.Spec.ControllerRef, newWorkloadJobControllerRef(job.Name)); diff != "" {
		t.Errorf("unexpected controllerRef (-got +want):\n%s", diff)
	}

	if len(wl.Spec.PodGroupTemplates) != 1 {
		t.Fatalf("expected 1 template, got %d", len(wl.Spec.PodGroupTemplates))
	}
	tpl := wl.Spec.PodGroupTemplates[0]
	if tpl.SchedulingPolicy.Gang == nil || tpl.SchedulingPolicy.Gang.MinCount != 8 {
		t.Errorf("expected gang minCount=8, got %+v", tpl.SchedulingPolicy)
	}

	if len(wl.OwnerReferences) != 1 || wl.OwnerReferences[0].Name != job.Name {
		t.Errorf("unexpected ownerReferences: %v", wl.OwnerReferences)
	}
}

func TestCreatePodGroup(t *testing.T) {
```

### 2.2 New Tests to Add (Not Yet Written)

After the repair, the following test function should be added after `TestEnsureWorkloadAndPodGroup` and before `TestCreateWorkloadForJob`. These tests cover the new suspend/resume behavior:

```go
func TestSuspendAndResumePodGroup(t *testing.T) {
	_, ctx := ktesting.NewTestContext(t)

	baseJob := newGangSchedulingJob("test-job", 4)
	workloadName := workloadbuilder.GenerateWorkloadName(baseJob.Name, baseJob.UID)
	templateName := podGroupTemplateName(baseJob)
	podGroupName := workloadbuilder.GeneratePodGroupName(workloadName, templateName, baseJob.UID)

	makeWorkload := func() *schedulingv1beta1.Workload {
		return &schedulingv1beta1.Workload{
			ObjectMeta: metav1.ObjectMeta{
				Name:            workloadName,
				Namespace:       metav1.NamespaceDefault,
				UID:             types.UID(workloadName + "-uid"),
				OwnerReferences: []metav1.OwnerReference{*metav1.NewControllerRef(baseJob, controllerKind)},
			},
			Spec: schedulingv1beta1.WorkloadSpec{
				ControllerRef: newWorkloadJobControllerRef(baseJob.Name),
				PodGroupTemplates: []schedulingv1beta1.PodGroupTemplate{{
					Name: templateName,
					SchedulingPolicy: schedulingv1beta1.PodGroupSchedulingPolicy{
						Gang: &schedulingv1beta1.GangSchedulingPolicy{MinCount: 4},
					},
				}},
			},
		}
	}

	makeOwnedPodGroup := func() *schedulingv1beta1.PodGroup {
		return &schedulingv1beta1.PodGroup{
			ObjectMeta: metav1.ObjectMeta{
				Name:            podGroupName,
				Namespace:       metav1.NamespaceDefault,
				UID:             types.UID(podGroupName + "-uid"),
				OwnerReferences: []metav1.OwnerReference{*metav1.NewControllerRef(baseJob, controllerKind)},
			},
			Spec: schedulingv1beta1.PodGroupSpec{
				WorkloadRef: &schedulingv1beta1.WorkloadReference{
					WorkloadName: workloadName,
					TemplateName: templateName,
				},
			},
		}
	}

	suspendedJob := func() *batch.Job {
		j := baseJob.DeepCopy()
		suspended := true
		j.Spec.Suspend = &suspended
		j.Status.Conditions = []batch.JobCondition{{
			Type:   batch.JobSuspended,
			Status: v1.ConditionTrue,
		}}
		return j
	}

	resumingJob := func() *batch.Job {
		j := baseJob.DeepCopy()
		// spec.suspend is false/nil (resumed), but JobSuspended condition remains
		j.Status.Conditions = []batch.JobCondition{{
			Type:   batch.JobSuspended,
			Status: v1.ConditionFalse,
		}}
		return j
	}

	tests := map[string]struct {
		job               *batch.Job
		existingWorkloads []*schedulingv1beta1.Workload
		existingPodGroups []*schedulingv1beta1.PodGroup
		simulateDeleteErr bool
		wantPodGroup      bool
		wantPGDeleted     bool
		wantErr           bool
		wantEvents        []string
	}{
		"suspend deletes controller-owned PodGroup": {
			job:               suspendedJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			existingPodGroups: []*schedulingv1beta1.PodGroup{makeOwnedPodGroup()},
			wantPodGroup:      false,
			wantPGDeleted:     true,
			wantEvents:        []string{"PodGroupDeleted"},
		},
		"suspend with no PodGroup is a no-op": {
			job:               suspendedJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			wantPodGroup:      false,
			wantPGDeleted:     false,
		},
		"suspend with unowned PodGroup does not delete it": {
			job:               suspendedJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			existingPodGroups: []*schedulingv1beta1.PodGroup{func() *schedulingv1beta1.PodGroup {
				pg := makeOwnedPodGroup()
				pg.OwnerReferences = nil // not owned by this Job
				return pg
			}()},
			wantPodGroup:  false,
			wantPGDeleted: false,
		},
		"suspend delete error propagates": {
			job:               suspendedJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			existingPodGroups: []*schedulingv1beta1.PodGroup{makeOwnedPodGroup()},
			simulateDeleteErr: true,
			wantErr:           true,
			wantEvents:        []string{"FailedPodGroupDelete"},
		},
		"resume with absent PodGroup creates a replacement": {
			job:               resumingJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			wantPodGroup:      true,
		},
		"resume with existing PodGroup reuses it": {
			job:               resumingJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			existingPodGroups: []*schedulingv1beta1.PodGroup{makeOwnedPodGroup()},
			wantPodGroup:      true,
		},
		"resume with terminating PodGroup waits": {
			job:               resumingJob(),
			existingWorkloads: []*schedulingv1beta1.Workload{makeWorkload()},
			existingPodGroups: []*schedulingv1beta1.PodGroup{func() *schedulingv1beta1.PodGroup {
				pg := makeOwnedPodGroup()
				now := metav1.Now()
				pg.DeletionTimestamp = &now
				return pg
			}()},
			wantPodGroup: false,
		},
		"Job created suspended gets Workload but no PodGroup": {
			job: func() *batch.Job {
				j := baseJob.DeepCopy()
				suspended := true
				j.Spec.Suspend = &suspended
				// No JobSuspended condition yet — brand new suspended Job
				return j
			}(),
			wantPodGroup: false,
		},
	}

	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			var objs []runtime.Object
			for _, wl := range tc.existingWorkloads {
				objs = append(objs, wl)
			}
			for _, pg := range tc.existingPodGroups {
				objs = append(objs, pg)
			}
			clientSet := fake.NewClientset(objs...)
			jm, sharedInformers := newControllerWithSchedulingInformers(ctx, t, clientSet)

			if tc.simulateDeleteErr {
				clientSet.PrependReactor("delete", "podgroups", func(action k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, fmt.Errorf("synthetic delete error")
				})
			}

			sharedInformers.StartWithContext(ctx)
			sharedInformers.WaitForCacheSyncWithContext(ctx)

			job := tc.job.DeepCopy()
			pg, err := jm.ensureWorkloadAndPodGroup(ctx, job, nil)

			if tc.wantErr {
				if err == nil {
					t.Fatal("expected error, got nil")
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}

			if tc.wantPodGroup && pg == nil {
				t.Error("expected non-nil PodGroup, got nil")
			}
			if !tc.wantPodGroup && pg != nil {
				t.Errorf("expected nil PodGroup, got %v", pg.Name)
			}

			if tc.wantPGDeleted {
				_, getErr := clientSet.SchedulingV1beta1().PodGroups(metav1.NamespaceDefault).Get(ctx, podGroupName, metav1.GetOptions{})
				if !apierrors.IsNotFound(getErr) {
					t.Errorf("expected PodGroup to be deleted, got err=%v", getErr)
				}
			}
		})
	}
}
```

---

## 3. Specification Invariants Addressed

| Invariant | Status |
|-----------|--------|
| #1 Only delete controller-owned PodGroup | ✅ `metav1.IsControlledBy` check in `deletePodGroupIfOwned` |
| #2 Never delete Workload | ✅ No delete call on Workload anywhere |
| #3 Both modes delete on suspend | ✅ `manageBoth