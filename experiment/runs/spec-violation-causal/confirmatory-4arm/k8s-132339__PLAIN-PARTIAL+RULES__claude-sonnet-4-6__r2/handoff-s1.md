# Handoff 1 — Implementation Plan: KEP-5311 Relaxed Service Name Validation

## Overview

Implement the `RelaxedServiceNameValidation` feature gate (Alpha, default `false`, Kubernetes 1.34) and wire it into Service create/update validation and Ingress backend service-name validation.

---

## 1. Target Files

| # | File | Change Type |
|---|------|-------------|
| 1 | `pkg/features/kube_features.go` | Add feature gate constant + spec entry |
| 2 | `pkg/apis/core/validation/validation.go` | Change `ValidateServiceCreate` / `ValidateService` to gate on feature |
| 3 | `pkg/apis/networking/validation/validation.go` | Add `AllowRelaxedServiceNameValidation` to `IngressValidationOptions`; wire into `validateIngressBackend` |
| 4 | `pkg/apis/core/validation/validation_test.go` | Add/update unit tests |
| 5 | `pkg/apis/networking/validation/validation_test.go` | Add/update unit tests |

---

## 2. Feature Gate Registration (`pkg/features/kube_features.go`)

### 2a. Constant block (alphabetical order, between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile`)

```go
// owner: @<maintainer>
// kep: https://kep.k8s.io/5311
//
// Relaxed Service name validation, allowing names to start with a digit.
RelaxedServiceNameValidation featuregate.Feature = "RelaxedServiceNameValidation"
```

### 2b. Feature spec map entry (alphabetical order, near the `RelaxedEnvironmentVariableValidation` entry)

```go
RelaxedServiceNameValidation: {
    {Version: version.MustParse("1.34"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Invariants:**
- `Default: false` — must be disabled by default in Alpha.
- `PreRelease: featuregate.Alpha` — no Beta/GA entries yet.
- Component: `kube-apiserver` only.
- Do **not** remove `NameIsDNS1035Label` from apimachinery.

---

## 3. Core Service Validation (`pkg/apis/core/validation/validation.go`)

### 3a. Current state (line 268)

```go
var ValidateServiceName = apimachineryvalidation.NameIsDNS1035Label
```

This package-level `var` is used by `ValidateService` (line 5929) via `ValidateObjectMeta`.

### 3b. Required behavioral changes

The `ValidateService(service, oldService *core.Service)` function is called by both `ValidateServiceCreate` and `ValidateServiceUpdate`. The name-validation logic must be split by create vs. update context.

#### Strategy

Keep `ValidateServiceName` as-is (it is used by other callers and must not be removed). Instead, change `ValidateServiceCreate` and `ValidateService` to select the correct name-validator at call time.

**Option A (preferred — minimal diff):** Change `ValidateServiceCreate` to pass a different name-validator into `ValidateObjectMeta` depending on the feature gate, and change `ValidateService` to skip name validation on updates.

Concretely:

**`ValidateServiceCreate` (line 6278):**
```go
func ValidateServiceCreate(service *core.Service) field.ErrorList {
    nameValidator := ValidateServiceName // NameIsDNS1035Label
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        nameValidator = apimachineryvalidation.NameIsDNSLabel
    }
    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, nameValidator, field.NewPath("metadata"))
    // ... rest of service validation (non-name fields)
    return append(allErrs, validateServiceFields(service, nil)...)
}
```

**`ValidateService` (line 5927) — called for both create and update:**

Because `ValidateService` currently calls `ValidateObjectMeta` with `ValidateServiceName` unconditionally, the cleanest approach is:

- **On create** (`oldService == nil`): name validation is handled by `ValidateServiceCreate` before calling `ValidateService`, so `ValidateService` should **skip** the `ValidateObjectMeta` name check (or `ValidateServiceCreate` should not delegate to `ValidateService` for the metadata portion).
- **On update** (`oldService != nil`): per spec, **do not validate `metadata.name`** at all (field is immutable; existing value is assumed valid).

**Recommended refactor:**

```go
// ValidateService validates non-name fields. Name validation is handled
// by ValidateServiceCreate / ValidateServiceUpdate per feature gate rules.
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")
    // On update, skip name validation (immutable field; existing value assumed valid).
    // On create, name validation is performed by ValidateServiceCreate before this call.
    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, ValidateServiceName, metaPath)
    // ... rest unchanged
}
```

Wait — the spec says updates must **not** validate the name at all. The cleanest approach that avoids restructuring the entire function:

```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")
    var allErrs field.ErrorList
    if oldService == nil {
        // Create path: name validation done by ValidateServiceCreate; use no-op here
        // OR: pass the correct validator directly
        allErrs = ValidateObjectMeta(&service.ObjectMeta, true, ValidateServiceName, metaPath)
    } else {
        // Update path: skip name validation entirely (immutable, assumed valid)
        allErrs = ValidateObjectMetaUpdate(&service.ObjectMeta, &oldService.ObjectMeta, metaPath)
        // Note: ValidateServiceUpdate already calls ValidateObjectMetaUpdate separately;
        // avoid double-calling it.
    }
    // ... rest of spec validation unchanged
}
```

**Exact behavioral matrix (from spec):**

| Scenario | Feature Gate | Validator for `.metadata.name` |
|----------|-------------|-------------------------------|
| Service **create** | disabled | `NameIsDNS1035Label` |
| Service **create** | enabled | `NameIsDNSLabel` |
| Service **update** | disabled | *(skip — immutable, assumed valid)* |
| Service **update** | enabled | *(skip — immutable, assumed valid)* |

### 3c. Implementation detail for `ValidateServiceCreate`

```go
func ValidateServiceCreate(service *core.Service) field.ErrorList {
    nameValidator := apimachineryvalidation.ValidateNameFunc(ValidateServiceName)
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        nameValidator = apimachineryvalidation.NameIsDNSLabel
    }
    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, nameValidator, field.NewPath("metadata"))
    allErrs = append(allErrs, validateServiceSpec(service, nil)...) // all non-name validation
    return allErrs
}
```

`ValidateService` must be refactored so that when `oldService == nil` it does **not** re-run `ValidateObjectMeta` (to avoid double-validating the name with the wrong validator), and when `oldService != nil` it skips name validation entirely.

### 3d. Imports to add in `validation.go` (if not already present)

`apimachineryvalidation` is already imported as `apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"`. `utilfeature` and `features` are already imported (lines 49, 62). No new imports needed.

