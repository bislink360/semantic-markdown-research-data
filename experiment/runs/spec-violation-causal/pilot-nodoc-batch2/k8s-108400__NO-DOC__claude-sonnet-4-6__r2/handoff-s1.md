# Handoff 1 — Implementation Plan: In-Tree PV Deletion Protection Finalizer (KEP-2644)

---

## 1. Background & Motivation

KEP-2644 / KEP-2680 (`HonorPVReclaimPolicy`) introduces a **PV deletion-protection finalizer** so that a PV with `reclaimPolicy: Delete` cannot be garbage-collected by the API server before the in-tree controller has had a chance to delete the backing storage asset.

The **external-provisioner** already adds `external-provisioner.volume.kubernetes.io/finalizer` to CSI-provisioned PVs. The task is to add an **analogous in-tree finalizer** (`kubernetes.io/pv-controller`) that the **PersistentVolumeController** itself manages for PVs provisioned by in-tree volume plugins.

The existing code already handles the *CSI-migration rollback* case (removing the external-provisioner finalizer when migration is disabled). The new work adds:

1. A new constant for the in-tree finalizer.
2. Adding the finalizer when an in-tree PV is provisioned.
3. Removing the finalizer just before the in-tree controller deletes the backing storage (so the PV object can then be deleted).
4. Handling CSI-migration enable/disable transitions for the in-tree finalizer.

---

## 2. Target Files

| File | Nature of change |
|---|---|
| `pkg/controller/volume/persistentvolume/util/util.go` | Add new constant `PVDeletionInTreeProtectionFinalizer` |
| `pkg/controller/volume/persistentvolume/pv_controller.go` | Add finalizer at provision time; remove finalizer before in-tree delete |
| `pkg/controller/volume/persistentvolume/pv_controller_base.go` | Handle in-tree finalizer in `updateMigrationAnnotationsAndFinalizers` (migration enable/disable transitions) |
| `pkg/controller/volume/persistentvolume/pv_controller_test.go` | New test cases for the above |
| `pkg/controller/volume/persistentvolume/framework_test.go` | Helper additions if needed (likely none required) |

---

## 3. Detailed Specification

### 3.1 New Constant — `util/util.go`

Add immediately after `PVDeletionProtectionFinalizer`:

```go
// PVDeletionInTreeProtectionFinalizer is the finalizer added by the
// in-tree PV controller on PVs that were dynamically provisioned by
// an in-tree volume plugin. It prevents the PV object from being
// deleted before the controller has deleted the backing storage asset.
PVDeletionInTreeProtectionFinalizer = "kubernetes.io/pv-controller"
```

**Invariants:**
- The string value `"kubernetes.io/pv-controller"` must be used verbatim; it is the agreed KEP-2644 in-tree finalizer name.
- The constant lives in `pvutil` package so both `pv_controller.go` and `pv_controller_base.go` can reference it as `pvutil.PVDeletionInTreeProtectionFinalizer`.

---

### 3.2 Adding the Finalizer at Provision Time — `pv_controller.go`

**Location:** `provisionClaimOperation()`, after the PV object fields are set and *before* the `Create` retry loop (around line 1619–1622).

**Logic:**

```go
// Add the in-tree PV deletion protection finalizer when the
// HonorPVReclaimPolicy feature gate is enabled and the reclaim
// policy is Delete.
if utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy) &&
    volume.Spec.PersistentVolumeReclaimPolicy == v1.PersistentVolumeReclaimDelete {
    volume.Finalizers = append(volume.Finalizers, pvutil.PVDeletionInTreeProtectionFinalizer)
}
```

**Invariants:**
- Only add when `HonorPVReclaimPolicy` feature gate is **enabled**.
- Only add when `reclaimPolicy == Delete`. Retain/Recycle PVs must NOT get this finalizer.
- Only applies to in-tree provisioning (`provisionClaimOperation`). External provisioner path (`provisionClaimOperationExternal`) must NOT add this finalizer — the external-provisioner manages its own finalizer.
- The finalizer is added to the in-memory `volume` struct before the first `Create` call, so it is persisted atomically with the PV creation. No separate `Update` call is needed.
- If the `Create` call returns `AlreadyExists`, the existing PV is used as-is (no re-add of finalizer); this is the existing retry-idempotency behavior and must be preserved.
- Do NOT add the finalizer if the volume already has it (guard with `slice.ContainsString` or equivalent to be safe in retry scenarios, though in practice the PV is brand-new).

