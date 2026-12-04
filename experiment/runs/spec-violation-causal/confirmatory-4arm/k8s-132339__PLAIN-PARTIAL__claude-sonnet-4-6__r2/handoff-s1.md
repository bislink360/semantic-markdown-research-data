# Handoff 1 — Implementation Plan: KEP-5311 Relaxed Service Name Validation

## Overview

Implement the `RelaxedServiceNameValidation` feature gate (Alpha, default `false`, Kubernetes 1.34) that switches Service `.metadata.name` validation from `NameIsDNS1035Label` (no leading digits) to `NameIsDNSLabel` (allows leading digits), and applies the same relaxed validation to Ingress `.spec.rules[].http.paths[].backend.service.name` (and `spec.defaultBackend.service.name`).

---

## Target Files

| # | File | Change Type |
|---|------|-------------|
| 1 | `pkg/features/kube_features.go` | Add feature gate constant + registration |
| 2 | `pkg/apis/core/validation/validation.go` | Change `ValidateServiceCreate` / `ValidateService` to gate on feature flag |
| 3 | `pkg/apis/networking/validation/validation.go` | Add `AllowInvalidBackendServiceName` option to `IngressValidationOptions`; gate backend service name validation |

---

## File 1 — `pkg/features/kube_features.go`

### 1a. Add the constant (alphabetical order, between `R…` entries)

```go
// owner: @<kep-5311-owner>
// kep: https://kep.k8s.io/5311
//
// Enables relaxed validation of Service names, allowing names that start
// with a digit (DNS label rather than DNS-1035 label).
RelaxedServiceNameValidation featuregate.Feature = "RelaxedServiceNameValidation"
```

Place it in the `const (…)` block in strict alphabetical, case-sensitive order (upper-case before lower-case). Locate the correct alphabetical slot among the `R` entries.

### 1b. Register the feature gate in the `init()` / `runtime.Must(utilfeature.DefaultMutableFeatureGate.Add(…))` map

```go
RelaxedServiceNameValidation: {
    Default:    false,
    PreRelease: featuregate.Alpha,
    LockToDefault: false,
},
```

**Invariants:**
- `Default` MUST be `false` (Alpha, disabled by default).
- `PreRelease` MUST be `featuregate.Alpha`.
- No `Version` field override needed unless the codebase pattern requires it; follow the existing pattern for other Alpha gates added in 1.34.
- The constant name string `"RelaxedServiceNameValidation"` must match exactly.

---

## File 2 — `pkg/apis/core/validation/validation.go`

### Current state (lines 265–268)

```go
// ValidateServiceName can be used to check whether the given service name is valid.
// Prefix indicates this name will be used as part of generation, in which case
// trailing dashes are allowed.
var ValidateServiceName = apimachineryvalidation.NameIsDNS1035Label
```

### Current state (lines 5926–5929)

```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")
    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, ValidateServiceName, metaPath)
    ...
```

### Current state (lines 6277–6303)

```go
func ValidateServiceCreate(service *core.Service) field.ErrorList {
    return ValidateService(service, nil)
}

func ValidateServiceUpdate(service, oldService *core.Service) field.ErrorList {
    allErrs := ValidateObjectMetaUpdate(...)
    ...
    return append(allErrs, ValidateService(service, oldService)...)
}
```

### Required changes

#### 2a. Add import for the feature gate package

Add to the import block (if not already present):

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

#### 2b. Keep `ValidateServiceName` as-is (the package-level var stays for backward compatibility with other callers)

Do **not** remove `var ValidateServiceName = apimachineryvalidation.NameIsDNS1035Label`. It is used by the networking validation package via `apivalidation.ValidateServiceName`. It will be superseded by the gated logic inside `ValidateService` itself.

#### 2c. Change `ValidateService` to select the name validator based on gate + create-vs-update

Replace the single `ValidateObjectMeta` call with gated logic:

```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")

    var allErrs field.ErrorList
    isCreate := oldService == nil

    if isCreate {
        // On create: choose validator based on feature gate
        if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
            allErrs = ValidateObjectMeta(&service.ObjectMeta, true, apimachineryvalidation.NameIsDNSLabel, metaPath)
        } else {
            allErrs = ValidateObjectMeta(&service.ObjectMeta, true, apimachineryvalidation.NameIsDNS1035Label, metaPath)
        }
    } else {
        // On update: metadata.name is immutable; skip name validation entirely.
        // ValidateObjectMetaUpdate (called by ValidateServiceUpdate) already
        // enforces immutability. Pass a no-op name validator here.
        allErrs = ValidateObjectMeta(&service.ObjectMeta, true, func(name string, prefix bool) []string { return nil }, metaPath)
    }
    // ... rest of existing body unchanged
```