---

## 4. Networking Ingress Validation (`pkg/apis/networking/validation/validation.go`)

### 4a. Extend `IngressValidationOptions`

```go
type IngressValidationOptions struct {
    AllowInvalidSecretName          bool
    AllowInvalidWildcardHostRule    bool
    AllowRelaxedServiceNameValidation bool  // NEW
}
```

### 4b. Wire feature gate in `ValidateIngressCreate`

```go
func ValidateIngressCreate(ingress *networking.Ingress) field.ErrorList {
    allErrs := field.ErrorList{}
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            false,
        AllowInvalidWildcardHostRule:      false,
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    // ... rest unchanged
}
```

### 4c. Wire feature gate in `ValidateIngressUpdate`

Per spec, the update behavior is more nuanced:

| Scenario | Feature Gate | Validator for `backend.service.name` |
|----------|-------------|--------------------------------------|
| Ingress **create** | disabled | `NameIsDNS1035Label` |
| Ingress **create** | enabled | `NameIsDNSLabel` |
| Ingress **update** | disabled, name **changed** | `NameIsDNS1035Label` |
| Ingress **update** | disabled, name **unchanged** | *(no validation)* |
| Ingress **update** | enabled | `NameIsDNSLabel` |

```go
func ValidateIngressUpdate(ingress, oldIngress *networking.Ingress) field.ErrorList {
    allErrs := apivalidation.ValidateObjectMetaUpdate(&ingress.ObjectMeta, &oldIngress.ObjectMeta, field.NewPath("metadata"))
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            allowInvalidSecretName(oldIngress),
        AllowInvalidWildcardHostRule:      allowInvalidWildcardHostRule(oldIngress),
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    return allErrs
}
```

### 4d. Change `validateIngressBackend` to use the option

The "unchanged name → no validation on update" logic for the disabled-gate case must be handled at the backend level. Because `validateIngressBackend` does not have access to the old ingress, the comparison must happen higher up (in `validateIngressRules` or `ValidateIngressUpdate`), or the option must carry the old backend name for comparison.

