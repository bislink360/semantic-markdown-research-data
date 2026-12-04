# Handoff 2 — Implementation Summary: KEP-5311 Relaxed Service Name Validation

## Status: PARTIALLY COMPLETE

Due to session budget exhaustion, only **one of five** target files was fully edited. The remaining four files still need changes.

---

## What Was Completed

### ✅ File 1: `pkg/features/kube_features.go`

**Change made:** Added the `RelaxedServiceNameValidation` feature gate constant (alphabetically between `RelaxedDNSSearchValidation` and `RelaxedEnvironmentVariableValidation`).

```go
// owner: @thockin
// kep: https://kep.k8s.io/5311
//
// Relaxed validation for Service names, allowing names to start with a digit.
RelaxedServiceNameValidation featuregate.Feature = "RelaxedServiceNameValidation"
```

**Still missing in this file:** The feature spec entry in the map (near line 1482, after `RelaxedDNSSearchValidation` entry, before `RelaxedEnvironmentVariableValidation` entry):

```go
RelaxedServiceNameValidation: {
    {Version: version.MustParse("1.34"), Default: false, PreRelease: featuregate.Alpha},
},
```

---

## What Still Needs to Be Done

### ❌ File 1 (partial): `pkg/features/kube_features.go`

Insert after line ~1482 (after the `RelaxedDNSSearchValidation` map entry):

```go
RelaxedServiceNameValidation: {
    {Version: version.MustParse("1.34"), Default: false, PreRelease: featuregate.Alpha},
},
```

### ❌ File 2: `pkg/apis/core/validation/validation.go`

Modify `ValidateService` (line 5927) to select name-validation function based on gate state and create-vs-update:

```go
func ValidateService(service, oldService *core.Service) field.ErrorList {
    metaPath := field.NewPath("metadata")

    var nameValidationFunc apimachineryvalidation.ValidateNameFunc
    if oldService != nil {
        // UPDATE: metadata.name is immutable; skip name re-validation
        nameValidationFunc = func(name string, prefix bool) []string { return nil }
    } else if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        // CREATE with gate enabled: relaxed DNS label (allows leading digit)
        nameValidationFunc = apimachineryvalidation.NameIsDNSLabel
    } else {
        // CREATE with gate disabled: strict DNS 1035 label (original behavior)
        nameValidationFunc = apimachineryvalidation.NameIsDNS1035Label
    }

    allErrs := ValidateObjectMeta(&service.ObjectMeta, true, nameValidationFunc, metaPath)
    // ... rest of function unchanged ...
}
```

The `ValidateServiceName` package-level var at line 268 must remain unchanged (`= apimachineryvalidation.NameIsDNS1035Label`).

No new imports needed — `utilfeature` and `features` are already imported.

### ❌ File 3: `pkg/apis/networking/validation/validation.go`

**Step 1:** Add field to `IngressValidationOptions` struct (line 280):

```go
type IngressValidationOptions struct {
    AllowInvalidSecretName            bool
    AllowInvalidWildcardHostRule      bool
    // AllowRelaxedServiceNameValidation indicates whether Ingress backend service names
    // are validated with NameIsDNSLabel (relaxed) instead of NameIsDNS1035Label (strict).
    AllowRelaxedServiceNameValidation bool
}
```

**Step 2:** Add imports (not currently present):

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

**Step 3:** Wire gate into `ValidateIngressCreate` (line 296):

```go
func ValidateIngressCreate(ingress *networking.Ingress) field.ErrorList {
    allErrs := field.ErrorList{}
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            false,
        AllowInvalidWildcardHostRule:      false,
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    // annotation check unchanged
    annotationVal, annotationIsSet := ingress.Annotations[annotationIngressClass]
    if annotationIsSet && ingress.Spec.IngressClassName != nil && annotationVal != *ingress.Spec.IngressClassName {
        annotationPath := field.NewPath("annotations").Child(annotationIngressClass)
        allErrs = append(allErrs, field.Invalid(annotationPath, annotationVal, "must match `ingressClassName` when both are specified"))
    }
    return allErrs
}
```

