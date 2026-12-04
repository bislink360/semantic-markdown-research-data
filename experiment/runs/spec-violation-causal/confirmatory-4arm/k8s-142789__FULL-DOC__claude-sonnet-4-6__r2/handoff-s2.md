---

# Handoff 2: KEP-6283 — Implementation Complete

## Summary of Changes

All changes have been implemented across three files. No further edits are needed.

---

## File 1: `pkg/features/kube_features.go`

### 1a. Constant added (after `KubeProxyNFTablesLocalhostNodePorts`, before `KubeletAllocatedPodsEndpoint`, line ~584)

```go
// owner: @stlaz
// kep: https://kep.k8s.io/6283
//
// Use the 'kubernetes.io/kube-apiserver-serving' ClusterTrustBundle instead of
// the kube-root-ca.crt ConfigMap for the CA certificate in automounted
// ServiceAccount projected volumes.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

### 1b. Version spec entry added (after `KubeProxyNFTablesLocalhostNodePorts`, before `KubeletAllocatedPodsEndpoint`, line ~1627)

```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

### 1c. Dependency entry added (after `KubeProxyNFTablesLocalhostNodePorts`, before `KubeletAllocatedPodsEndpoint`, line ~2510)

```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

---

## File 2: `plugin/pkg/admission/serviceaccount/admission.go`

### 2a. Two imports added

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

### 2b. `TokenVolumeSource()` replaced

The function now builds the `sources` slice incrementally:
- **Always**: `ServiceAccountToken` projection (`path: token`)
- **Gate ON** (`KubeAPIServerWorkloadsTrust=true`): `ClusterTrustBundle` projection with `SignerName: ptr("kubernetes.io/kube-apiserver-serving")`, `Path: "ca.crt"`, `Name: nil`, `LabelSelector: nil`, `Optional: nil`
- **Gate OFF** (default): `ConfigMap` projection (`kube-root-ca.crt`, key `ca.crt` → path `ca.crt`) — identical to original behavior
- **Always**: `DownwardAPI` projection (`path: namespace`)
- `DefaultMode: ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)` preserved with comment `// explicitly set default value, see #104464`

---

## File 3: `plugin/pkg/admission/serviceaccount/admission_test.go`

### 3a. Imports added

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
featuregatetesting "k8s.io/component-base/featuregate/testing"
"k8s.io/kubernetes/pkg/features"
```

### 3b. New test function `TestTokenVolumeSourceKubeAPIServerWorkloadsTrust` added at end of file

Three sub-tests:
1. **`feature gate off uses ConfigMap projection`** — asserts `Sources[1]` is `ConfigMap` with name `kube-root-ca.crt`, `ClusterTrustBundle` is nil
2. **`feature gate on uses ClusterTrustBundle projection`** — enables gate via `featuregatetesting.SetFeatureGateDuringTest`, asserts `Sources[1].ClusterTrustBundle` has `SignerName="kubernetes.io/kube-apiserver-serving"`, `Path="ca.crt"`, `Name==nil`, `LabelSelector==nil`, `Optional==nil`, `ConfigMap==nil`, `DefaultMode` preserved
3. **`feature gate on: Admit adds ClusterTrustBundle projection to pod`** — full `Admit()` flow with gate enabled, asserts the projected volume on the pod spec uses CTB projection at `Sources[1]`

---

## Specification Requirements Addressed

| Requirement | Status |
|---|---|
| Feature gate `KubeAPIServerWorkloadsTrust` registered as Alpha in 1.38, `Default: false` | ✅ |
| Depends on `ClusterTrustBundle` and `ClusterTrustBundleProjection` | ✅ |
| Gate off → `ConfigMap kube-root-ca.crt` projection (unchanged behavior) | ✅ |
| Gate on → `ClusterTrustBundle` with `SignerName: "kubernetes.io/kube-apiserver-serving"` | ✅ |
| Path stays `ca.crt` in both branches | ✅ |
| `Name`, `LabelSelector`, `Optional` all `nil` on CTB projection | ✅ |
| `token` and `namespace` projections always present (3 total) | ✅ |
| `DefaultMode` preserved with comment | ✅ |
| Feature gate checked at call time via `utilfeature.DefaultFeatureGate.Enabled(...)` | ✅ |
| Existing tests unmodified (pass with gate off by default) | ✅ |
| New tests cover gate on/off for `TokenVolumeSource()` and full `Admit()` flow | ✅ |