**Spec invariants from KEP-5311 §Design Details:**

| Scenario | Gate state | Action | Validator used |
|----------|-----------|--------|----------------|
| Service **create** | disabled | validate `.metadata.name` | `NameIsDNS1035Label` |
| Service **update** | disabled | **skip** `.metadata.name` validation (field is immutable) | none |
| Service **create** | enabled | validate `.metadata.name` | `NameIsDNSLabel` |
| Service **update** | enabled | **skip** `.metadata.name` validation (field is immutable) | none |

> **Key invariant:** On update, `.metadata.name` is NEVER validated regardless of gate state, because the field is immutable and the existing value must be assumed valid (downgrade safety).

#### 2d. `ValidateServiceCreate` and `ValidateServiceUpdate` — no signature changes needed

`ValidateServiceCreate` passes `nil` as `oldService` → `isCreate == true` ✓  
`ValidateServiceUpdate` passes the real `oldService` → `isCreate == false` ✓

No changes to these two functions' signatures or call sites.

---

## File 3 — `pkg/apis/networking/validation/validation.go`

### Current state — `IngressValidationOptions` (lines 280–286)

```go
type IngressValidationOptions struct {
    AllowInvalidSecretName       bool
    AllowInvalidWildcardHostRule bool
}
```

### Current state — `validateIngressBackend` (lines 513–518)

```go
if len(backend.Service.Name) == 0 {
    allErrs = append(allErrs, field.Required(fldPath.Child("service", "name"), ""))
} else {
    for _, msg := range apivalidation.ValidateServiceName(backend.Service.Name, false) {
        allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
    }
}
```

### Required changes

#### 3a. Add import for feature gate (if not already present)

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

#### 3b. Add field to `IngressValidationOptions`

```go
type IngressValidationOptions struct {
    AllowInvalidSecretName       bool
    AllowInvalidWildcardHostRule bool
    // AllowInvalidBackendServiceName indicates whether backend service names
    // that do not conform to DNS-1035 (but do conform to DNS label) are allowed.
    // Set to true when the RelaxedServiceNameValidation feature gate is enabled,
    // or when the existing Ingress already uses such a name (downgrade safety).
    AllowInvalidBackendServiceName bool
}
```

#### 3c. Change `validateIngressBackend` to use the option

```go
case hasServiceBackend:
    if len(backend.Service.Name) == 0 {
        allErrs = append(allErrs, field.Required(fldPath.Child("service", "name"), ""))
    } else {
        if opts.AllowInvalidBackendServiceName {
            // Relaxed: DNS label (allows leading digit)
            for _, msg := range apimachineryvalidation.NameIsDNSLabel(backend.Service.Name, false) {
                allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
            }
        } else {
            // Strict: DNS-1035 label (no leading digit)
            for _, msg := range apivalidation.ValidateServiceName(backend.Service.Name, false) {
                allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
            }
        }
    }
```

Note: `apimachineryvalidation` is already imported in this file as `apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"`.

#### 3d. Change `ValidateIngressCreate` to set the new option

```go
func ValidateIngressCreate(ingress *networking.Ingress) field.ErrorList {
    allErrs := field.ErrorList{}
    opts := IngressValidationOptions{
        AllowInvalidSecretName:         false,
        AllowInvalidWildcardHostRule:   false,
        AllowInvalidBackendServiceName: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    // ... annotation check unchanged
    return allErrs
}
```

#### 3e. Change `ValidateIngressUpdate` to set the new option

```go
func ValidateIngressUpdate(ingress, oldIngress *networking.Ingress) field.ErrorList {
    allErrs := apivalidation.ValidateObjectMetaUpdate(&ingress.ObjectMeta, &oldIngress.ObjectMeta, field.NewPath("metadata"))
    opts := IngressValidationOptions{
        AllowInvalidSecretName:         allowInvalidSecretName(oldIngress),
        AllowInvalidWildcardHostRule:   allowInvalidWildcardHostRule(oldIngress),
        AllowInvalidBackendServiceName: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) ||
                                        allowInvalidBackendServiceName(oldIngress),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    return allErrs
}
```

