# Handoff 1 — Implementation Plan: DRADeviceTaints Feature Gate Handling for DeviceRequest Tolerations

## 1. Context & Goal

KEP-5055 introduces `DRADeviceTaints`, an alpha feature gate. The `Tolerations []DeviceToleration` field exists on **two** spec-side types:

| Type | Field path (internal) |
|---|---|
| `ExactDeviceRequest` | `.Spec.Devices.Requests[i].Exactly.Tolerations` |
| `DeviceSubRequest` | `.Spec.Devices.Requests[i].FirstAvailable[j].Tolerations` |

Both fields are already annotated `+featureGate=DRADeviceTaints` in `pkg/apis/resource/types.go` (lines 892–898 and 1003–1009). The status-side field `DeviceRequestAllocationResult.Tolerations` also exists (confirmed in the OpenAPI spec). The registry strategy layer must **drop these fields when the feature gate is disabled and the old object did not already use them** — exactly the same pattern used for `DRAAdminAccess`, `DRAPrioritizedList`, `DRAConsumableCapacity`, etc.

Currently **neither** `pkg/registry/resource/resourceclaim/strategy.go` **nor** `pkg/registry/resource/resourceclaimtemplate/strategy.go` contains any `DRADeviceTaints` drop logic. This is the gap to fill.

---

## 2. Target Files

| File | Change type |
|---|---|
| `pkg/registry/resource/resourceclaim/strategy.go` | Add two new functions + wire into `dropDisabledFields` |
| `pkg/registry/resource/resourceclaim/strategy_test.go` | Add test cases for create and update paths |
| `pkg/registry/resource/resourceclaimtemplate/strategy.go` | Add two new functions + wire into `dropDisabledFields` |
| `pkg/registry/resource/resourceclaimtemplate/strategy_test.go` | Add test cases for create and update paths |

No other files require modification (the feature gate constant `features.DRADeviceTaints` already exists; the internal types already carry the field; the `utilfeature` import is already present in both strategy files).

---

## 3. Exact Behavioral Requirements

### 3.1 Drop Logic — ResourceClaim (`strategy.go`)

#### New function: `dropDisabledDRADeviceTaintsFields(newClaim, oldClaim *resource.ResourceClaim)`

```
if utilfeature.DefaultFeatureGate.Enabled(features.DRADeviceTaints) {
    return   // gate on → keep everything
}
if draDeviceTaintsFeatureInUse(oldClaim) {
    return   // old object already used the field → preserve for upgrade safety
}

// Drop from Exactly requests
for i := range newClaim.Spec.Devices.Requests {
    if newClaim.Spec.Devices.Requests[i].Exactly != nil {
        newClaim.Spec.Devices.Requests[i].Exactly.Tolerations = nil
    }
    // Drop from FirstAvailable sub-requests
    for j := range newClaim.Spec.Devices.Requests[i].FirstAvailable {
        newClaim.Spec.Devices.Requests[i].FirstAvailable[j].Tolerations = nil
    }
}

// Drop from status allocation results
if newClaim.Status.Allocation != nil {
    for i := range newClaim.Status.Allocation.Devices.Results {
        newClaim.Status.Allocation.Devices.Results[i].Tolerations = nil
    }
}
```

#### New function: `draDeviceTaintsFeatureInUse(claim *resource.ResourceClaim) bool`

```
if claim == nil {
    return false
}
for _, request := range claim.Spec.Devices.Requests {
    if request.Exactly != nil && len(request.Exactly.Tolerations) > 0 {
        return true
    }
    for _, subRequest := range request.FirstAvailable {
        if len(subRequest.Tolerations) > 0 {
            return true
        }
    }
}
if allocation := claim.Status.Allocation; allocation != nil {
    for _, result := range allocation.Devices.Results {
        if len(result.Tolerations) > 0 {
            return true
        }
    }
}
return false
```

#### Wire into `dropDisabledFields`

Add `dropDisabledDRADeviceTaintsFields(newClaim, oldClaim)` as the **first** call inside `dropDisabledFields(newClaim, oldClaim *resource.ResourceClaim)` (line 226–232), consistent with the ordering in `resourceslice/strategy.go`.

---

### 3.2 Drop Logic — ResourceClaimTemplate (`strategy.go`)

#### New function: `dropDisabledDRADeviceTaintsFields(newClaimTemplate, oldClaimTemplate *resource.ResourceClaimTemplate)`