**Step 4:** Wire gate into `ValidateIngressUpdate` (line 312):

```go
func ValidateIngressUpdate(ingress, oldIngress *networking.Ingress) field.ErrorList {
    allErrs := apivalidation.ValidateObjectMetaUpdate(&ingress.ObjectMeta, &oldIngress.ObjectMeta, field.NewPath("metadata"))
    opts := IngressValidationOptions{
        AllowInvalidSecretName:            allowInvalidSecretName(oldIngress),
        AllowInvalidWildcardHostRule:      allowInvalidWildcardHostRule(oldIngress),
        AllowRelaxedServiceNameValidation: utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) || allowRelaxedServiceNameInBackend(oldIngress),
    }
    allErrs = append(allErrs, validateIngress(ingress, opts)...)
    return allErrs
}
```

**Step 5:** Add helper function (after `allowInvalidWildcardHostRule`):

```go
// allowRelaxedServiceNameInBackend returns true if the old Ingress already
// contained a backend service name that would be invalid under NameIsDNS1035Label,
// meaning we should not re-validate it strictly on update.
func allowRelaxedServiceNameInBackend(oldIngress *networking.Ingress) bool {
    if oldIngress == nil {
        return false
    }
    checkName := func(name string) bool {
        return len(name) > 0 && len(apivalidation.ValidateServiceName(name, false)) > 0
    }
    if oldIngress.Spec.DefaultBackend != nil && oldIngress.Spec.DefaultBackend.Service != nil {
        if checkName(oldIngress.Spec.DefaultBackend.Service.Name) {
            return true
        }
    }
    for _, rule := range oldIngress.Spec.Rules {
        if rule.HTTP == nil {
            continue
        }
        for _, path := range rule.HTTP.Paths {
            if path.Backend.Service != nil && checkName(path.Backend.Service.Name) {
                return true
            }
        }
    }
    return false
}
```

**Step 6:** Update `validateIngressBackend` (line 511-518) to use the option:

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

### ❌ File 4: `pkg/apis/core/validation/validation_test.go`

Add a new test function after `TestValidateServiceCreate` (after line 16782) or add sub-tests within it. Recommended: add a new standalone test function:

```go
func TestValidateServiceCreateRelaxedNameValidation(t *testing.T) {
    testCases := []struct {
        name        string
        svcName     string
        gateEnabled bool
        wantErrs    int
    }{
        {"gate off, valid 1035 name", "my-service", false, 0},
        {"gate off, digit-leading name", "1my-service", false, 1},
        {"gate on, valid 1035 name", "my-service", true, 0},
        {"gate on, digit-leading name", "1my-service", true, 0},
    }
    for _, tc := range testCases {
        t.Run(tc.name, func(t *testing.T) {
            featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.RelaxedServiceNameValidation, tc.gateEnabled)
            svc := makeValidService()
            svc.Name = tc.svcName
            errs := ValidateServiceCreate(&svc)
            if len(errs) != tc.wantErrs {
                t.Errorf("expected %d errors, got %d: %v", tc.wantErrs, len(errs), errs)
            }
        })
    }
}

func TestValidateServiceUpdateRelaxedNameValidation(t *testing.T) {
    testCases := []struct {
        name        string
        svcName     string
        gateEnabled bool
        wantErrs    int
    }{
        {"gate off, digit-leading existing name", "1my-service", false, 0},
        {"gate on, digit-leading existing name", "1my-service", true, 0},
    }
    for _, tc := range testCases {
        t.Run(tc.name, func(t *testing.T) {
            featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.RelaxedServiceNameValidation, tc.gateEnabled)
            oldSvc := makeValidService()
            oldSvc.Name = tc.svcName
            newSvc := makeValidService()
            newSvc.Name = tc.svcName
            errs := ValidateServiceUpdate(newSvc, oldSvc)
            if len(errs) != tc.wantErrs {
                t.Errorf("expected %d errors, got %d: %v", tc.wantErrs, len(errs), errs)
            }
        })
    }
}
```

### ❌ File 5: `pkg/apis/networking/validation/validation_test.go`

