# Handoff 1 — Implementation Plan: KEP-6283 `KubeAPIServerWorkloadsTrust` (Session 2 of 3)

---

## 0. Executive Summary

Implement the `KubeAPIServerWorkloadsTrust` feature gate for Kubernetes 1.38 (Alpha). When enabled, the ServiceAccount admission plugin must replace the `kube-root-ca.crt` ConfigMap projection in the automounted token volume with a `ClusterTrustBundle` projection that selects the `kubernetes.io/kube-apiserver-serving` signer. The ConfigMap projection is **retained** when the gate is off. The feature gate depends on `ClusterTrustBundle` and `ClusterTrustBundleProjection` (both GA/locked in 1.38).

---

## 1. Target Files

| File | Change Type |
|---|---|
| `pkg/features/kube_features.go` | Add new feature gate constant + spec entry |
| `plugin/pkg/admission/serviceaccount/admission.go` | Modify `TokenVolumeSource()` to be feature-gate-aware |
| `plugin/pkg/admission/serviceaccount/admission_test.go` | Add/extend unit tests for gate on and off |

No other files require changes for this scoped task.

---

## 2. Specification Invariants (must obey)

### 2.1 Feature Gate Registration (`pkg/features/kube_features.go`)

**Constant block** (alphabetical, case-sensitive order — `K` section, after `KubeletServiceAccountTokenForCredentialProviders` and before `LocalStorageCapacityIsolationFSQuotaMonitoring`):

```go
// owner: @stlaz (or appropriate sig-auth owner)
// kep: https://kep.k8s.io/6283
//
// Switches ServiceAccount automounted CA trust from the kube-root-ca.crt
// ConfigMap to the kubernetes.io/kube-apiserver-serving ClusterTrustBundle.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

**Spec entry** (in the `var featureGateVersionedSpecs` / `kube_features_known_versions` map, alphabetical order near other `Kube*` entries):

```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Dependency entry** (in the `featureGateDependencies` / dependency map, near `ClusterTrustBundleProjection`):

```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

**Rationale from spec:**
- `C-fg-apiserver-workloads-trust`: off-by-default during alpha and beta; on-by-default at GA.
- `C-feature-gate-components`: `KubeAPIServerWorkloadsTrust` depends on `kube-apiserver`.
- `C-prerequisite-feature-gates`: depends on `ClusterTrustBundle` and `ClusterTrustBundleProjection` (both GA in 1.37, locked in 1.38).

---

### 2.2 `TokenVolumeSource()` in `plugin/pkg/admission/serviceaccount/admission.go`

#### 2.2.1 Current behaviour (must be preserved when gate is OFF)

```go
func TokenVolumeSource() *api.ProjectedVolumeSource {
    return &api.ProjectedVolumeSource{
        DefaultMode: ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode),
        Sources: []api.VolumeProjection{
            {ServiceAccountToken: &api.ServiceAccountTokenProjection{
                Path:              "token",
                ExpirationSeconds: ptr.To[int64](serviceaccount.WarnOnlyBoundTokenExpirationSeconds),
            }},
            {ConfigMap: &api.ConfigMapProjection{          // ← KEEP when gate OFF
                LocalObjectReference: api.LocalObjectReference{Name: "kube-root-ca.crt"},
                Items: []api.KeyToPath{{Key: "ca.crt", Path: "ca.crt"}},
            }},
            {DownwardAPI: &api.DownwardAPIProjection{
                Items: []api.DownwardAPIVolumeFile{{
                    Path:     "namespace",
                    FieldRef: &api.ObjectFieldSelector{APIVersion: "v1", FieldPath: "metadata.namespace"},
                }},
            }},
        },
    }
}
```

#### 2.2.2 New behaviour (when gate is ON)

Replace the `ConfigMap` projection with a `ClusterTrustBundle` projection:

```go
{ClusterTrustBundle: &api.ClusterTrustBundleProjection{
    SignerName: ptr.To("kubernetes.io/kube-apiserver-serving"),
    LabelSelector: &metav1.LabelSelector{},   // empty = match everything
    Path:          "ca.crt",
    Optional:      ptr.To(false),
}},
```

The `ServiceAccountToken` and `DownwardAPI` projections are **unchanged** in both cases.

#### 2.2.3 Signature change

`TokenVolumeSource()` must accept the feature gate state. The cleanest approach consistent with the existing codebase pattern (other admission plugins use `utilfeature.DefaultFeatureGate.Enabled(...)` directly) is:

**Option A — pass gate as parameter (preferred for testability):**
```go
func TokenVolumeSource(kubeAPIServerWorkloadsTrustEnabled bool) *api.ProjectedVolumeSource
```
Call site in `mountServiceAccountToken`:
```go
pod.Spec.Volumes = append(pod.Spec.Volumes, api.Volume{
    Name: tokenVolumeName,
    VolumeSource: api.VolumeSource{
        Projected: TokenVolumeSource(
            utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust),
        ),
    },
})
```

**Option B — read gate inside function:**
```go
func TokenVolumeSource() *api.ProjectedVolumeSource {
    if utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust) { ... }
}
```

Either option is acceptable; Option A is strongly preferred because `C-unit-test-fg-on-off` requires unit tests with gate both on and off, and Option A avoids global state in tests.

#### 2.2.4 Required new imports in `admission.go`

```go
metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

