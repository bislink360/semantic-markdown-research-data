# Handoff 1 — Implementation Plan for KEP-5311: Relaxed Service Name Validation

## Overview

KEP-5311 relaxes the name validation for Kubernetes **Services** (and, by extension, Ingress backend service-name references) from the strict **DNS-1035** label format (`[a-z]([-a-z0-9]*[a-z0-9])?`) to the more permissive **DNS-1123** label format (`[a-z0-9]([-a-z0-9]*[a-z0-9])?`). The key difference: DNS-1123 allows names that **start with a digit** (e.g., `123-svc`), whereas DNS-1035 does not.

The feature is gated behind a new `RelaxedServiceNameValidation` feature gate, introduced as **Alpha (default: false)** for Kubernetes **1.34**, following the exact same pattern as `RelaxedDNSSearchValidation`.

---

## Target Files (all edits confined to these)

| # | File | What changes |
|---|------|-------------|
| 1 | `pkg/features/kube_features.go` | Add `RelaxedServiceNameValidation` constant + spec entry |
| 2 | `pkg/apis/core/validation/validation.go` | Change `ValidateService` to accept opts; add `ServiceValidationOptions`; gate name validation; update `ValidateServiceCreate` / `ValidateServiceUpdate` |
| 3 | `pkg/apis/networking/validation/validation.go` | Add `AllowRelaxedServiceNameValidation` to `IngressValidationOptions`; gate backend service-name validation; update `ValidateIngressCreate` / `ValidateIngressUpdate` |
| 4 | `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` | Add `RelaxedServiceNameValidation` entry (Alpha, 1.34, default false) |

> **No changes** are needed in `pkg/registry/core/service/strategy.go` or `pkg/registry/networking/ingress/strategy.go` because those files simply call `ValidateServiceCreate` / `ValidateServiceUpdate` / `ValidateIngressCreate` / `ValidateIngressUpdate` — the feature-gate logic lives entirely inside the validation layer.

---

## File-by-File Specification

---

### File 1 — `pkg/features/kube_features.go`

#### 1a. Add the constant (alphabetical order, between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile`)

```go
// owner: @<tbd>
// kep: https://kep.k8s.io/5311
//
// Relaxed Service name validation, allowing names that start with a digit.
RelaxedServiceNameValidation featuregate.Feature = "RelaxedServiceNameValidation"
```

Exact insertion point: **after** `RelaxedEnvironmentVariableValidation` (line ~707) and **before** `ReloadKubeletServerCertificateFile` (line ~714). The constant block is alphabetically ordered; `RelaxedS…` sorts after `RelaxedE…`.

#### 1b. Add the versioned spec entry (same alphabetical position in the map, after `RelaxedEnvironmentVariableValidation` entry ~line 1487)

```go
RelaxedServiceNameValidation: {
    {Version: version.MustParse("1.34"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Invariants:**
- `Default: false` — Alpha gates must default to false.
- `PreRelease: featuregate.Alpha` — no Beta or GA entries yet.
- No `LockToDefault`.
- Version string must be `"1.34"` exactly.

---

### File 2 — `pkg/apis/core/validation/validation.go`

#### 2a. Introduce `ServiceValidationOptions`

Add a new struct near the existing `ValidateServiceName` declaration (around line 265):

```go
// ServiceValidationOptions cover feature-gate-driven validation changes for Services.
type ServiceValidationOptions struct {
    // AllowRelaxedServiceNameValidation allows Service names that start with a digit
    // (DNS-1123 label) rather than requiring a letter (DNS-1035 label).
    AllowRelaxedServiceNameValidation bool
}
```

#### 2b. Change `ValidateService` signature

Current:
```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")
    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, ValidateServiceName, metaPath)
    ...
}
```

New:
```go
func ValidateService(service, oldService *core.Service, opts ServiceValidationOptions) field.ErrorList {
    metaPath := field.NewPath("metadata")
    nameValidationFunc := ValidateServiceName  // default: DNS-1035
    if opts.AllowRelaxedServiceNameValidation {
        nameValidationFunc = apimachineryvalidation.NameIsDNSLabel  // DNS-1123
    }
    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, nameValidationFunc, metaPath)
    ...
    // rest of function body unchanged
}
```

`apimachineryvalidation` is already imported as `apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"`.