Add new test functions after `TestValidateIngressCreate` and `TestValidateIngressUpdate`:

```go
func TestValidateIngressCreateRelaxedServiceNameValidation(t *testing.T) {
    exactPathType := networking.PathTypeExact
    testCases := []struct {
        name        string
        svcName     string
        gateEnabled bool
        wantErrs    int
    }{
        {"gate off, valid name", "my-svc", false, 0},
        {"gate off, digit-leading name", "1my-svc", false, 1},
        {"gate on, valid name", "my-svc", true, 0},
        {"gate on, digit-leading name", "1my-svc", true, 0},
    }
    for _, tc := range testCases {
        t.Run(tc.name, func(t *testing.T) {
            featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.RelaxedServiceNameValidation, tc.gateEnabled)
            ingress := networking.Ingress{
                ObjectMeta: metav1.ObjectMeta{Name: "test", Namespace: "test", ResourceVersion: "1"},
                Spec: networking.IngressSpec{
                    DefaultBackend: &networking.IngressBackend{
                        Service: &networking.IngressServiceBackend{
                            Name: tc.svcName,
                            Port: networking.ServiceBackendPort{Number: 80},
                        },
                    },
                    Rules: []networking.IngressRule{{
                        Host: "foo.bar.com",
                        IngressRuleValue: networking.IngressRuleValue{
                            HTTP: &networking.HTTPIngressRuleValue{
                                Paths: []networking.HTTPIngressPath{{
                                    Path:     "/foo",
                                    PathType: &exactPathType,
                                    Backend: networking.IngressBackend{
                                        Service: &networking.IngressServiceBackend{
                                            Name: tc.svcName,
                                            Port: networking.ServiceBackendPort{Number: 80},
                                        },
                                    },
                                }},
                            },
                        },
                    }},
                },
            }
            errs := ValidateIngressCreate(&ingress)
            if len(errs) != tc.wantErrs {
                t.Errorf("expected %d errors, got %d: %v", tc.wantErrs, len(errs), errs)
            }
        })
    }
}

func TestValidateIngressUpdateRelaxedServiceNameValidation(t *testing.T) {
    testCases := []struct {
        name        string
        newSvcName  string
        oldSvcName  string
        gateEnabled bool
        wantErrs    int
    }{
        {"gate off, unchanged digit-leading name", "1my-svc", "1my-svc", false, 0},
        {"gate off, changed to digit-leading name", "1my-svc", "my-svc", false, 1},
        {"gate on, changed to digit-leading name", "1my-svc", "my-svc", true, 0},
        {"gate on, unchanged digit-leading name", "1my-svc", "1my-svc", true, 0},
    }
    for _, tc := range testCases {
        t.Run(tc.name, func(t *testing.T) {
            featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.RelaxedServiceNameValidation, tc.gateEnabled)
            makeSvcIngress := func(svcName string) *networking.Ingress {
                return &networking.Ingress{
                    ObjectMeta: metav1.ObjectMeta{Name: "test", Namespace: "test", ResourceVersion: "1"},
                    Spec: networking.IngressSpec{
                        DefaultBackend: &networking.IngressBackend{
                            Service: &networking.IngressServiceBackend{
                                Name: svcName,
                                Port: networking.ServiceBackendPort{Number: 80},
                            },
                        },
                    },
                }
            }
            errs := ValidateIngressUpdate(makeSvcIngress(tc.newSvcName), makeSvcIngress(tc.oldSvcName))
            if len(errs) != tc.wantErrs {
                t.Errorf("expected %d errors, got %d: %v", tc.wantErrs, len(errs), errs)
            }
        })
    }
}
```

---

## Specification Invariants Status

| ID | Invariant | Status |
|----|-----------|--------|
| C-feature-gate-default | Gate `RelaxedServiceNameValidation`, Alpha, `Default: false`, version `1.34` | ⚠️ Constant added; **map entry still missing** |
| C-service-name-dns-label | CREATE with gate enabled uses `NameIsDNSLabel` | ❌ Not yet implemented |
| C-validation-gate-disabled/create | CREATE with gate disabled uses `NameIsDNS1035Label` | ❌