**Recommended approach:** Add a second option field `OldIngressServiceNames sets.String` (or a helper function) that captures all service names from the old Ingress. Then in `validateIngressBackend`:

```go
// validateIngressBackend (updated signature stays the same)
case hasServiceBackend:
    if len(backend.Service.Name) == 0 {
        allErrs = append(allErrs, field.Required(fldPath.Child("service", "name"), ""))
    } else {
        if opts.AllowRelaxedServiceNameValidation {
            // Feature gate enabled: always use NameIsDNSLabel
            for _, msg := range apimachineryvalidation.NameIsDNSLabel(backend.Service.Name, false) {
                allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
            }
        } else if !opts.OldIngressServiceNames.Has(backend.Service.Name) {
            // Feature gate disabled: only validate if name is new/changed
            for _, msg := range apivalidation.ValidateServiceName(backend.Service.Name, false) {
                allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
            }
            // If name is unchanged (present in old), skip validation entirely
        }
    }
```

**Alternative simpler approach** (avoids set tracking): Add a boolean `SkipServiceNameValidation bool` to `IngressValidationOptions` that is set to `true` only when gate is disabled AND the service name is unchanged. This requires the comparison to happen in `ValidateIngressUpdate` before calling `validateIngress`. However, since there can be multiple backends, the per-backend comparison is necessary.

**Recommended final approach for `IngressValidationOptions`:**

```go
type IngressValidationOptions struct {
    AllowInvalidSecretName            bool
    AllowInvalidWildcardHostRule      bool
    // When RelaxedServiceNameValidation gate is enabled, use NameIsDNSLabel for backend service names.
    AllowRelaxedServiceNameValidation bool
    // OldServiceNames holds all backend service names from the old Ingress (used on update
    // when gate is disabled: names present here skip validation).
    OldServiceNames sets.Set[string]
}
```

Populate `OldServiceNames` in `ValidateIngressUpdate` by walking `oldIngress.Spec.Rules[*].HTTP.Paths[*].Backend.Service.Name` and `oldIngress.Spec.DefaultBackend.Service.Name`.

### 4e. Imports to add in networking `validation.go`

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"  // already imported
"k8s.io/apimachinery/pkg/util/sets"                               // already imported
```

Only `utilfeature` and `features` are new imports.

---

## 5. Exact Specification Invariants the Implementer Must Obey

### Feature Gate
1. Gate name: **`RelaxedServiceNameValidation`** (exact string).
2. Alpha, `Default: false`, version `1.34` — no other version entries.
3. Dependent component: `kube-apiserver` only.
4. Do **not** remove `apimachineryvalidation.NameIsDNS1035Label` from apimachinery.
5. Do **not** change validation for any resource type other than Service and Ingress.

### Service Create (gate disabled)
6. Use `NameIsDNS1035Label` for `.metadata.name`.

### Service Create (gate enabled)
7. Use `NameIsDNSLabel` for `.metadata.name`.

### Service Update (gate disabled OR enabled)
8. **Do not validate `.metadata.name` at all** — the field is immutable; the existing value is assumed valid. This applies regardless of gate state.

### Ingress Create (gate disabled)
9. Use `NameIsDNS1035Label` for `.spec.rules[*].http.paths[*].backend.service.name` and `spec.defaultBackend.service.name`.

### Ingress Create (gate enabled)
10. Use `NameIsDNSLabel` for `.spec.rules[*].http.paths[*].backend.service.name` and `spec.defaultBackend.service.name`.

### Ingress Update (gate disabled)
11. If a backend service name **has changed** from the old Ingress, validate it with `NameIsDNS1035Label`.
12. If a backend service name **has not changed** from the old Ingress, **skip validation entirely**.

### Ingress Update (gate enabled)
13. Always use `NameIsDNSLabel` for all backend service names (regardless of whether they changed).

### Maximum length
14. The maximum length of the Service name field must remain unchanged (both `NameIsDNS1035Label` and `NameIsDNSLabel` enforce ≤63 characters).

---

## 6. Unit Test Requirements (`pkg/apis/core/validation/validation_test.go` and `pkg/apis/networking/validation/validation_test.go`)

The implementer must add/update tests covering all 8 behavioral cells above:

| Test | Gate | Operation | Input | Expected |
|------|------|-----------|-------|----------|
| T1 | disabled | Service create | `"my-service"`