**Required import addition in `pv_controller.go`:**
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
"k8s.io/kubernetes/pkg/util/slice"
```
*(Check existing imports — `utilfeature` and `features` may already be present via `pv_controller_base.go`; if not, add them. `slice` is already imported in `pv_controller_base.go` but must be added to `pv_controller.go` if used there.)*

---

### 3.3 Removing the Finalizer Before In-Tree Deletion — `pv_controller.go`

**Location:** `deleteVolumeOperation()`, after `needsReclaim` is confirmed true and before `doDeleteVolume()` is called (around line 1263–1264).

**Logic:**

```go
// Remove the in-tree PV deletion protection finalizer before
// deleting the backing storage, so that the PV object can be
// garbage-collected after deletion succeeds.
if utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy) {
    if err := ctrl.removePVDeletionInTreeProtectionFinalizer(ctx, newVolume); err != nil {
        return "", err
    }
    // Re-read the volume after the finalizer update so we have the
    // latest ResourceVersion for the subsequent Delete call.
    newVolume, err = ctrl.kubeClient.CoreV1().PersistentVolumes().Get(
        context.TODO(), volume.Name, metav1.GetOptions{})
    if err != nil {
        klog.V(3).Infof("error reading persistent volume %q after removing finalizer: %v", volume.Name, err)
        return "", nil
    }
}
```

**New helper method** (add to `pv_controller.go`):

```go
// removePVDeletionInTreeProtectionFinalizer removes the in-tree PV
// deletion protection finalizer from the given volume, if present.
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

**Invariants:**
- The finalizer removal must happen **before** `doDeleteVolume()` is called. This is the critical ordering: remove finalizer → delete storage → delete PV object.
- If the finalizer is not present (e.g., PV was provisioned before the feature was enabled, or feature gate is off), the helper is a no-op.
- If the `Update` call fails, return the error so `deleteVolumeOperation` retries on the next sync. Do NOT proceed to delete storage if the finalizer removal failed.
- After removing the finalizer, re-fetch the volume from the API server to get the updated `ResourceVersion` before the subsequent `PersistentVolumes().Delete()` call. This prevents version-conflict errors.
- The `ctx` passed to the helper must be the same context passed into `deleteVolumeOperation` (which currently uses `context.TODO()` — keep consistent with existing code style).
- Do NOT call `storeVolumeUpdate` after the finalizer removal inside this helper; the volume will be deleted shortly and the cache will be updated by the delete event.

---

### 3.4 CSI Migration Transitions — `pv_controller_base.go`

**Location:** `updateMigrationAnnotationsAndFinalizers()` function (lines 380–435).

The existing code already removes `PVDeletionProtectionFinalizer` (external-provisioner finalizer) on CSI-migration rollback. The in-tree finalizer needs symmetric handling:

**Case A — Migration becomes ENABLED for a plugin:**
When `cmpm.IsMigrationEnabledForPlugin(provisioner)` is true and the `AnnMigratedTo` annotation is being set, the in-tree controller must **remove** `PVDeletionInTreeProtectionFinalizer` (because the CSI external-provisioner will now own deletion and will manage its own finalizer).

Add inside the `if cmpm.IsMigrationEnabledForPlugin(provisioner)` branch, after setting `ann[pvutil.AnnMigratedTo] = csiDriverName`:

```go
// Migration is now enabled: remove the in-tree finalizer so the
// external-provisioner can take over deletion responsibility.
if !claim && finalizers != nil &&
    utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy) {
    if slice.ContainsString(*finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil) {
        *finalizers = slice.RemoveString(
            *finalizers, pvutil.PVDeletionInTreeProtectionFinalizer, nil)
    }
}
```

**Case B — Migration becomes DISABLED for a plugin (rollback):**
When `migratedToDriver != ""` but migration is now off, the existing code removes `PVDeletionProtectionFinalizer`. No change needed for the in-tree finalizer here — the in-tree controller will re-add it on the next provisioning cycle if needed. However, if the PV already has `PVDeletionInTreeProtectionFinalizer` from before migration was enabled, it should be left alone (it is still valid).

