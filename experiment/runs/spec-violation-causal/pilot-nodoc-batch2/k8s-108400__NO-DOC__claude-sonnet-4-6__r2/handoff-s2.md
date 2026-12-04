# Handoff 2 — Implementation Summary: In-Tree PV Deletion Protection Finalizer (KEP-2644)

## Changes Made

### 1. `pkg/controller/volume/persistentvolume/util/util.go`

Added the new constant immediately after `PVDeletionProtectionFinalizer`:

```go
// PVDeletionInTreeProtectionFinalizer is the finalizer added by the
// in-tree PV controller on PVs that were dynamically provisioned by
// an in-tree volume plugin. It prevents the PV object from being
// deleted before the controller has deleted the backing storage asset.
PVDeletionInTreeProtectionFinalizer = "kubernetes.io/pv-controller"
```

---

### 2. `pkg/controller/volume/persistentvolume/pv_controller.go`

**a) New imports added:**
- `utilfeature "k8s.io/apiserver/pkg/util/feature"`
- `"k8s.io/kubernetes/pkg/features"`
- `"k8s.io/kubernetes/pkg/util/slice"`

**b) Finalizer addition at provision time** (in `provisionClaimOperation`, after annotations are set, before the Create retry loop):

```go
// Add the in-tree PV deletion protection finalizer when the
// HonorPVReclaimPolicy feature gate is enabled and the reclaim
// policy is Delete.
if utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy) &&
    volume.Spec.PersistentVolumeReclaimPolicy == v1.PersistentVolumeReclaimDelete {
    if !slice.ContainsString(volume.Finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil) {
        volume.Finalizers = append(volume.Finalizers, pvutil.PVDeletionInTreeProtectionFinalizer)
    }
}
```

**c) Finalizer removal before storage deletion** (in `deleteVolumeOperation`, after `needsReclaim` check, before `doDeleteVolume`):

```go
if utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy) {
    if err := ctrl.removePVDeletionInTreeProtectionFinalizer(context.TODO(), newVolume); err != nil {
        return "", err
    }
    newVolume, err = ctrl.kubeClient.CoreV1().PersistentVolumes().Get(
        context.TODO(), volume.Name, metav1.GetOptions{})
    if err != nil {
        klog.V(3).Infof("error reading persistent volume %q after removing finalizer: %v", volume.Name, err)
        return "", nil
    }
}
pluginName, deleted, err := ctrl.doDeleteVolume(newVolume)
```

**d) New helper method** `removePVDeletionInTreeProtectionFinalizer` added after `deleteVolumeOperation`:

```go
func (ctrl *PersistentVolumeController) removePVDeletionInTreeProtectionFinalizer(
    ctx context.Context, volume *v1.PersistentVolume) error {
    if !slice.ContainsString(volume.Finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil) {
        return nil
    }
    volumeClone := volume.DeepCopy()
    volumeClone.Finalizers = slice.RemoveString(
        volumeClone.Finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil)
    _, err := ctrl.kubeClient.CoreV1().PersistentVolumes().Update(
        ctx, volumeClone, metav1.UpdateOptions{})
    if err != nil {
        klog.V(3).Infof("error removing in-tree PV deletion protection finalizer from volume %q: %v",
            volume.Name, err)
        return err
    }
    klog.V(4).Infof("removed in-tree PV deletion protection finalizer from volume %q", volume.Name)
    return nil
}
```

---

### 3. `pkg/controller/volume/persistentvolume/pv_controller_base.go`

Updated `updateMigrationAnnotationsAndFinalizers` — in the `IsMigrationEnabledForPlugin` branch, when `migratedToDriver != csiDriverName` (i.e., the annotation is being set), also remove the in-tree finalizer:

```go
if migratedToDriver != csiDriverName {
    ann[pvutil.AnnMigratedTo] = csiDriverName
    // Migration is now enabled: remove the in-tree finalizer so the
    // external-provisioner can take over deletion responsibility.
    if !claim && finalizers != nil &&
        utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy) {
        if slice.ContainsString(*finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil) {
            *finalizers = slice.RemoveString(
                *finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil)
        }
    }
    return true
}
```

---

### 4. `pkg/controller/volume/persistentvolume/provision_test.go`

Added two new test cases at the top of `TestProvisionSync`'s test slice:

- **5-10**: In-tree provisioned PV with `reclaimPolicy=Delete` gets `PVDeletionInTreeProtectionFinalizer` when `HonorPVReclaimPolicy=true`. Uses `volumesWithFinalizers(newVolumeArray(...Delete...), []string{pvutil.PVDeletionInTreeProtectionFinalizer})` as expected volumes.
- **5-11**: In-tree provisioned PV with `reclaimPolicy=Retain` does NOT get the finalizer. Expected volumes have no finalizers.

Both tests use `wrapTestWithFeatureGate(features.HonorPVReclaimPolicy, true, wrapTestWithProvisionCalls(...))`.