#### 2c. Update `ValidateServiceCreate`

```go
func ValidateServiceCreate(service *core.Service) field.ErrorList {
    opts := ServiceValidationOptions{
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    return ValidateService(service, nil, opts)
}
```

Add import of `utilfeature "k8s.io/apiserver/pkg/util/feature"` and `"k8s.io/kubernetes/pkg/features"` if not already present. *(Check: `validation.go` does not currently import these; they are used in `pkg/api/pod/util.go`. Confirm by checking existing imports in `validation.go`.)*

> **Important:** Check the existing imports in `pkg/apis/core/validation/validation.go`. If `utilfeature` and `features` are not already imported there, they must be added. The pattern used in `pkg/api/pod/util.go` imports them; the core validation file may not. If they are absent, add:
> ```go
> utilfeature "k8s.io/apiserver/pkg/util/feature"
> "k8s.io/kubernetes/pkg/features"
> ```

#### 2d. Update `ValidateServiceUpdate`

```go
func ValidateServiceUpdate(service, oldService *core.Service) field.ErrorList {
    allErrs := ValidateObjectMetaUpdate(&service.ObjectMeta, &oldService.ObjectMeta, field.NewPath("metadata"))

    // ... existing upgradeDowngrade* calls unchanged ...

    opts := ServiceValidationOptions{
        AllowRelaxedServiceNameValidation: allowRelaxedServiceNameValidation(oldService),
    }
    return append(allErrs, ValidateService(service, oldService, opts)...)
}
```

Add the backward-compatibility helper (same pattern as `allowInvalidSecretName` in networking):

```go
// allowRelaxedServiceNameValidation returns true if the feature gate is enabled
// OR if the existing Service already has a name that is only valid under DNS-1123
// (i.e., starts with a digit), so updates are not broken.
func allowRelaxedServiceNameValidation(oldService *core.Service) bool {
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        return true
    }
    if oldService == nil {
        return false
    }
    // If the existing name passes DNS-1123 but not DNS-1035, it must have been
    // created with the gate enabled; allow updates to continue.
    if len(apimachineryvalidation.NameIsDNS1035Label(oldService.Name, false)) > 0 &&
        len(apimachineryvalidation.NameIsDNSLabel(oldService.Name, false)) == 0 {
        return true
    }
    return false
}
```

**Invariants for Service validation:**
- On **create**: gate is checked live via `utilfeature.DefaultFeatureGate.Enabled(...)`.
- On **update**: gate OR existing-name-is-relaxed triggers permissive validation (backward compat).
- When gate is **off** and name is a normal DNS-1035 label: behavior is **identical** to today.
- When gate is **on**: `NameIsDNSLabel` (DNS-1123) is used — allows digit-leading names, still enforces max 63 chars, lowercase alphanumeric + hyphens, must start and end with alphanumeric.
- `ValidateServiceName` package-level var is **not changed** (it remains `NameIsDNS1035Label`) — it is used by other callers (e.g., `pkg/apis/networking/validation/validation.go` line 516 calls `apivalidation.ValidateServiceName`). The networking side is handled separately (see File 3).

---

### File 3 — `pkg/apis/networking/validation/validation.go`

#### 3a. Add field to `IngressValidationOptions`

```go
type IngressValidationOptions struct {
    // AllowInvalidSecretName indicates whether spec.tls[*].secretName values that are not valid Secret names should be allowed
    AllowInvalidSecretName bool

    // AllowInvalidWildcardHostRule indicates whether invalid rule values are allowed in rules with wildcard hostnames
    AllowInvalidWildcardHostRule bool

    // AllowRelaxedServiceNameValidation indicates whether backend service names are validated
    // with DNS-1123 (allows digit-leading names) instead of DNS-1035.
    AllowRelaxedServiceNameValidation bool
}
```

