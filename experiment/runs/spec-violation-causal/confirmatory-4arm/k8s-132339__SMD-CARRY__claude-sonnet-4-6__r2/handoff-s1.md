# Handoff 1 — Implementation Plan: KEP-5311 Relaxed Service Name Validation

## Overview

Implement the `RelaxedServiceNameValidation` feature gate (Alpha, default `false`, Kubernetes 1.34) and wire it into core Service and networking Ingress validation so that Service names (and Ingress backend service name references) may start with a digit when the gate is enabled.

---

## 1. Target Files

| # | File | Change type |
|---|------|-------------|
| 1 | `pkg/features/kube_features.go` | Add feature gate constant + spec entry |
| 2 | `pkg/apis/core/validation/validation.go` | Gate-aware Service name validation on create/update |
| 3 | `pkg/apis/networking/validation/validation.go` | Gate-aware Ingress backend service name validation on create/update |
| 4 | `pkg/apis/core/validation/validation_test.go` | Unit tests for Service create/update under both gate states |
| 5 | `pkg/apis/networking/validation/validation_test.go` | Unit tests for Ingress create/update under both gate states |

---

## 2. Feature Gate Registration (`pkg/features/kube_features.go`)

### 2a. Constant declaration (alphabetical order, near `RelaxedDNSSearchValidation` ~line 701)

Insert **after** `RelaxedDNSSearchValidation` and **before** `RelaxedEnvironmentVariableValidation`:

```go
// owner: @<sig-network maintainer>
// kep: https://kep.k8s.io/5311
//
// Relaxed validation for Service names, allowing names to start with a digit.
RelaxedServiceNameValidation featuregate.Feature = "RelaxedServiceNameValidation"
```

### 2b. Feature spec entry (alphabetical order in the map, near `RelaxedDNSSearchValidation` ~line 1478)

Insert **after** the `RelaxedDNSSearchValidation` entry and **before** `RelaxedEnvironmentVariableValidation`:

```go
RelaxedServiceNameValidation: {
    {Version: version.MustParse("1.34"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Invariants:**
- Gate name must be exactly `"RelaxedServiceNameValidation"` (spec constraint C-prr-feature-gate-component).
- `Default: false` in Alpha (spec constraint C-feature-gate-default).
- `PreRelease: featuregate.Alpha` for 1.34.
- Only one version entry for Alpha; no Beta/GA entries yet.
- Do **not** set `LockToDefault`.

---

## 3. Core Service Validation (`pkg/apis/core/validation/validation.go`)

### 3a. Current state (line 268)

```go
var ValidateServiceName = apimachineryvalidation.NameIsDNS1035Label
```

This package-level `var` is used directly in `ValidateService` at line 5929:

```go
allErrs := ValidateObjectMeta(&service.ObjectMeta, true, ValidateServiceName, metaPath)
```

### 3b. Required change

**Do NOT change the `ValidateServiceName` package-level var** — it must remain `NameIsDNS1035Label` (it is used by other callers and the spec explicitly forbids removing `NameIsDNS1035Label`).

Instead, modify `ValidateService` (line 5927) to select the name-validation function based on the feature gate and whether this is a create or update:

```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")

    var nameValidationFunc apimachineryvalidation.ValidateNameFunc
    if oldService != nil {
        // UPDATE: metadata.name is immutable; skip name re-validation entirely
        // (the existing stored name is assumed valid regardless of gate state).
        nameValidationFunc = func(name string, prefix bool) []string { return nil }
    } else if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        // CREATE with gate enabled: use relaxed DNS label (allows leading digit)
        nameValidationFunc = apimachineryvalidation.NameIsDNSLabel
    } else {
        // CREATE with gate disabled: use strict DNS 1035 label (original behavior)
        nameValidationFunc = apimachineryvalidation.NameIsDNS1035Label
    }

    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, nameValidationFunc, metaPath)
    // ... rest of function unchanged ...
}
```

**Invariants from spec (C-validation-gate-disabled / C-validation-gate-enabled):**

| Scenario | Gate state | `oldService` | Name validator used |
|----------|-----------|--------------|---------------------|
| Create | disabled | `nil` | `NameIsDNS1035Label` |
| Create | enabled | `nil` | `NameIsDNSLabel` |
| Update | disabled | non-nil | **no validation** (field is immutable; existing value assumed valid) |
| Update | enabled | non-nil | **no validation** (field is immutable; existing value assumed valid) |

- `ValidateServiceCreate` passes `nil` as `oldService` → triggers create path.
- `ValidateServiceUpdate` passes non-nil `oldService` → triggers update path (no name re-validation).
- The `ValidateServiceName` package-level var stays as `NameIsDNS1035Label` (used by other callers; must not be removed per C-non-goals).
- Maximum name length is unchanged (C-prr-max-length-unchanged); `NameIsDNSLabel` and `NameIsDNS1035Label` both enforce 63-char max.
- Do **not** touch any other resource type's validation (C-non-goals).

---

## 4. Networking Ingress Validation (`pkg/apis/networking/validation/validation.go`)

### 4a. Current state

`IngressValidationOptions` struct (line 280) currently has two boolean fields. The `validateIngressBackend` function (line 500) calls `apivalidation.ValidateServiceName(backend.Service.Name, false)` unconditionally.

### 4b. Required changes

**Step 1 — Add a field to `IngressValidationOptions`:**

```go
type IngressValidationOptions struct {
    // AllowInvalidSecretName indicates whether spec.tls[*].secretName values that are not valid Secret names should be allowed
    AllowInvalidSecretName bool

    // AllowInvalidWildcardHostRule indicates whether invalid rule values are allowed in rules with wildcard hostnames
    AllowInvalidWildcardHostRule bool

    // AllowRelaxedServiceNameValidation indicates whether Ingress backend service names
    // are validated with NameIsDNSLabel (relaxed) instead of NameIsDNS1035Label (strict).
    AllowRelaxedServiceNameValidation bool
}
```

**Step 2 — Wire the feature gate into `ValidateIngressCreate` and `ValidateIngressUpdate`:**

```go
// ValidateIngressCreate validates Ingresses on create.
func ValidateIngressCreate(ingress *networking.Ingress) field.ErrorList {
    allErrs := field.ErrorList{}
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            false,
        AllowInvalidWildcardHostRule:      false,
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    // ... annotation check unchanged ...
    return allErrs
}

// ValidateIngressUpdate validates ingresses on update.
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

**Step 3 — Update `validateIngressBackend` to use the option:**

```go
case hasServiceBackend:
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

Note: `validateIngressBackend` already receives `opts IngressValidationOptions`, so no signature change is needed.

**Step 4 — Add import for `utilfeature` and `features` in `validation.go`** (if not already present):

```go
import (
    // existing imports ...
    utilfeature "k8s.io/apiserver/pkg/util/feature"
    "k8s.io/kubernetes/pkg/features"
)
```

**Invariants from spec (C-validation-gate-disabled / C-validation-gate-enabled):**

| Scenario | Gate state | Service name in backend | Validator used |
|----------|-----------|------------------------|----------------|
| Ingress Create | disabled | any | `NameIsDNS1035Label` (via `ValidateServiceName`) |
| Ingress Create | enabled | any | `NameIsDNSLabel` |
| Ingress Update | disabled | **unchanged** from old | no validation (field not changed) |
| Ingress Update | disabled | **changed** from old | `NameIsDNS1035Label` |
| Ingress Update | enabled | any | `NameIsDNSLabel` |

> **Critical note on Ingress Update + gate disabled:** The spec states: *"Updates of Ingress will use the previous `NameIsDNS1035Label()` validation for `.spec.rules[].http.paths[].backend.service.name` **if that field changes**, otherwise, there is no validation."*
>
> The existing `allowInvalidSecretName` pattern (checking old object) is the model. For the Ingress update + gate disabled case, the implementer must compare `backend.Service.Name` in the new vs old Ingress to determine if the field changed. If unchanged → skip validation. If changed → apply `NameIsDNS1035Label`.
>
> **Implementation approach:** Pass the old Ingress into `validateIngressBackend` (or thread the old backend name through opts), OR add a helper `allowRelaxedServiceName(oldIngress *networking.Ingress, newName string) bool` that checks whether the old Ingress already had a relaxed name at that path. The simplest correct approach: when gate is disabled on update, only validate if the new service name differs from the corresponding old service name. This requires threading the old Ingress spec into the validation path.
>
> **Recommended approach:** Add a second helper analogous to `allowInvalidSecretName`:
> ```go
> // allowRelaxedServiceNameInBackend returns true if the old Ingress already
> // contained a backend service name that would be invalid under NameIsDNS1035Label,
> // meaning we should not re-validate it on update.
> func allowRelaxedServiceNameInBackend(oldIngress *networking.Ingress, name string) bool { ... }
> ```
> Or more precisely: on update with gate disabled, validate the new service name with `NameIsDNS1035Label` **only if** the name differs from what was stored in the old Ingress at the same path position. This is the exact semantics from the spec.

---

## 5. Imports Required

### `pkg/apis/networking/validation/validation.go`

Add (if not already present):
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"  // already imported
```

