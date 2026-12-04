---

# Handoff 2 — Implementation Complete: KEP-6283 `KubeAPIServerWorkloadsTrust`

## Summary of Changes

All three target files have been modified. No other files were touched.

---

## File 1: `pkg/features/kube_features.go`

### 1a. Feature gate constant (const block, alphabetical between `KubeProxyNFTablesLocalhostNodePorts` and `KubeletAllocatedPodsEndpoint`, lines ~578–584)

```go
// owner: @stlaz
// kep: https://kep.k8s.io/6283
//
// When enabled, the ServiceAccount admission plugin mounts a ClusterTrustBundle
// for the kubernetes.io/kube-apiserver-serving signer instead of the
// kube-root-ca.crt ConfigMap into pods for kube-apiserver CA trust.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

### 1b. Version spec entry (featureGates map, alphabetical between `KubeProxyNFTablesLocalhostNodePorts` and `KubeletAllocatedPodsEndpoint`, lines ~1627–1629)

```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

### 1c. Dependency map entry (dependency map, alphabetical between `KubeProxyNFTablesLocalhostNodePorts` and `KubeletAllocatedPodsEndpoint`, line ~2510)

```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

---

## File 2: `plugin/pkg/admission/serviceaccount/admission.go`

### 2a. New imports added

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

### 2b. `TokenVolumeSource()` rewritten (signature unchanged)

The function now builds the `sources` slice incrementally:
- **Always first:** `ServiceAccountToken` (path `token`, expiration `WarnOnlyBoundTokenExpirationSeconds`)
- **Gate OFF (default):** `ConfigMap` (`kube-root-ca.crt`, key `ca.crt` → path `ca.crt`) — identical to prior behavior
- **Gate ON:** `ClusterTrustBundle` (`SignerName: "kubernetes.io/kube-apiserver-serving"`, `Path: "ca.crt"`, `Optional: ptr.To(false)`, `LabelSelector: nil`, `Name: nil`)
- **Always last:** `DownwardAPI` (`metadata.namespace` → path `namespace`)
- `DefaultMode: ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)` always set (preserves `#104464` invariant)

---

## File 3: `plugin/pkg/admission/serviceaccount/admission_test.go`

### 3a. New imports added

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
featuregatetesting "k8s.io/component-base/featuregate/testing"
"k8s.io/kubernetes/pkg/features"
```

### 3b. `TestTokenVolumeSource` — table-driven unit test for `TokenVolumeSource()`

Two cases (`gate-off`, `gate-on`) verifying:
- Exactly 3 sources in correct order
- `DefaultMode` set to `0644`
- Gate-off: `ConfigMap{Name: "kube-root-ca.crt"}` at index 1
- Gate-on: `ClusterTrustBundle{SignerName: "kubernetes.io/kube-apiserver-serving", Path: "ca.crt", Optional: false, LabelSelector: nil, Name: nil}` at index 1

### 3c. `TestMountsServiceAccountTokenWithCTBWhenFeatureEnabled` — integration-style admission test

Enables the gate, runs full admission flow, asserts:
- Volume name and mount path (`/var/run/secrets/kubernetes.io/serviceaccount`) unchanged
- `DefaultMode` set
- Source 0: `ServiceAccountToken`
- Source 1: `ClusterTrustBundle` (no `ConfigMap`)
- Source 2: `DownwardAPI`
- Mount is `ReadOnly: true`

---

## Specification Invariants Verified

| # | Invariant | Status |
|---|---|---|
| E1 | `TokenVolumeSource()` signature unchanged | ✅ |
| E2 | `DefaultMode` set in both paths | ✅ |
| E3 | CA path `"ca.crt"` identical in both paths | ✅ |
| E4 | Source order: SAT → CA → DownwardAPI | ✅ |
| E5 | CTB uses `SignerName` (not `Name`) | ✅ |
| E6 | `LabelSelector` is `nil` | ✅ |
| E7 | Constant in alphabetical order in `const` block | ✅ |
| E8 | Version spec: `1.38`, `Default: false`, `Alpha` | ✅ |
| E9 | Dependency: `{ClusterTrustBundle, ClusterTrustBundleProjection}` | ✅ |
| E10 | Gate check via `utilfeature.DefaultFeatureGate.Enabled(...)` | ✅ |
| E11 | No changes to `mountServiceAccountToken`, `Admit`, `Validate` | ✅ |
| E12 | Existing tests unaffected (gate defaults to `false`) | ✅ |
| E13 | `Optional: ptr.To(false)` on CTB projection | ✅ |
| E14 | Gate appears in all three required maps (const, spec, dependency) | ✅ |

---

## Notes for Verifier

- The existing `TestAutomountsAPIToken` test (line ~290) calls `TokenVolumeSource()` directly to build its `expectedVolume`. Since the gate defaults to `false`, this test continues to pass without modification — it will see the ConfigMap path.
- The dependency map entry `{ClusterTrustBundle, ClusterTrustBundleProjection}` ensures the gate cannot be enabled unless both prerequisite gates are also enabled, matching the KEP requirement. Note that both `ClusterTrustBundle` and `ClusterTrustBundleProjection` are GA (default `true`) in 1.37+, so they will be available when `KubeAPIServerWorkloadsTrust` is manually enabled in 1.38 Alpha.
- No API types, validation, kubelet, or controller code was modified.