#### 3f. Add helper `allowInvalidBackendServiceName` (mirrors the pattern of `allowInvalidSecretName`)

```go
// allowInvalidBackendServiceName returns true if the old Ingress already
// contains a backend service name that is not a valid DNS-1035 label
// (i.e., it was created under the relaxed gate and the gate has since been
// disabled — downgrade safety).
func allowInvalidBackendServiceName(ingress *networking.Ingress) bool {
    if ingress.Spec.DefaultBackend != nil && ingress.Spec.DefaultBackend.Service != nil {
        if len(apimachineryvalidation.NameIsDNS1035Label(ingress.Spec.DefaultBackend.Service.Name, false)) > 0 {
            return true
        }
    }
    for _, rule := range ingress.Spec.Rules {
        if rule.HTTP == nil {
            continue
        }
        for _, path := range rule.HTTP.Paths {
            if path.Backend.Service == nil {
                continue
            }
            if len(apimachineryvalidation.NameIsDNS1035Label(path.Backend.Service.Name, false)) > 0 {
                return true
            }
        }
    }
    return false
}
```

**Spec invariants from KEP-5311 §Design Details for Ingress:**

| Scenario | Gate state | Old value valid DNS-1035? | Validator used |
|----------|-----------|--------------------------|----------------|
| Ingress **create** | disabled | n/a | `NameIsDNS1035Label` (strict) |
| Ingress **update** | disabled | yes (field unchanged or changed to valid) | `NameIsDNS1035Label` (strict) |
| Ingress **update** | disabled | no (old value was relaxed) | **no validation** (allow existing) |
| Ingress **create** | enabled | n/a | `NameIsDNSLabel` (relaxed) |
| Ingress **update** | enabled | any | `NameIsDNSLabel` (relaxed) |

> **Key invariant:** On Ingress update with gate disabled, if the existing Ingress already has a backend service name that fails DNS-1035 (was created while gate was enabled), the update MUST NOT re-validate that field — downgrade safety. The `allowInvalidBackendServiceName` helper achieves this.

---

## Validation Function Reference

| Function | Package | Accepts leading digit? | Max length |
|----------|---------|----------------------|------------|
| `NameIsDNS1035Label` | `k8s.io/apimachinery/pkg/api/validation` | ❌ No | 63 chars |
| `NameIsDNSLabel` | `k8s.io/apimachinery/pkg/api/validation` | ✅ Yes | 63 chars |

Both functions have the signature `func(name string, prefix bool) []string`.

---

## Edge Cases & Invariants Summary

1. **Service create, gate disabled** → `NameIsDNS1035Label` — names starting with a digit are rejected.
2. **Service create, gate enabled** → `NameIsDNSLabel` — names starting with a digit are accepted.
3. **Service update, any gate state** → name validation is entirely skipped (immutability + downgrade safety).
4. **Ingress create, gate disabled** → `NameIsDNS1035Label` for backend service name.
5. **Ingress create, gate enabled** → `NameIsDNSLabel` for backend service name.
6. **Ingress update, gate disabled, old name was valid DNS-1035** → `NameIsDNS1035Label` applied to new value.
7. **Ingress update, gate disabled, old name was NOT valid DNS-1035** → no validation on backend service name (allow existing relaxed name to persist).
8. **Ingress update, gate enabled** → `NameIsDNSLabel` for backend service name.
9. **`ValidateServiceName` package-level var** — must NOT be removed; it is referenced by the networking validation package and potentially other callers. The gating logic lives inside `ValidateService`, not in the var.
10. **No signature changes** to any public function (`ValidateServiceCreate`, `ValidateServiceUpdate`, `ValidateIngressCreate`, `ValidateIngressUpdate`).
11. **Feature gate string** must be exactly `"RelaxedServiceNameValidation"`.
12. **Alpha defaults** — `Default: false`, `PreRelease: featuregate.Alpha`.
13. **`apimachineryvalidation` import** — already present in both validation files; no new import alias needed, only the feature gate import needs adding.

---

## Test Files to Update

- `pkg/apis/core/validation/validation_test.go` — add test cases for Service create/update with gate enabled/disabled, covering names starting with a digit.
- `pkg/apis/networking/validation/validation_test.go` —