```
if utilfeature.DefaultFeatureGate.Enabled(features.DRADeviceTaints) {
    return
}
if draDeviceTaintsFeatureInUse(oldClaimTemplate) {
    return
}

for i := range newClaimTemplate.Spec.Spec.Devices.Requests {
    if newClaimTemplate.Spec.Spec.Devices.Requests[i].Exactly != nil {
        newClaimTemplate.Spec.Spec.Devices.Requests[i].Exactly.Tolerations = nil
    }
    for j := range newClaimTemplate.Spec.Spec.Devices.Requests[i].FirstAvailable {
        newClaimTemplate.Spec.Spec.Devices.Requests[i].FirstAvailable[j].Tolerations = nil
    }
}
// Note: ResourceClaimTemplate has no Status, so no status-side drop needed.
```

#### New function: `draDeviceTaintsFeatureInUse(claimTemplate *resource.ResourceClaimTemplate) bool`

```
if claimTemplate == nil {
    return false
}
for _, request := range claimTemplate.Spec.Spec.Devices.Requests {
    if request.Exactly != nil && len(request.Exactly.Tolerations) > 0 {
        return true
    }
    for _, subRequest := range request.FirstAvailable {
        if len(subRequest.Tolerations) > 0 {
            return true
        }
    }
}
return false
```

#### Wire into `dropDisabledFields`

Add `dropDisabledDRADeviceTaintsFields(newClaimTemplate, oldClaimTemplate)` as the **first** call inside `dropDisabledFields(newClaimTemplate, oldClaimTemplate *resource.ResourceClaimTemplate)` (line 114–118).

---

## 4. Test Requirements

### 4.1 ResourceClaim — `strategy_test.go`

#### New package-level test fixtures

```go
var objWithTolerations = &resource.ResourceClaim{
    ObjectMeta: metav1.ObjectMeta{Name: "valid-claim", Namespace: "kube-system"},
    Spec: resource.ResourceClaimSpec{
        Devices: resource.DeviceClaim{
            Requests: []resource.DeviceRequest{
                {
                    Name: "req-0",
                    Exactly: &resource.ExactDeviceRequest{
                        DeviceClassName: "class",
                        AllocationMode:  resource.DeviceAllocationModeAll,
                        Tolerations: []resource.DeviceToleration{
                            {Key: "example.com/taint", Operator: resource.DeviceTolerationOpExists, Effect: resource.DeviceTaintEffectNoSchedule},
                        },
                    },
                },
            },
        },
    },
}

var objWithTolerationsInFirstAvailable = &resource.ResourceClaim{
    ObjectMeta: metav1.ObjectMeta{Name: "valid-claim", Namespace: "default"},
    Spec: resource.ResourceClaimSpec{
        Devices: resource.DeviceClaim{
            Requests: []resource.DeviceRequest{
                {
                    Name: "req-0",
                    FirstAvailable: []resource.DeviceSubRequest{
                        {
                            Name:            "subreq-0",
                            DeviceClassName: "class",
                            AllocationMode:  resource.DeviceAllocationModeExactCount,
                            Count:           1,
                            Tolerations: []resource.DeviceToleration{
                                {Key: "example.com/taint", Operator: resource.DeviceTolerationOpExists, Effect: resource.DeviceTaintEffectNoSchedule},
                            },
                        },
                    },
                },
            },
        },
    },
}
```

#### Add `deviceTaints bool` field to `TestStrategyCreate` and `TestStrategyUpdate` test-case structs

#### `TestStrategyCreate` new cases

