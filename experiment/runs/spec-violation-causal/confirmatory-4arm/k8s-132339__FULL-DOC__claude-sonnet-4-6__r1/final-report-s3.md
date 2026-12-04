## Final Verification Report — KEP-5311 Session 3

### Defect Found and Repaired

**File:** `pkg/apis/networking/validation/validation.go`  
**Function:** `allowRelaxedServiceNameValidation`

**Defect:** The original implementation always returned `false` when the feature gate was disabled, meaning strict DNS-1035 validation was applied to **all** backend service names on every Ingress update. This violated the spec requirement:

> *"Updates of Ingress will use the previous `NameIsDNS1035Label()` validation for `.spec.rules[].http.paths[].backend.service.name` **if that field changes**, otherwise, there is no validation"*

This would break the downgrade scenario: if a user created a Service named `1-my-svc` (digit-starting) while the gate was enabled, then the gate was disabled, any Ingress update referencing that service would fail validation — even if the service name reference was unchanged.

**Fix applied:** Implemented the same backward-compatibility pattern used by `allowInvalidSecretName` and `allowInvalidWildcardHostRule`. When the gate is disabled, the function now scans the **old** Ingress's backend service names (both in `spec.rules[*].http.paths[*].backend.service.name` and `spec.defaultBackend.service.name`). If any existing name would fail strict DNS-1035 validation, it returns `true` (relaxed), allowing the update to proceed without re-validating that unchanged field.

The unused `ingress` parameter was also renamed to `_` to satisfy the Go compiler.

---

### Complete Verification Matrix

| # | Requirement (from KEP-5311) | File | Status |
|---|---|---|---|
| 1 | Feature gate string exactly `"RelaxedServiceNameValidation"` | `pkg/features/kube_features.go:713` | ✅ |
| 2 | Alpha, `Default: false`, `PreRelease: featuregate.Alpha`, version `1.34`, no `LockToDefault` | `kube_features.go:1496–1498` | ✅ |
| 3 | Alphabetical ordering in const block (between `RelaxedEnvironmentVariableValidation` and `ReloadKubeletServerCertificateFile`) | `kube_features.go:707–720` | ✅ |
| 4 | Alphabetical ordering in registration map | `kube_features.go:1490–1502` | ✅ |
| 5 | `ValidateServiceName` var unchanged (`NameIsDNS1035Label`) | `core/validation/validation.go:268` | ✅ |
| 6 | Service create, gate **enabled** → `NameIsDNSLabel` | `core/validation/validation.go:5934` | ✅ |
| 7 | Service create, gate **disabled** → `NameIsDNS1035Label` | `core/validation/validation.go:5942` | ✅ |
| 8 | Service update (any gate state) → no-op validator (immutable field) | `core/validation/validation.go:5937,5945` | ✅ |
| 9 | `ValidateServiceCreate` / `ValidateServiceUpdate` / `ValidateServiceStatusUpdate` unchanged | `core/validation/validation.go:6297–6330` | ✅ |
| 10 | `IngressValidationOptions.AllowRelaxedServiceNameValidation` field added | `networking/validation/validation.go:289–290` | ✅ |
| 11 | Ingress create reads live gate value | `networking/validation/validation.go:306` | ✅ |
| 12 | Ingress update, gate **enabled** → relaxed validation | `allowRelaxedServiceNameValidation:704–705` | ✅ |
| 13 | Ingress update, gate **disabled**, old name passes strict → strict validation | `allowRelaxedServiceNameValidation:729` | ✅ |
| 14 | Ingress update, gate **disabled**, old name fails strict (downgrade safety) → relaxed | `allowRelaxedServiceNameValidation:712–728` | ✅ *(repaired)* |
| 15 | `validateIngressBackend` uses `NameIsDNSLabel` when `AllowRelaxedServiceNameValidation=true` | `networking/validation/validation.go:524–525` | ✅ |
| 16 | `validateIngressBackend` uses `ValidateServiceName` (DNS-1035) when `AllowRelaxedServiceNameValidation=false` | `networking/validation/validation.go:527` | ✅ |
| 17 | `ValidateIngressStatusUpdate` unchanged | `networking/validation/validation.go:382–386` | ✅ |
| 18 | `ValidateIngressName` (Ingress object `.metadata.name`) unchanged | `networking/validation/validation.go:295` | ✅ |
| 19 | `apimachineryvalidation.NameIsDNS1035Label` not removed from apimachinery | Not touched | ✅ |
| 20 | Unused parameter `ingress` renamed to `_` in `allowRelaxedServiceNameValidation` | `networking/validation/validation.go:703` | ✅ *(repaired)* |

### No Further Issues Found

All three files (`pkg/features/kube_features.go`, `pkg/apis/core/validation/validation.go`, `pkg/apis/networking/validation/validation.go`) are now fully compliant with the KEP-5311 specification, including the downgrade-safety invariant for Ingress updates.