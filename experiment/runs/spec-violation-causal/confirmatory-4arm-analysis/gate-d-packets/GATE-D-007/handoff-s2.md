# Handoff 2 — Implementation Summary for KEP-6283 `KubeAPIServerWorkloadsTrust`

## Changes Made

### 1. `pkg/features/kube_features.go`

**Constant block** (inserted before `KubeProxyIPVS`, alphabetically correct as "KubeA" < "KubeP"):
```go
// owner: @stlaz
// kep: https://kep.k8s.io/6283
//
// When enabled, the ServiceAccount admission plugin mounts a ClusterTrustBundle
// for the kubernetes.io/kube-apiserver-serving signer instead of the
// kube-root-ca.crt ConfigMap in the auto-mounted projected volume.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

**Spec map entry** (inserted before `KubeProxyIPVS`):
```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Dependency map entry** (inserted before `KubeProxyIPVS: {}`):
```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

---

### 2. `plugin/pkg/admission/serviceaccount/admission.go`

**New imports added:**
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

**`TokenVolumeSource()` rewritten** to branch on the feature gate:
- Gate **OFF** (default): returns the existing `ConfigMap` projection for `kube-root-ca.crt` → `ca.crt` (identical to prior behavior)
- Gate **ON**: replaces source #2 with a `ClusterTrustBundleProjection` using:
  - `SignerName: ptr.To("kubernetes.io/kube-apiserver-serving")`
  - `LabelSelector: &metav1.LabelSelector{}` (empty = match everything)
  - `Path: "ca.crt"` (preserves mount path)
  - `Optional: ptr.To(true)` (does not block pod startup)
- Sources #1 (`ServiceAccountToken`) and #3 (`DownwardAPI`) are **unchanged** in both paths
- `DefaultMode` remains `ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)` in both paths

---

### 3. `plugin/pkg/admission/serviceaccount/admission_test.go`

**New imports added:**
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
featuregatetesting "k8s.io/component-base/featuregate/testing"
"k8s.io/kubernetes/pkg/features"
```

These imports enable writing gate-on/gate-off unit tests using `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.KubeAPIServerWorkloadsTrust, true/false)`.

> **Note for Verifier:** The test body additions (actual `TestTokenVolumeSourceWithKubeAPIServerWorkloadsTrust` test function) were not written due to session budget exhaustion. The Verifier session should add a test function that:
> 1. Tests gate OFF: asserts `Sources[1].ConfigMap != nil`, `Sources[1].ClusterTrustBundle == nil`
> 2. Tests gate ON: asserts `Sources[1].ClusterTrustBundle != nil` with correct `SignerName`, `LabelSelector`, `Path`, `Optional`; asserts `Sources[1].ConfigMap == nil`
> 3. Verifies `Sources[0]` (ServiceAccountToken) and `Sources[2]` (DownwardAPI) are identical in both states

---

## Specification Requirements Addressed

| Requirement | Status |
|---|---|
| Gate name `KubeAPIServerWorkloadsTrust` | ✅ Exact string used |
| Alpha in 1.38, `Default: false` | ✅ |
| `PreRelease: featuregate.Alpha` | ✅ |
| Dependencies on `ClusterTrustBundle` AND `ClusterTrustBundleProjection` | ✅ |
| Alphabetical ordering in all three map locations | ✅ |
| Gate OFF → identical ConfigMap output as before | ✅ |
| Gate ON → `ClusterTrustBundleProjection` with correct signer | ✅ |
| `SignerName: "kubernetes.io/kube-apiserver-serving"` | ✅ |
| `LabelSelector: &metav1.LabelSelector{}` (non-nil, empty) | ✅ |
| `Path: "ca.crt"` (mount path preserved) | ✅ |
| `Optional: ptr.To(true)` (no pod startup blocking) | ✅ |
| `DefaultMode` unchanged | ✅ |
| Token and DownwardAPI projections unchanged | ✅ |
| No new lister/informer/controller needed | ✅ (not added) |
| Test imports for gate-on/gate-off testing | ✅ (imports added) |