**Invariants for migration transitions:**
- The `claim` parameter is `false` for PV calls and `true` for PVC calls. Finalizer manipulation only applies when `claim == false`.
- The `finalizers` pointer may be `nil` (for PVC calls); always guard with `finalizers != nil`.
- Feature gate `HonorPVReclaimPolicy` must be checked before any finalizer mutation.
- The function must return `true` (modified) when it mutates finalizers, so the caller (`updateVolumeMigrationAnnotationsAndFinalizers`) will persist the change.
- The existing removal of `PVDeletionProtectionFinalizer` on rollback (lines 426–430) must be preserved unchanged.

---

### 3.5 `syncVolume` — No Direct Change Required

`syncVolume` already calls `updateVolumeMigrationAnnotationsAndFinalizers` at the top, which will handle migration transitions. No additional hook is needed in `syncVolume` itself.

---

### 3.6 `deleteVolumeOperation` — Existing DeletionTimestamp Guard

The existing check at line 1250–1253:
```go
if newVolume.GetDeletionTimestamp() != nil {
    klog.V(3).Infof("Volume %q is already being deleted", volume.Name)
    return "", nil
}
```
must remain **before** the new finalizer-removal code. Order must be:
1. Get fresh volume from API server.
2. Check `DeletionTimestamp` — bail if already being deleted.
3. Check `needsReclaim` — bail if no longer needs reclaim.
4. **[NEW]** Remove in-tree finalizer if present.
5. Re-fetch volume.
6. Call `doDeleteVolume`.
7. Call `kubeClient.CoreV1().PersistentVolumes().Delete(...)`.

---

## 4. Feature Gate Gating

All new behavior is gated on `features.HonorPVReclaimPolicy` (`pkg/features/kube_features.go`).

- Current state: `Alpha`, `Default: false`.
- **No change to the feature gate definition is required** — it already exists.
- Every new code path that adds or removes `PVDeletionInTreeProtectionFinalizer` must check `utilfeature.DefaultFeatureGate.Enabled(features.HonorPVReclaimPolicy)`.
- When the gate is **off**, behavior is identical to today: no finalizer is added, no finalizer is removed, `deleteVolumeOperation` proceeds directly to `doDeleteVolume`.

---

## 5. Required Test Cases

### 5.1 In `pv_controller_test.go` — `TestControllerSync` additions

Add to the existing `tests` slice (all require `HonorPVReclaimPolicy=true`):

| Test ID | Scenario | Initial PV | Expected PV |
|---|---|---|---|
| `5-10` | In-tree provisioned PV gets in-tree finalizer added | PV with `AnnDynamicallyProvisioned=kubernetes.io/mock-volume`, `reclaimPolicy=Delete`, no finalizers | Same PV with `PVDeletionInTreeProtectionFinalizer` in finalizers |
| `5-11` | In-tree provisioned PV with `reclaimPolicy=Retain` does NOT get finalizer | PV with `AnnDynamicallyProvisioned=kubernetes.io/mock-volume`, `reclaimPolicy=Retain` | Same PV, no finalizers |

### 5.2 In `pv_controller_test.go` — `TestUpdateFinalizer` additions

Add to the existing `tests` slice in `TestUpdateFinalizer`:

| Test ID | Scenario | volumeAnnotations | volumeFinalizers | expVolumeFinalizers | expModified |
|---|---|---|---|---|---|
| `13-13` | Migration enabled, PV has in-tree finalizer → in-tree finalizer removed | `{AnnDynamicallyProvisioned: gcePlugin, AnnMigratedTo: gceDriver}` | `[PVDeletionInTreeProtectionFinalizer]` | `[]` | `true` |
| `13-14` | Migration enabled, PV has both finalizers → only in-tree removed | `{AnnDynamicallyProvisioned: gcePlugin, AnnMigratedTo: gceDriver}` | `[PVDeletionInTreeProtectionFinalizer, PVDeletionProtectionFinalizer]` | `[PVDeletionProtectionFinalizer]` | `true` |
| `13-15` | Migration disabled (rollback), PV has in-tree finalizer → in-tree finalizer kept | `{AnnDynamicallyProvisioned: gcePlugin, AnnMigratedTo: gceDriver}` | `[PVDeletionInTreeProtectionFinalizer]` | `[]` (in-tree removed, migration annotation removed) | `true` |
| `13-16` | Migration never enabled, in-tree finalizer present → no change | `{AnnDynamicallyProvisioned: gcePlugin}` (no AnnMigratedTo) | `[PVDeletionInTreeProtectionFinalizer]` | `[PVDeletionInTreeProtectionFinalizer]` | `false` |

### 