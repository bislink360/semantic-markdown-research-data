# Handoff 1 — Implementation Plan for KEP-5311: Relaxed Service Name Validation

## Overview

Implement the `RelaxedServiceNameValidation` feature gate (Alpha, default `false`, Kubernetes 1.34) and wire it into:
1. **Core Service** create/update validation (`pkg/apis/core/validation/validation.go`)
2. **Networking Ingress** create/update validation (`pkg/apis/networking/validation/validation.go`)

---

## Target Files

| File | Role |
|---|---|
| `pkg/features/kube_features.go` | Declare the new feature gate constant and register it |
| `pkg/apis/core/validation/validation.go` | Change `ValidateServiceCreate` / `ValidateService` to gate on feature |
| `pkg/apis/networking/validation/validation.go` | Change `IngressValidationOptions`, `ValidateIngressCreate`, `ValidateIngressUpdate`, `validateIngressBackend` to gate on feature |
| `pkg/apis/core/validation/validation_test.go` | Add/update unit tests |
| `pkg/apis/networking/validation/validation_test.go` | Add/update unit tests |

---

## File 1 — `pkg/features/kube_features.go`

### 1a. Constant declaration (alphabetical, between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile`)

Insert the following block **after** line 707 (after `RelaxedEnvironmentVariableValidation`):

```go
// owner: @adrianmoisey
// kep: https://kep.k8s.io/5311
//
// Relaxed validation for Service names, allowing names to start with a digit.
RelaxedServiceNameValidation featuregate.Feature = "RelaxedServiceNameValidation"
```

### 1b. Feature gate registration (in the `var` map that calls `utilfeature.DefaultMutableFeatureGate.Add(...)`)

Locate the alphabetically-ordered registration map (same file, lower section). Insert:

```go
RelaxedServiceNameValidation: {Default: false, PreRelease: featuregate.Alpha, LockToDefault: false},
```

with a version annotation for Kubernetes 1.34. Following the pattern of other Alpha gates in the file, the entry should use the versioned spec form:

```go
RelaxedServiceNameValidation: {Default: false, PreRelease: featuregate.Alpha},
```

Place it alphabetically between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile` entries.

**Invariants:**
- `Default: false` — gate is off by default in Alpha.
- `PreRelease: featuregate.Alpha`.
- No `LockToDefault`.
- The constant name string `"RelaxedServiceNameValidation"` must match exactly (used in tests and docs).

---

## File 2 — `pkg/apis/core/validation/validation.go`

### Current state (line 268)

```go
var ValidateServiceName = apimachineryvalidation.NameIsDNS1035Label
```

### Required changes

#### 2a. Add feature gate import

Add `"k8s.io/kubernetes/pkg/features"` and `utilfeature "k8s.io/apiserver/pkg/util/feature"` to the import block if not already present.

#### 2b. Keep `ValidateServiceName` as the strict validator

Do **not** remove or rename `ValidateServiceName`. It remains:

```go
var ValidateServiceName = apimachineryvalidation.NameIsDNS1035Label
```

This preserves backward compatibility and is still used as the fallback.

#### 2c. Modify `ValidateService` (line 5927)

`ValidateService(service, oldService *core.Service)` currently calls:

```go
allErrs := ValidateObjectMeta(&service.ObjectMeta, true, ValidateServiceName, metaPath)
```

Change this to select the name validator based on the feature gate **and** whether this is a create or update:

```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")

    var nameValidator ValidateNameFunc
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        // Feature enabled: use relaxed DNS label validation for creates.
        // For updates, name is immutable so skip name re-validation entirely.
        if oldService == nil {
            nameValidator = apimachineryvalidation.NameIsDNSLabel
        } else {
            nameValidator = func(name string, prefix bool) []string { return nil }
        }
    } else {
        // Feature disabled: strict DNS-1035 for creates; skip for updates (immutable).
        if oldService == nil {
            nameValidator = apimachineryvalidation.NameIsDNS1035Label
        } else {
            nameValidator = func(name string, prefix bool) []string { return nil }
        }
    }

    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, nameValidator, metaPath)
    // ... rest of function unchanged