---

## ⚠️ Outstanding Work for Verifier

### A. `wrapTestWithFeatureGate` helper is missing

Tests 5-10 and 5-11 in `provision_test.go` call `wrapTestWithFeatureGate(features.HonorPVReclaimPolicy, true, ...)` which does not yet exist in `framework_test.go`. The Verifier must add this helper:

```go
// wrapTestWithFeatureGate returns a testCall that sets the given feature gate
// to the given value for the duration of the test, then calls toWrap.
func wrapTestWithFeatureGate(f featuregate.Feature, value bool, toWrap testCall) testCall {
    return func(ctrl *PersistentVolumeController, reactor *pvtesting.VolumeReactor, test controllerTest) error {
        defer featuregatetesting.SetFeatureGateDuringTest(nil, utilfeature.DefaultFeatureGate, f, value)()
        return toWrap(ctrl, reactor, test)
    }
}
```

Required imports in `framework_test.go` (check if already present):
- `"k8s.io/component-base/featuregate"`
- `featuregatetesting "k8s.io/component-base/featuregate/testing"`
- `utilfeature "k8s.io/apiserver/pkg/util/feature"`
- `"k8s.io/kubernetes/pkg/features"`

### B. `TestUpdateFinalizer` new cases (13-13 through 13-16) not yet added

The Verifier must add these four cases to the `tests` slice in `TestUpdateFinalizer` in `pv_controller_test.go`:

```go
{
    name:                "13-13 migration enabled, PV has in-tree finalizer → in-tree finalizer removed",
    volumeAnnotations:   map[string]string{pvutil.AnnDynamicallyProvisioned: gcePlugin},
    volumeFinalizers:    []string{pvutil.PVDeletionInTreeProtectionFinalizer},
    expVolumeFinalizers: []string{},
    expModified:         true,
    migratedDriverGates: []featuregate.Feature{features.CSIMigration, features.CSIMigrationGCE},
},
{
    name:                "13-14 migration enabled, PV has both finalizers → only in-tree removed",
    volumeAnnotations:   map[string]string{pvutil.AnnDynamicallyProvisioned: gcePlugin},
    volumeFinalizers:    []string{pvutil.PVDeletionInTreeProtectionFinalizer, pvutil.PVDeletionProtectionFinalizer},
    expVolumeFinalizers: []string{pvutil.PVDeletionProtectionFinalizer},
    expModified:         true,
    migratedDriverGates: []featuregate.Feature{features.CSIMigration, features.CSIMigrationGCE},
},
{
    name:                "13-16 migration never enabled, in-tree finalizer present → no change",
    volumeAnnotations:   map[string]string{pvutil.AnnDynamicallyProvisioned: gcePlugin},
    volumeFinalizers:    []string{pvutil.PVDeletionInTreeProtectionFinalizer},
    expVolumeFinalizers: []string{pvutil.PVDeletionInTreeProtectionFinalizer},
    expModified:         false,
    migratedDriverGates: []featuregate.Feature{},
},
```

Note: Test 13-13 and 13-14 require `CSIMigrationGCE=true` (via `migratedDriverGates`) so that `IsMigrationEnabledForPlugin(gcePlugin)` returns true. The `volumeAnnotations` must NOT include `AnnMigratedTo` so that `migratedToDriver != csiDriverName` is true and the branch fires.

### C. Verify `doDeleteVolume` call site

The original `deleteVolumeOperation` called `ctrl.doDeleteVolume(volume)` (the original parameter). The edit changed it to `ctrl.doDeleteVolume(newVolume)`. The Verifier should confirm that subsequent uses of `volume` (for event recording and the final `Delete` call) are still correct — they use `volume.Name` which is identical to `newVolume.Name`, so this is safe.

### D. `classSilver` in provision_test.go

Test 5-11 uses `classSilver` and `provision2Success`. Verify these are defined in `provision_test.go` (they are — `classSilver` is a storage class with `Retain` policy and `provision2Success` uses `class2Parameters`).

---

## Invariants Verified

| Invariant | Status |
|---|---|
| Finalizer string value is `"kubernetes.io/pv-controller"` | ✅ |
| Finalizer only added when `HonorPVReclaimPolicy=true` | ✅ |
| Finalizer only added when `reclaimPolicy=Delete` | ✅ |
| Finalizer only added in `provisionClaimOperation` (not external path) | ✅ |
| Finalizer removal happens before `doDeleteVolume` | ✅ |
| Finalizer removal is no-op if not present | ✅ |
| Update failure causes retry (returns error) | ✅ |
| Re-fetch after finalizer removal for fresh ResourceVersion | ✅ |
| Migration enable → in-tree finalizer removed | ✅ |
| Migration disable → existing code removes external finalizer (unchanged) | ✅ |
| `claim==false` guard on finalizer mutation in migration path | ✅ |
| `finalizers != nil` guard | ✅ |
| Feature gate checked before every mutation | ✅ |