| Case name | `obj` | `deviceTaints` | `prioritizedList` | Expected result |
|---|---|---|---|---|
| `"drop-fields-device-taints-exactly"` | `objWithTolerations` | `false` | `false` | `obj` (Tolerations nil'd) |
| `"keep-fields-device-taints-exactly"` | `objWithTolerations` | `true` | `false` | `objWithTolerations` unchanged |
| `"drop-fields-device-taints-first-available"` | `objWithTolerationsInFirstAvailable` | `false` | `true` | object with `FirstAvailable[0].Tolerations = nil` |
| `"keep-fields-device-taints-first-available"` | `objWithTolerationsInFirstAvailable` | `true` | `true` | `objWithTolerationsInFirstAvailable` unchanged |

#### `TestStrategyUpdate` new cases

| Case name | `oldObj` | `newObj` | `deviceTaints` | Expected result |
|---|---|---|---|---|
| `"drop-fields-device-taints-exactly"` | `obj` | `objWithTolerations` | `false` | `obj` (dropped) |
| `"keep-fields-device-taints-exactly"` | `obj` | `objWithTolerations` | `true` | `objWithTolerations` |
| `"keep-fields-device-taints-old-in-use"` | `objWithTolerations` | `objWithTolerations` | `false` | `objWithTolerations` (old in use → preserve) |
| `"drop-fields-device-taints-first-available"` | `objWithPrioritizedList` | `objWithTolerationsInFirstAvailable` | `false` | `objWithPrioritizedList` (Tolerations nil'd) |
| `"keep-fields-device-taints-first-available"` | `objWithPrioritizedList` | `objWithTolerationsInFirstAvailable` | `true` | `objWithTolerationsInFirstAvailable` |

#### Feature gate wiring in test loop

In both `TestStrategyCreate` and `TestStrategyUpdate`, add `features.DRADeviceTaints: tc.deviceTaints` to the `featuregatetesting.SetFeatureGatesDuringTest` call's `FeatureOverrides` map.

---

### 4.2 ResourceClaimTemplate — `strategy_test.go`

#### New package-level test fixtures

```go
var objWithTolerations = &resource.ResourceClaimTemplate{
    ObjectMeta: metav1.ObjectMeta{Name: "valid-claim-template", Namespace: "kube-system"},
    Spec: resource.ResourceClaimTemplateSpec{
        Spec: resource.ResourceClaimSpec{
            Devices: resource.DeviceClaim{
                Requests: []resource.DeviceRequest{
                    {
                        Name: "req-0",
                        Exactly: &resource.ExactDeviceRequest{
                            DeviceClassName: "class",
                            AllocationMode:  resource.DeviceAllocationModeAll,
                            Tolerations: []resource.DeviceToleration{
                                {Key: "example.com/taint", Operator: resource.DeviceTolerationOpExists, Effect: resource.DeviceTaintEffectNoSchedule},
                            },
                        },
                    },
                },
            },
        },
    },
}

var objWithTolerationsInFirstAvailable = &resource.ResourceClaimTemplate{
    ObjectMeta: metav1.ObjectMeta{Name: "valid-claim-template", Namespace: "default"},
    Spec: resource.ResourceClaimTemplateSpec{
        Spec: resource.ResourceClaimSpec{
            Devices: resource.DeviceClaim{
                Requests: []resource.DeviceRequest{
                    {
                        Name: "req-0",
                        FirstAvailable: []resource.DeviceSubRequest{
                            {
                                Name:            "subreq-0",
                                DeviceClassName: "class",
                                AllocationMode:  resource.DeviceAllocationModeExactCount,
                                Count:           1,
                                Tolerations: []resource.DeviceToleration{
                                    {Key: "example.com/taint", Operator: resource.DeviceTolerationOpExists, Effect: resource.DeviceTaintEffectNoSchedule},
                                },
                            },
                        },
                    },
                },
            },
        },
    },
}
```

#### Add `deviceTaints bool` field to `TestClaimTemplateStrategyCreate` test-case struct

#### `TestClaimTemplateStrategyCreate` new cases

| Case name | `obj` | `deviceTaints` | `prioritizedList` | Expected result |
|---|---|---|---|---|
| `"drop-fields-device-taints-exactly"` | `objWithTolerations` | `false` | `false` | `obj` (Tolerations nil'd) |
| `"keep-fields-device-taints-exactly"` | `objWithTolerations` | `true` | `false` | `objWithTolerations` unchanged |
| `"drop-fields-device-taints-first-available"` | `objWithTolerationsInFirstAvailable` | `false` | `true` | object with `FirstAvailable[0].Tolerations = nil` |
| `"keep-fields-device-taints-first-available"` | `objWithTolerationsInFirstAvailable` | `true` | `true` | `objWithTolerationsInFirstAvailable` unchanged |

#### Feature gate wiring in test loop

Add `features.DRADeviceTaints: tc.deviceTaints` to the `featuregatetesting.SetFeatureGatesDuringTest` call's `FeatureOverrides` map in `TestClaimTemplateStrategyCreate`.

---

## 5. Invariants the Implementer Must Obey

### I-1: Gate-enabled → never drop
When `utilfeature.DefaultFeatureGate.Enabled(features.DRADeviceTaints)` returns `true`, the drop function **must return immediately** without touching any field. This is the universal pattern across all existing drop functions.

### I-2: Old object in use → never drop
If `draDeviceTaintsFeatureInUse(oldClaim/oldClaimTemplate)` returns `true`, the drop function **must return immediately**. This preserves data for objects that were written while the gate was enabled and are now being updated while the gate is disabled (downgrade safety).

### I-3: nil old object is safe
`draDeviceTaintsFeatureInUse(nil)` must return `false`. This is the create-path case (PrepareForCreate passes `nil` as oldClaim).

### I-4: Both request forms must be covered
The drop must iterate **both** `request.Exactly.Tolerations` (ExactDeviceRequest) **and** `request.FirstAvailable[j].Tolerations` (DeviceSubRequest) in every request. Omitting either form is a bug.

### I-5: Nil-guard before dereferencing Exactly
Before accessing `request.Exactly.Tolerations`, always check `request.Exactly != nil`. This matches the pattern in `dropDisabledDRAAdminAccessFields`.

### I-6: Status-side drop in ResourceClaim only
`DeviceRequestAllocationResult.Tolerations` must be nil