### `pkg/apis/core/validation/validation.go`

Already imports both `utilfeature` and `features` — no new imports needed.

---

## 6. Unit Tests

### `pkg/apis/core/validation/validation_test.go`

Add test cases to `TestValidateServiceCreate` and `TestValidateServiceUpdate` covering:

| Test | Gate | Input name | Expected result |
|------|------|-----------|-----------------|
| Create, gate off | false | `"my-service"` (valid 1035) | no error |
| Create, gate off | false | `"1my-service"` (starts with digit) | error |
| Create, gate on | true | `"my-service"` | no error |
| Create, gate on | true | `"1my-service"` | no error |
| Update, gate off | false | `"1my-service"` (existing) | no error (immutable, not re-validated) |
| Update, gate on | true | `"1my-service"` (existing) | no error (immutable, not re-validated) |

Use `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.RelaxedServiceNameValidation, <bool>)`.

### `pkg/apis/networking/validation/validation_test.go`

Add test cases to `TestValidateIngressCreate` and `TestValidateIngressUpdate` covering:

| Test | Gate | Backend service name | Old name | Expected result |
|------|------|---------------------|----------|-----------------|
| Create, gate off | false | `"my-svc"` | — | no error |
| Create, gate off | false | `"1my-svc"` | — | error |
| Create, gate on | true | `"1my-svc"` | — | no error |
| Update, gate off | false | `"1my-svc"` | `"1my-svc"` (unchanged) | no error |
| Update, gate off | false | `"1my-svc"` | `"my-svc"` (changed) | error |
| Update, gate on | true | `"1my-svc"` | `"my-svc"` | no error |
| Update, gate on | true | `"1my-svc"` | `"1my-svc"` | no error |

---

## 7. Complete Specification Invariants the Implementer Must Obey

| ID | Invariant |
|----|-----------|
| **C-feature-gate-default** | Gate name is `RelaxedServiceNameValidation`, Alpha, `Default: false`, version `1.34`. |
| **C-service-name-dns-label** | When gate is enabled, Service CREATE uses `apimachineryvalidation.NameIsDNSLabel` for `.metadata.name`. |
| **C-validation-gate-disabled / create** | When gate is disabled, Service CREATE uses `apimachineryvalidation.NameIsDNS1035Label` for `.metadata.name`. |
| **C-validation-gate-disabled / update** | When gate is disabled, Service UPDATE does **not** validate `.metadata.name` (field is immutable; existing value assumed valid). |
| **C-validation-gate-enabled / update** | When gate is enabled, Service UPDATE also does **not** re-validate `.metadata.name` (same immutability reasoning). |
| **C-ingress-service-ref-validation** | Ingress `.spec.rules[].http.paths[].backend.service.name` (and `spec.defaultBackend.service.name`) must also