#### 3b. Update `validateIngressBackend` to use the option

Current (lines 513–518):
```go
if len(backend.Service.Name) == 0 {
    allErrs = append(allErrs, field.Required(fldPath.Child("service", "name"), ""))
} else {
    for _, msg := range apivalidation.ValidateServiceName(backend.Service.Name, false) {
        allErrs = append(allErrs, field.Invalid(fldPath.Child("service", "name"), backend.Service.Name, msg))
    }
}
```

New:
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

`apimachineryvalidation` is already imported as `apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"` (line 23).

#### 3c. Update `ValidateIngressCreate`

```go
func ValidateIngressCreate(ingress *networking.Ingress) field.ErrorList {
    allErrs := field.ErrorList{}
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            false,
        AllowInvalidWildcardHostRule:      false,
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    annotationVal, annotationIsSet := ingress.Annotations[annotationIngressClass]
    if annotationIsSet && ingress.Spec.IngressClassName != nil && annotationVal != *ingress.Spec.IngressClassName {
        annotationPath := field.NewPath("annotations").Child(annotationIngressClass)
        allErrs = append(allErrs, field.Invalid(annotationPath, annotationVal, "must match `ingressClassName` when both are specified"))
    }
    return allErrs
}
```

Add imports of `utilfeature` and `features` to `pkg/apis/networking/validation/validation.go`:
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

#### 3d. Update `ValidateIngressUpdate`

```go
func ValidateIngressUpdate(ingress, oldIngress *networking.Ingress) field.ErrorList {
    allErrs := apivalidation.ValidateObjectMetaUpdate(&ingress.ObjectMeta, &oldIngress.ObjectMeta, field.NewPath("metadata"))
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            allowInvalidSecretName(oldIngress),
        AllowInvalidWildcardHostRule:      allowInvalidWildcardHostRule(oldIngress),
        AllowRelaxedServiceNameValidation: allowRelaxedServiceNameInIngress(oldIngress),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    return allErrs
}
```

Add backward-compatibility helper:

```go
// allowRelaxedServiceNameInIngress returns true if the feature gate is enabled
// OR if any existing backend service name in the Ingress is only valid under DNS-1123.
func allowRelaxedServiceNameInIngress(oldIngress *networking.Ingress) bool {
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        return true
    }
    if oldIngress == nil {
        return false
    }
    return ingressHasRelaxedServiceName(oldIngress)
}

func ingressHasRelaxedServiceName(ingress *networking.Ingress) bool {
    check := func(name string) bool {
        return len(name) > 0 &&
            len(apivalidation.ValidateServiceName(name, false)) > 0 &&
            len(apimachineryvalidation.NameIsDNSLabel(name, false)) == 0
    }
    if ingress.Spec.DefaultBackend != nil && ingress.Spec.DefaultBackend.Service != nil {
        if check(ingress.Spec.DefaultBackend.Service.Name) {
            return true
        }
    }
    for _, rule := range ingress.Spec.Rules {
        if rule.HTTP == nil {
            continue
        }
        for _, path := range rule.HTTP.Paths {
            if path.Backend.Service != nil && check(path.Backend.Service.Name) {
                return true
            }
        }
    }
    return false
}
```

---

### File 4 — `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Add an entry in alphabetical order (between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile`):

```yaml
- name: RelaxedServiceNameValidation
  versionedSpecs:
  - default: false
    lockToDefault: false
    preRelease: Alpha
    version: "1.34"
```

---

## Invariants and Edge Cases the Implementer Must Obey

### Semantic invariants

1. **DNS-1035 → DNS-1123 relaxation only**: The only change in allowed names is permitting names that start with a digit (`0-9`). All other DNS-1035 constraints (lowercase, alphanumeric + hyphens, max 63 chars, must end with alphanumeric) are preserved by DNS-1123.

2. **Gate off = no behavior change**: When `RelaxedServiceNameValidation` is `false` (the default for Alpha), every validation path must produce exactly the same errors as today. No existing valid or invalid name changes status.

3. **Backward compatibility on update**: If a Service or Ingress