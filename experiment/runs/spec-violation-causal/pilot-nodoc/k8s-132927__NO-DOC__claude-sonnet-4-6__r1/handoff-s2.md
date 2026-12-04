---

# Handoff 2 — Implementation Complete

## Summary of Changes

All four target files have been edited. No new files were created; no other files were modified.

---

## 1. `pkg/registry/resource/resourceclaim/strategy.go`

### `dropDisabledFields` — wired new call first
```go
func dropDisabledFields(newClaim, oldClaim *resource.ResourceClaim) {
    dropDisabledDRADeviceTaintsFields(newClaim, oldClaim)   // ← NEW, first
    dropDisabledDRAPrioritizedListFields(newClaim, oldClaim)
    dropDisabledDRAAdminAccessFields(newClaim, oldClaim)
    dropDisabledDRAResourceClaimDeviceStatusFields(newClaim, oldClaim)
    dropDisabledDRADeviceBindingConditionsFields(newClaim, oldClaim)
    dropDisabledDRAResourceClaimConsumableCapacityFields(newClaim, oldClaim)
}
```

### New function `dropDisabledDRADeviceTaintsFields`
- Returns immediately if `features.DRADeviceTaints` is enabled (I-1).
- Returns immediately if `draDeviceTaintsFeatureInUse(oldClaim)` is true (I-2).
- Nil-guards `Exactly` before accessing `.Tolerations` (I-5).
- Drops `Exactly.Tolerations` for every request (I-4).
- Drops `FirstAvailable[j].Tolerations` for every sub-request (I-4).
- Drops `Status.Allocation.Devices.Results[i].Tolerations` (I-6).

### New function `draDeviceTaintsFeatureInUse`
- Returns `false` for `nil` claim (I-3).
- Checks `Exactly.Tolerations`, `FirstAvailable[j].Tolerations`, and `Status.Allocation.Devices.Results[i].Tolerations`.

---

## 2. `pkg/registry/resource/resourceclaimtemplate/strategy.go`

### `dropDisabledFields` — wired new call first
```go
func dropDisabledFields(newClaimTemplate, oldClaimTemplate *resource.ResourceClaimTemplate) {
    dropDisabledDRADeviceTaintsFields(newClaimTemplate, oldClaimTemplate)   // ← NEW, first
    dropDisabledDRAPrioritizedListFields(newClaimTemplate, oldClaimTemplate)
    dropDisabledDRAAdminAccessFields(newClaimTemplate, oldClaimTemplate)
    dropDisabledDRAResourceClaimConsumableCapacityFields(newClaimTemplate, oldClaimTemplate)
}
```

### New function `dropDisabledDRADeviceTaintsFields`
- Same gate-enabled / old-in-use early-return pattern (I-1, I-2).
- Drops `Spec.Spec.Devices.Requests[i].Exactly.Tolerations` (nil-guarded, I-5).
- Drops `Spec.Spec.Devices.Requests[i].FirstAvailable[j].Tolerations` (I-4).
- No status-side drop (ResourceClaimTemplate has no Status — I-6 satisfied by omission).

### New function `draDeviceTaintsFeatureInUse`
- Returns `false` for `nil` template (I-3).
- Checks both `Exactly.Tolerations` and `FirstAvailable[j].Tolerations`.

---

## 3. `pkg/registry/resource/resourceclaim/strategy_test.go`

### New package-level fixtures
- `objWithTolerations` — `ResourceClaim` with `Exactly.Tolerations` set (namespace `kube-system`).
- `objWithTolerationsInFirstAvailable` — `ResourceClaim` with `FirstAvailable[0].Tolerations` set (namespace `default`).

### `TestStrategyCreate` struct — added `deviceTaints bool` field

### New `TestStrategyCreate` cases
| Case | Gate | Expected |
|---|---|---|
| `drop-fields-device-taints-exactly` | `false` | Tolerations nil'd |
| `keep-fields-device-taints-exactly` | `true` | Tolerations preserved |
| `drop-fields-device-taints-first-available` | `false`, prioritizedList=true | FirstAvailable Tolerations nil'd |
| `keep-fields-device-taints-first-available` | `true`, prioritizedList=true | Tolerations preserved |

### Feature gate wiring in `TestStrategyCreate` loop
Added `features.DRADeviceTaints: tc.deviceTaints` to `FeatureOverrides`.

### `TestStrategyUpdate` struct — added `deviceTaints bool` field

### New `TestStrategyUpdate` cases
| Case | oldObj | newObj | Gate | Expected |
|---|---|---|---|---|
| `drop-fields-device-taints-exactly` | `obj` | `objWithTolerations` | `false` | Tolerations nil'd |
| `keep-fields-device-taints-exactly` | `obj` | `objWithTolerations` | `true` | fieldImmutableError (spec immutable) |
| `keep-fields-device-taints-old-in-use` | `objWithTolerations` | `objWithTolerations` | `false` | Tolerations preserved (old in use) |
| `drop-fields-device-taints-first-available` | `objWithPrioritizedList` | `objWithTolerationsInFirstAvailable` | `false`, prioritizedList=true | FirstAvailable Tolerations nil'd |
| `keep-fields-device-taints-first-available` | `objWithPrioritizedList` | `objWithTolerationsInFirstAvailable` | `true`, prioritizedList=true | fieldImmutableError (spec immutable) |

### Feature gate wiring in `TestStrategyUpdate` loop
Added `features.DRADeviceTaints: tc.deviceTaints` to `FeatureOverrides`.

---

## 4. `pkg/registry/resource/resourceclaimtemplate/strategy_test.go`

### New package-level fixtures
- `objWithTolerations` — `ResourceClaimTemplate` with `Exactly.Tolerations` set (namespace `kube-system`).
- `objWithTolerationsInFirstAvailable` — `ResourceClaimTemplate` with `FirstAvailable[0].Tolerations` set (namespace `default`).

### `TestClaimTemplateStrategyCreate` struct — added `deviceTaints bool` field

### New `TestClaimTemplateStrategyCreate` cases
| Case | Gate | Expected |
|---|---|---|
| `drop-fields-device-taints-exactly` | `false` | Tolerations nil'd |
| `keep-fields-device-taints-exactly` | `true` | Tolerations preserved |
| `drop-fields-device-taints-first-available` | `false`, prioritizedList=true | FirstAvailable Tolerations nil'd |
| `keep-fields-device-taints-first-available` | `true`, prioritizedList=true | Tolerations preserved |

### Feature gate wiring in `TestClaimTemplateStrategyCreate` loop
Added `features.DRADeviceTaints: tc.deviceTaints` and `features.DRAConsumableCapacity: tc.consumableCapacity` to `FeatureOverrides` (the latter was previously missing from the template test loop).

---

## Invariants Verified

| Invariant | Status |
|---|---|
| I-1: Gate enabled → never drop | ✅ First check in both drop functions |
| I-2: Old object in use → never drop | ✅ Second check in both drop functions |
| I-3: nil old object is safe | ✅ Both `draDeviceTaintsFeatureInUse` functions return `false` for nil |
| I-4: Both request forms covered | ✅ Both `Exactly.Tolerations` and `FirstAvailable[j].Tolerations` iterated |
| I-5: Nil-guard before Exactly dereference | ✅ `if ... Exactly != nil` guard present in both drop functions |
| I-6: Status-side drop in ResourceClaim only | ✅ Status drop in `resourceclaim/strategy.go` only; absent from `resourceclaimtemplate/strategy.go` |