(`metav1` is needed for `metav1.LabelSelector{}`. Check if it is already imported — it is not currently in the import block shown; `corev1` and `api` are already imported.)

---

## 3. Exact ClusterTrustBundle Projection Fields

From `pkg/apis/core/types.go` (`ClusterTrustBundleProjection` struct):

| Field | Value | Rationale |
|---|---|---|
| `Name` | `nil` | Using signer-name selection, not object-name selection |
| `SignerName` | `ptr.To("kubernetes.io/kube-apiserver-serving")` | The signer created by the trust anchor publisher (KEP-2799, GA in 1.32) |
| `LabelSelector` | `&metav1.LabelSelector{}` (empty, non-nil) | Empty = match everything; selects all CTBs for the signer |
| `Optional` | `ptr.To(false)` | Pod must not start if CTB is unavailable |
| `Path` | `"ca.crt"` | Preserves the existing mount path `ca.crt` so workloads see no path change |
| `User` | `nil` | Not needed |

**Invariant from spec `C-ctb-selector-api-invariants`:** `Name` and `SignerName` are mutually exclusive. Since we use `SignerName`, `Name` must be nil.

---

## 4. Invariants That Must Be Preserved

| ID | Requirement |
|---|---|
| `R-sa-admission-use-ctb` | When `KubeAPIServerWorkloadsTrust` is enabled, use the `kubernetes.io/kube-apiserver-serving` CTB instead of the ConfigMap |
| `C-keep-kube-root-ca-configmap` | **Do NOT remove** the `kube-root-ca.crt` ConfigMap projection from the gate-off path. The ConfigMap itself continues to be published by the controller. |
| `C-fg-apiserver-workloads-trust` | Gate is `Alpha`, `Default: false` at 1.38 |
| `C-default-behavior-change` | Only `KubeAPIServerWorkloadsTrust` changes default behavior; gate-off path is identical to today |
| `C-rollback-behavior` | Turning off the gate has no effect on existing (already-running) workloads; new pods revert to ConfigMap projection |
| `C-reenable-after-rollback` | Re-enabling the gate must work without any manual intervention |
| `C-unit-test-fg-on-off` | Unit tests must cover both gate=true and gate=false |
| `C-prerequisite-feature-gates` | Gate depends on `ClusterTrustBundle` + `ClusterTrustBundleProjection` |
| `NG-1` | Do NOT remove the `kube-root-ca.crt` ConfigMap publishing logic (out of scope) |
| `C-scalability-api-calls` | `KubeAPIServerWorkloadsTrust` introduces **no new API calls** in the admission plugin itself |

