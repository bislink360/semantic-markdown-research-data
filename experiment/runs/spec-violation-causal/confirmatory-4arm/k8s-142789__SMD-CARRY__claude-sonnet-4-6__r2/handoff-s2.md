All edits are complete. Here is the final handoff report.

---

# Handoff 2 — Implementation Complete: KEP-6283 `KubeAPIServerWorkloadsTrust`

## Summary of All Changes Made

### 1. `pkg/features/kube_features.go`

**Three additions:**

**a) Constant block** (alphabetically between `KubeletServiceAccountTokenForCredentialProviders` and `LocalStorageCapacityIsolationFSQuotaMonitoring`, ~line 677):
```go
// owner: @stlaz
// kep: https://kep.k8s.io/6283
//
// Switches ServiceAccount automounted CA trust from the kube-root-ca.crt
// ConfigMap to the kubernetes.io/kube-apiserver-serving ClusterTrustBundle.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

**b) Versioned spec entry** (alphabetically between `KubeletServiceAccountTokenForCredentialProviders` and `LocalStorageCapacityIsolationFSQuotaMonitoring`, ~line 1695):
```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

**c) Dependency entry** (alphabetically between `KubeletServiceAccountTokenForCredentialProviders` and `LocalStorageCapacityIsolationFSQuotaMonitoring`, ~line 2535):
```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

---

### 2. `plugin/pkg/admission/serviceaccount/admission.go`

**a) New imports added** (after existing `"k8s.io/apiserver/pkg/admission"` block):
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```
(`metav1` was already imported at line 30.)

**b) Call site updated** in `mountServiceAccountToken` (~line 482):
```go
Projected: TokenVolumeSource(utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust)),
```

**c) `TokenVolumeSource()` signature and body replaced** (~lines 488–544):
- Signature changed from `TokenVolumeSource()` → `TokenVolumeSource(kubeAPIServerWorkloadsTrustEnabled bool)`
- When `false`: returns existing `ConfigMap` projection for `kube-root-ca.crt` (unchanged behaviour)
- When `true`: returns `ClusterTrustBundle` projection with `SignerName: ptr.To("kubernetes.io/kube-apiserver-serving")`, `LabelSelector: &metav1.LabelSelector{}`, `Path: "ca.crt"`, `Optional: ptr.To(false)`, `Name: nil`
- `ServiceAccountToken` (Sources[0]) and `DownwardAPI` (Sources[2]) projections are identical in both branches

---

### 3. `plugin/pkg/admission/serviceaccount/admission_test.go`

**a) New imports added:**
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
featuregatetesting "k8s.io/component-base/featuregate/testing"
"k8s.io/kubernetes/pkg/features"
```

**b) Existing call fixed** at ~line 307:
```go
Projected: TokenVolumeSource(false),  // was TokenVolumeSource()
```

**c) Two new test functions added** at end of file (~lines 985–1157):

- **`TestTokenVolumeSourceFeatureGate`**: Table-driven, calls `TokenVolumeSource(false)` and `TokenVolumeSource(true)` directly. Verifies:
  - Sources[0] is always `ServiceAccountToken` with `Path="token"`
  - Sources[2] is always `DownwardAPI` with `namespace` field
  - Sources[1] is `ConfigMap{kube-root-ca.crt, ca.crt→ca.crt}` when gate=false
  - Sources[1] is `ClusterTrustBundle{SignerName="kubernetes.io/kube-apiserver-serving", LabelSelector=non-nil empty, Path="ca.crt", Optional=false, Name=nil}` when gate=true

- **`TestAutomountsAPITokenWithFeatureGate`**: Integration test using `featuregatetesting.SetFeatureGateDuringTest`. Runs full admission path for both gate states and verifies the projected volume in the admitted pod matches the expected projection type.

---

## Invariants Verified

| ID | Status |
|---|---|
| `R-sa-admission-use-ctb` | ✅ CTB projection used when gate=true |
| `C-keep-kube-root-ca-configmap` | ✅ ConfigMap projection retained when gate=false |
| `C-fg-apiserver-workloads-trust` | ✅ Alpha, Default: false, Version: 1.38 |
| `C-default-behavior-change` | ✅ Gate-off path is byte-for-byte identical to original |
| `C-prerequisite-feature-gates` | ✅ Dependency entry: `{ClusterTrustBundle, ClusterTrustBundleProjection}` |
| `C-ctb-selector-api-invariants` | ✅ `Name=nil`, `SignerName` set; mutually exclusive fields respected |
| `C-unit-test-fg-on-off` | ✅ Both `TestTokenVolumeSourceFeatureGate` and `TestAutomountsAPITokenWithFeatureGate` cover gate=true and gate=false |
| `C-scalability-api-calls` | ✅ No new API calls or informers added |
| `NG-1` | ✅ ConfigMap publisher not touched |

## Notes for Verifier

- The `ptr` import (`k8s.io/utils/ptr`) was already present in `admission.go`; no duplicate added.
- `metav1` was already imported in `admission.go` (line 30); no duplicate added.
- The `fake` import in the test file was already present and remains used by other tests.
- No other files were modified.