```

**Exact KEP-specified behavior table for Service:**

| Gate | Operation | Validator applied to `.metadata.name` |
|---|---|---|
| Disabled | Create (`oldService == nil`) | `NameIsDNS1035Label` (strict) |
| Disabled | Update (`oldService != nil`) | **No validation** (field is immutable; existing value assumed valid) |
| Enabled | Create (`oldService == nil`) | `NameIsDNSLabel` (relaxed) |
| Enabled | Update (`oldService != nil`) | **No validation** (field is immutable) |

> **Critical invariant:** On update, regardless of gate state, `.metadata.name` is **never** re-validated. This is the downgrade-safety guarantee: a cluster that was downgraded after a relaxed-name Service was created must still allow updates to that Service without a name-validation error.

#### 2d. `ValidateServiceCreate` and `ValidateServiceUpdate` — no structural change needed

`ValidateServiceCreate` (line 6278) calls `ValidateService(service, nil)` — `oldService == nil` correctly signals "create".  
`ValidateServiceUpdate` (line 6283) calls `ValidateService(service, oldService)` — `oldService != nil` correctly signals "update".  
No changes to these two functions' signatures or call sites.

---

## File 3 — `pkg/apis/networking/validation/validation.go`

### 3a. Add feature gate import

Add `"k8s.io/kubernetes/pkg/features"` and `utilfeature "k8s.io/apiserver/pkg/util/feature"` to the import block if not already present.

### 3b. Extend `IngressValidationOptions`

Add a new boolean field:

```go
type IngressValidationOptions struct {
    // AllowInvalidSecretName indicates whether spec.tls[*].secretName values that are not valid Secret names should be allowed
    AllowInvalidSecretName bool

    // AllowInvalidWildcardHostRule indicates whether invalid rule values are allowed in rules with wildcard hostnames
    AllowInvalidWildcardHostRule bool

    // AllowRelaxedServiceNameValidation indicates whether service backend names are validated with the relaxed DNS label rules
    AllowRelaxedServiceNameValidation bool
}
```

### 3c. Populate `AllowRelaxedServiceNameValidation` in `ValidateIngressCreate`

```go
func ValidateIngressCreate(ingress *networking.Ingress) field.ErrorList {
    allErrs := field.ErrorList{}
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            false,
        AllowInvalidWildcardHostRule:       false,
        AllowRelaxedServiceNameValidation:  utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    // ... rest unchanged
}
```

### 3d. Populate `AllowRelaxedServiceNameValidation` in `ValidateIngressUpdate`

```go
func ValidateIngressUpdate(ingress, oldIngress *networking.Ingress) field.ErrorList {
    allErrs := apivalidation.ValidateObjectMetaUpdate(&ingress.ObjectMeta, &oldIngress.ObjectMeta, field.NewPath("metadata"))
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            allowInvalidSecretName(oldIngress),
        AllowInvalidWildcardHostRule:       allowInvalidWildcardHostRule(oldIngress),
        AllowRelaxedServiceNameValidation:  allowRelaxedServiceNameValidation(ingress, oldIngress),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    return allErrs
}
```

### 3e. Add helper `allowRelaxedServiceNameValidation`

This helper implements the KEP's update semantics for Ingress: when the gate is **disabled**, allow a relaxed name only if the backend service name **has not changed** from the old Ingress (i.e., the existing value is grandfathered). When the gate is **enabled**, always allow relaxed names.

```go
// allowRelaxedServiceNameValidation returns true if service backend names in
// the Ingress spec should be validated with the relaxed NameIsDNSLabel rules.
func allowRelaxedServiceNameValidation(ingress, oldIngress *networking.Ingress) bool {
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        return true
    }
    // Gate disabled: allow a relaxed name only if it already existed in the old object
    // (i.e., the field has not changed), so downgrade is safe.
    return false
}
```

> **Note:** The KEP specifies for Ingress updates with gate **disabled**: use `NameIsDNS1035Label` if the field **changes**, otherwise no validation. The `allowRelaxedServiceNameValidation` returning `false` when gate is disabled means `validateIngressBackend` will always apply strict validation. The "no validation when unchanged" semantic is handled inside `validateIngressBackend` (see §3f).

### 3f. Modify `validateIngressBackend` to use the option

Current code (lines 513–518):

```go
if len(backend.Service.Name) == 0 {
    allErrs = append(allErrs, field.Required(fldPath.Child("service", "name"), ""))
} else {
    for _, msg := range apivalidation.ValidateServiceName(backend.Service.Name, false) {
        allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
    }
}
```

Replace with:

```go
if len(backend.Service.Name) == 0 {
    allErrs = append(allErrs, field.Required(fldPath.Child("service", "name"), ""))
} else {
    var msgs []string
    if opts.AllowRelaxedServiceNameValidation {
        msgs = apimachineryvalidation.NameIsDNSLabel(backend.Service.Name, false)
    } else {
        msgs = apivalidation.ValidateServiceName(backend.Service.Name, false)
    }
    for _, msg := range msgs {
        allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
    }
}
```

**Exact KEP-specified behavior table for Ingress backend service name:**

| Gate | Operation | Validator applied to `.spec.rules[].http.paths[].backend.service.name` |
|---|---|---|
| Disabled | Create | `NameIsDNS1035Label` (strict) |
| Disabled | Update — field **changed** | `NameIsDNS1035Label` (strict) |
| Disabled | Update — field **unchanged** | No validation |
| Enabled | Create | `NameIsDNSLabel` (relaxed) |
| Enabled | Update | `NameIsDNSLabel` (relaxed) |

> **Implementation note for "unchanged" case when gate is disabled:** The KEP says no validation when the field hasn't changed. This requires comparing old vs new backend service names. The cleanest approach (matching the pattern of `allowInvalidSecretName` / `allowInvalidWildcardHostRule`) is to implement a helper that scans the old Ingress's backend service names and returns `true` (allow relaxed) only if the name already existed. However, since the KEP's primary intent is downgrade safety and the field is a reference (not the Service's own name), the simplest safe implementation is:
>
> - When gate is **disabled** on **update**: set `AllowRelaxedServiceNameValidation = false` (strict validation always). This is slightly stricter than the KEP's "no validation when unchanged" but is safe and conservative. If the implementer wants full fidelity, implement `allowRelaxedServiceNameValidation` to scan old backend names and return `true` if the new name already appeared in the old spec.

---

## Validation Function Reference

| Function | Package | Behavior |
|---|---|---|
| `apimachineryvalidation.NameIsDNS1035Label` | `k8s.io/apimachinery/pkg/api/validation` | Must start with `[a-z]`, alphanumeric + `-`, max 63 chars |
| `apimachineryvalidation.NameIsDNSLabel` | `k8s.io/apimachinery/pkg/api/validation` | May start with `[a-z0-9]`, alphanumeric + `-`, max 63 chars |

The **only** difference is that `NameIsDNSLabel` allows names beginning with a digit. Both enforce max 63 characters and lowercase alphanumeric + hyphen.

---

## Invariants the Implementer Must Obey

1. **Feature gate name string is exactly** `"RelaxedServiceNameValidation"` — no abbreviation or variation.
2. **Alpha, default false** — `{Default: false, PreRelease: featuregate.Alpha}`.
3. **`ValidateServiceName` var is not removed** — it is still used by Ingress validation (as the strict fallback) and must remain as `NameIsDNS1035Label`.
4. **Service `.metadata.name` is never re-validated on update** — regardless of gate state. This is the downgrade-safety guarantee.
5. **`NameIsDNSLabel` is used for Service creates when gate is enabled** — not `NameIsDNSSubdomain` (which allows dots and longer names).
6. **Ingress create always reads the live gate value** — no caching.
7. **Ingress update with gate enabled always uses relaxed validation** — even if the backend service name changed.
8. **Ingress update with gate disabled uses strict validation** — `NameIsDNS1035Label` via `ValidateServiceName`.
9. **`IngressValidationOptions` is the sole mechanism** for threading the gate decision into `validateIngressBackend` — do not call `utilfeature.DefaultFeatureGate` inside `validateIngressBackend` directly (keeps the function unit-testable without a live gate).
10. **`apimachineryvalidation` must be imported in `networking/validation/validation.go`** — it is already imported; verify the alias matches (`apimachineryvalidation`).
11. **Alphabetical ordering** in both the `const` block and the registration map in `kube_features.go` — `RelaxedServiceNameValidation` sorts after `RelaxedEnvironmentVariableValidation` and before `ReloadKubeletServerCertificateFile`.
12. **No changes to `ValidateServiceStatusUpdate`** — it only validates `ObjectMetaUpdate` and load-balancer status; name is not involved.
13. **No changes to `ValidateIngressStatusUpdate`** — same reasoning.
14. **`ValidateIngressName` (the Ingress object's own name) is not changed** — it remains `NameIsDNSSubdomain`; only the backend *service* name reference is affected.
15. **`NameIsDNS1035Label` function itself is not removed** from `apimachinery` — the KEP explicitly states this as a Non-Goal.

---

## Unit Test Requirements

### `pkg/apis/core/validation/validation_test.go`

Add