---

## 5. Unit Test Requirements (`admission_test.go`)

The implementer must add or extend tests covering:

1. **Gate OFF (default):** `TokenVolumeSource(false)` returns a `ProjectedVolumeSource` whose `Sources[1]` is a `ConfigMap` projection for `kube-root-ca.crt` with key `ca.crt` → path `ca.crt`.

2. **Gate ON:** `TokenVolumeSource(true)` returns a `ProjectedVolumeSource` whose `Sources[1]` is a `ClusterTrustBundle` projection with:
   - `SignerName = "kubernetes.io/kube-apiserver-serving"`
   - `LabelSelector` is non-nil and empty (`&metav1.LabelSelector{}`)
   - `Path = "ca.crt"`
   - `Optional = ptr.To(false)`
   - `Name = nil`

3. **Unchanged projections:** In both cases, `Sources[0]` is `ServiceAccountToken` and `Sources[2]` is `DownwardAPI` (namespace field).

4. **Integration with `mountServiceAccountToken`:** Verify that when the gate is on, a pod that goes through admission gets the CTB projection; when off, it gets the ConfigMap projection.

Use `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.KubeAPIServerWorkloadsTrust, true/false)` for gate toggling in tests.

---

## 6. Step-by-Step Implementation Order

1. **`pkg/features/kube_features.go`**
   - Add `KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"` constant in alphabetical position (between `KubeletServiceAccountTokenForCredentialProviders` and `LocalStorageCapacityIsolationFSQuotaMonitoring`).
   - Add versioned spec entry: `{Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha}`.
   - Add dependency entry: `KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection}`.

2. **`plugin/pkg/admission/serviceaccount/admission.go`**
   - Add imports: `metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"`, `utilfeature "k8s.io/apiserver/pkg/util/feature"`, `"k8s.io/kubernetes/pkg/features"`.
   - Change `TokenVolumeSource()` signature to `TokenVolumeSource(kubeAPIServerWorkloadsTrustEnabled bool)`.
   - Inside `TokenVolumeSource`, branch on the boolean parameter:
     - `false` → existing ConfigMap projection (unchanged).
     - `true` → `ClusterTrustBundle` projection as specified in §3.
   - Update the single call site in `mountServiceAccountToken` to pass `utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust)`.

3. **`plugin/pkg/admission/serviceaccount/admission_test.go`**
   - Add table-driven tests for `TokenVolumeSource` with gate on/off.
   - Add/extend admission integration tests verifying the projected volume contents under both gate states.

---

## 7. Key Code Locations (line references)

| Location | Lines |
|---|---|
| `TokenVolumeSource()` function | `admission.go:487–526` |
| Call site in `mountServiceAccountToken` | `admission.go:480` |
| `ClusterTrustBundleProjection` struct | `pkg/apis/core/types.go:1977–2002` |
| `ClusterTrustBundle` feature gate spec | `pkg/features/kube_features.go:1304–1308` |
| `ClusterTrustBundleProjection` feature gate spec | `pkg/features/kube_features.go:1310–1314` |
| Dependency map entries | `pkg/features/kube_features.go:2370–2372` |
| Alphabetical constant insertion point | `pkg/features/kube_features.go:~675` (after `KubeletServiceAccountTokenForCredentialProviders`) |

---

## 8. What NOT to Change

- Do **not** modify the `kube-root-ca.crt` ConfigMap publisher (`pkg/controller/certificates/rootcacertpublisher/`).
- Do **not** remove or alter the `kube-root-ca.crt` ConfigMap projection in the gate-off path.
- Do **not** add any new API calls or informers to the admission plugin.
- Do **not** implement `ClusterTrustBundleSelector` or `KubeServingCertificatesSigner` — those are separate features outside this scope.
- Do **not** touch `KubeServingCertificatesSigner` or `ClusterTrustBundleSelector` feature gates.