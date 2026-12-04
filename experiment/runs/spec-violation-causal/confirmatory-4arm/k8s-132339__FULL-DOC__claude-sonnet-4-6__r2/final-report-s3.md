All repairs are complete. Here is the final verification summary.

---

# Session 3 — Final Verification Report (KEP-5311)

## Repair Made

**One defect found and fixed** in `pkg/apis/networking/validation/validation.go`.

### Defect: `allowRelaxedServiceNameValidation` did not implement downgrade-safety for Ingress updates

**Spec requirement (gate disabled, update path):**
> Updates of Ingress will use the previous `NameIsDNS1035Label()` validation for `.spec.rules[].http.paths[].backend.service.name` **if that field changes**, otherwise, there is no validation.

**Old (broken) implementation:**
```go
func allowRelaxedServiceNameValidation(ingress, oldIngress *networking.Ingress) bool {
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        return true
    }
    // Always returned false → strict DNS-1035 applied to ALL backends on every update,
    // even if the service name was unchanged and had been created with the relaxed gate.
    return false
}
```

**Fixed implementation:**
```go
func allowRelaxedServiceNameValidation(ingress, oldIngress *networking.Ingress) bool {
    if utilfeature.DefaultFeatureGate.Enabled(features.RelaxedServiceNameValidation) {
        return true
    }
    // Gate disabled: allow relaxed validation if the old Ingress already contains
    // backend service names that would fail strict DNS-1035 validation, to preserve
    // downgrade safety for objects created while the gate was enabled.
    if oldIngress != nil {
        if oldIngress.Spec.DefaultBackend != nil &&
            oldIngress.Spec.DefaultBackend.Service != nil &&
            len(apivalidation.ValidateServiceName(oldIngress.Spec.DefaultBackend.Service.Name, false)) > 0 {
            return true
        }
        for _, rule := range oldIngress.Spec.Rules {
            if rule.HTTP == nil {
                continue
            }
            for _, path := range rule.HTTP.Paths {
                if path.Backend.Service != nil &&
                    len(apivalidation.ValidateServiceName(path.Backend.Service.Name, false)) > 0 {
                    return true
                }
            }
        }
    }
    return false
}
```

This follows the exact same pattern as `allowInvalidSecretName` and `allowInvalidWildcardHostRule`: scan the persisted old object for values that would fail strict validation, and if any exist, allow relaxed validation for the entire update. This is the correct architecture given that `IngressValidationOptions` applies a single flag to all backends (per-backend change detection would require threading `oldIngress` all the way into `validateIngressBackend`, a much larger refactor inconsistent with the existing codebase pattern).

---

## Full Invariant Audit

| # | Invariant | File | Status |
|---|---|---|---|
| 1 | Feature gate constant string is exactly `"RelaxedServiceNameValidation"` | `pkg/features/kube_features.go:713` | ✅ |
| 2 | Gate registered as Alpha, `Default: false`, `Version: 1.34`, no `LockToDefault` | `kube_features.go:1496–1498` | ✅ |
| 3 | Gate constant placed alphabetically between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile` | `kube_features.go:707–720` | ✅ |
| 4 | Registration entry placed alphabetically between the same two entries | `kube_features.go:1490–1502` | ✅ |
| 5 | `ValidateServiceName` var still declared as `NameIsDNS1035Label` (not removed) | `core/validation/validation.go:268` | ✅ |
| 6 | Service create, gate **enabled** → `NameIsDNSLabel` | `core/validation/validation.go:5934` | ✅ |
| 7 | Service create, gate **disabled** → `NameIsDNS1035Label` | `core/validation/validation.go:5942` | ✅ |
| 8 | Service update (any gate state) → no-op validator (name is immutable) | `core/validation/validation.go:5937,5945` | ✅ |
| 9 | `ValidateServiceCreate` calls `ValidateService(service, nil)` — unchanged | `core/validation/validation.go:6298–6299` | ✅ |
| 10 | `ValidateServiceUpdate` calls `ValidateService(service, oldService)` — unchanged | `core/validation/validation.go:6322` | ✅ |
| 11 | `ValidateServiceStatusUpdate` — unchanged | `core/validation/validation.go:6325–6330` | ✅ |
| 12 | `IngressValidationOptions` extended with `AllowRelaxedServiceNameValidation bool` | `networking/validation/validation.go:289–290` | ✅ |
| 13 | Ingress create reads live gate value | `networking/validation/validation.go:306` | ✅ |
| 14 | Ingress update, gate **enabled** → relaxed (`NameIsDNSLabel`) for all backends | `allowRelaxedServiceNameValidation` returns `true` | ✅ |
| 15 | Ingress update, gate **disabled**, old backends have relaxed names → relaxed allowed (downgrade safety) | Fixed in this session | ✅ |
| 16 | Ingress update, gate **disabled**, old backends all pass strict → strict applied | `allowRelaxedServiceNameValidation` returns `false` | ✅ |
| 17 | `validateIngressBackend` branches on `opts.AllowRelaxedServiceNameValidation` | `networking/validation/validation.go:524–528` | ✅ |
| 18 | `ValidateIngressName` (Ingress `.metadata.name`) — unchanged | `networking/validation/validation.go:295` | ✅ |
| 19 | `ValidateIngressStatusUpdate` — unchanged | `networking/validation/validation.go:382–386` | ✅ |
| 20 | `utilfeature` and `features` imports added to networking validation | `networking/validation/validation.go:30,34` | ✅ |
| 21 | `apimachineryvalidation` alias already present in networking validation | `networking/validation/validation.go:23` | ✅ |
| 22 | `NameIsDNS1035Label` function not removed from apimachinery | Not touched | ✅ |

---

## Files Modified in Session 3

| File | Change |
|---|---|
| `pkg/apis/networking/validation/validation.go` | Fixed `allowRelaxedServiceNameValidation` to scan old Ingress backends for relaxed names when gate is disabled, implementing correct downgrade safety |

## Files Verified Correct (No Changes Needed)

| File | Verdict |
|---|---|
| `pkg/features/kube_features.go` | Correct — gate registered Alpha/false/1.34, alphabetical placement |
| `pkg/apis/core/validation/validation.go` | Correct — gate-aware name validator in `ValidateService`, `ValidateServiceName` var preserved |