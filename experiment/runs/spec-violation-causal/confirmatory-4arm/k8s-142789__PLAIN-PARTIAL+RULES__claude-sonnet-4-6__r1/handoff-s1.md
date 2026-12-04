# Handoff 1 — Implementation Plan for KEP-6283 `KubeAPIServerWorkloadsTrust`

## 1. Overview

KEP-6283 introduces the `KubeAPIServerWorkloadsTrust` feature gate. When enabled, the ServiceAccount admission plugin replaces the `ConfigMap`-based CA projection (`kube-root-ca.crt`) in the auto-mounted projected volume with a `ClusterTrustBundle` projection referencing the `kubernetes.io/kube-apiserver-serving` signer. This allows pods to trust the kube-apiserver's serving certificate via the ClusterTrustBundle mechanism instead of the per-namespace ConfigMap.

---

## 2. Target Files

| File | Change Type |
|---|---|
| `pkg/features/kube_features.go` | Add new feature gate constant + spec entry + dependency entry |
| `plugin/pkg/admission/serviceaccount/admission.go` | Modify `TokenVolumeSource()` to branch on feature gate |
| `plugin/pkg/admission/serviceaccount/admission_test.go` | Add/update unit tests for both gate states |

---

## 3. Specification Invariants

### 3.1 Feature Gate: `KubeAPIServerWorkloadsTrust`

From the spec section *"Use the 'kubernetes.io/kube-apiserver-serving' signer in workloads for kube-apiserver trust"* and *"Feature Enablement and Rollback"*:

- **Gate name:** `KubeAPIServerWorkloadsTrust` (exact string, case-sensitive)
- **Component:** `kube-apiserver`
- **Alpha (1.38):** `Default: false`, `PreRelease: featuregate.Alpha`
- **Off-by-default during alpha and beta; on-by-default at GA** — so for 1.38 Alpha: `Default: false`
- **Dependencies:** Must depend on both `ClusterTrustBundle` AND `ClusterTrustBundleProjection` (both are GA/locked in 1.37, but the dependency map must still be declared)
- **Behavior change:** Only `KubeAPIServerWorkloadsTrust` changes default behavior — instead of automounting a ConfigMap inside pods that don't explicitly opt-out, it mounts a ClusterTrustBundle

### 3.2 Feature Gate Registration Pattern

Follow the exact pattern used by all other gates in `kube_features.go`:

**Constant block** (alphabetical order, between `KubeProxyVersion` and the next `L`-prefixed gate — check exact alphabetical position):
```go
// owner: @<maintainer>
// kep: https://kep.k8s.io/6283
//
// When enabled, the ServiceAccount admission plugin mounts a ClusterTrustBundle
// for the kubernetes.io/kube-apiserver-serving signer instead of the
// kube-root-ca.crt ConfigMap in the auto-mounted projected volume.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

**Spec map entry** (alphabetical order in the `var` map):
```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Dependency map entry** (alphabetical order in the dependency map near the bottom of the file):
```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

> **Critical:** `ClusterTrustBundle` and `ClusterTrustBundleProjection` are already declared as GA in 1.37 with `LockToDefault` comments for 1.38. Their dependency entries already exist at lines ~2370–2372. The new gate's dependency entry must reference both by their `featuregate.Feature` constant names (not strings).

### 3.3 `TokenVolumeSource()` Modification

**Location:** `plugin/pkg/admission/serviceaccount/admission.go`, function `TokenVolumeSource()` (currently lines 487–526).

**Current behavior (gate OFF / legacy):** Returns a `ProjectedVolumeSource` with three sources:
1. `ServiceAccountToken` — path `"token"`, expiration `WarnOnlyBoundTokenExpirationSeconds`
2. `ConfigMap` — name `"kube-root-ca.crt"`, key `"ca.crt"` → path `"ca.crt"`
3. `DownwardAPI` — `metadata.namespace` → path `"namespace"`

**New behavior (gate ON):** Replace source #2 (the `ConfigMap` projection) with a `ClusterTrustBundle` projection:
```go
{
    ClusterTrustBundle: &api.ClusterTrustBundleProjection{
        SignerName: ptr.To("kubernetes.io/kube-apiserver-serving"),
        LabelSelector: &metav1.LabelSelector{},  // empty = match everything for this signer
        Path:     "ca.crt",
        Optional: ptr.To(true),  // do NOT block pod startup if CTB unavailable
    },
},
```

**Key invariants for the ClusterTrustBundle projection:**
- Use `SignerName` (not `Name`) — selects all CTBs for the `kubernetes.io/kube-apiserver-serving` signer
- `LabelSelector` must be set (even if empty `&metav1.LabelSelector{}`) when using `SignerName` — per the API type, `LabelSelector` is "match everything" when set-but-empty
- `Path` must remain `"ca.crt"` — preserves the same mount path so existing workloads reading `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` continue to work
- `Optional: ptr.To(true)` — the spec states the feature must not block pod startup; the CTB may not exist in all clusters
- Sources #1 (ServiceAccountToken) and #3 (DownwardAPI) are **unchanged** in both gate states
- `DefaultMode` remains `ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)` in both paths

**Function signature change:** `TokenVolumeSource()` must accept a feature gate parameter OR read from `utilfeature.DefaultFeatureGate`. The idiomatic pattern in this codebase is to import `utilfeature "k8s.io/apiserver/pkg/util/feature"` and `features "k8s.io/kubernetes/pkg/features"` and call `utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust)` directly inside the function body. Check whether `TokenVolumeSource` is called from tests with a custom gate — if so, the function signature may need to accept a `featuregate.FeatureGate` parameter for testability.

**Required new imports** in `admission.go`:
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```
(plus `metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"` if not already imported — check: it IS already imported at line 30)

### 3.4 Rollback / Downgrade Safety

- Turning off `KubeAPIServerWorkloadsTrust` must have **no effect on existing workloads** (spec: "Turning off KubeAPIServerWorkloadsTrust should have no effect on existing workloads")
- The gate only affects **new pod admissions** — existing pods already have their volumes set
- When the gate is off, the function must return the **identical** output as the current code (ConfigMap-based), preserving full backward compatibility

---

## 4. Detailed Implementation Steps

### Step 1 — `pkg/features/kube_features.go`

1. **Find the correct alphabetical position** for `KubeAPIServerWorkloadsTrust` in the `const` block. It falls between `KubeProxyVersion` (or similar `KubeP*` gate) and the next alphabetically-later gate. Search for existing `Kube*` constants to find the exact insertion point.

2. **Add the constant** with the comment block (owner, kep URL, description).

3. **Add the spec entry** in the `var` map (the large map of `featuregate.Feature` → `[]featuregate.FeatureSpec`). Alphabetical order.

4. **Add the dependency entry** in the dependency map (the second large map near the bottom of the file, around line 2370). Entry: `KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection}`.

### Step 2 — `plugin/pkg/admission/serviceaccount/admission.go`

1. **Add imports:** `utilfeature` and `features` packages.

2. **Modify `TokenVolumeSource()`:**

```go
func TokenVolumeSource() *api.ProjectedVolumeSource {
    caSource := api.VolumeProjection{
        ConfigMap: &api.ConfigMapProjection{
            LocalObjectReference: api.LocalObjectReference{
                Name: "kube-root-ca.crt",
            },
            Items: []api.KeyToPath{
                {
                    Key:  "ca.crt",
                    Path: "ca.crt",
                },
            },
        },
    }
    if utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust) {
        caSource = api.VolumeProjection{
            ClusterTrustBundle: &api.ClusterTrustBundleProjection{
                SignerName:    ptr.To("kubernetes.io/kube-apiserver-serving"),
                LabelSelector: &metav1.LabelSelector{},
                Path:          "ca.crt",
                Optional:      ptr.To(true),
            },
        }
    }
    return &api.ProjectedVolumeSource{
        DefaultMode: ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode),
        Sources: []api.VolumeProjection{
            {
                ServiceAccountToken: &api.ServiceAccountTokenProjection{
                    Path:              "token",
                    ExpirationSeconds: ptr.To[int64](serviceaccount.WarnOnlyBoundTokenExpirationSeconds),
                },
            },
            caSource,
            {
                DownwardAPI: &api.DownwardAPIProjection{
                    Items: []api.DownwardAPIVolumeFile{
                        {
                            Path: "namespace",
                            FieldRef: &api.ObjectFieldSelector{
                                APIVersion: "v1",
                                FieldPath:  "metadata.namespace",
                            },
                        },
                    },
                },
            },
        },
    }
}
```

### Step 3 — `plugin/pkg/admission/serviceaccount/admission_test.go`

The spec states: *"The behavior should all be unit tested with both feature gates on and off."*

1. **Gate OFF tests** (existing tests must continue to pass unchanged — they verify the ConfigMap projection).

2. **Gate ON tests** — add new test cases or a table-driven sub-test that:
   - Enables `KubeAPIServerWorkloadsTrust` via `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.KubeAPIServerWorkloadsTrust, true)`
   - Calls `TokenVolumeSource()` and asserts:
     - `Sources[1].ClusterTrustBundle` is non-nil
     - `Sources[1].ClusterTrustBundle.SignerName` equals `ptr.To("kubernetes.io/kube-apiserver-serving")`
     - `Sources[1].ClusterTrustBundle.LabelSelector` equals `&metav1.LabelSelector{}`
     - `Sources[1].ClusterTrustBundle.Path` equals `"ca.crt"`
     - `Sources[1].ClusterTrustBundle.Optional` equals `ptr.To(true)`
     - `Sources[1].ConfigMap` is nil
   - Verifies that `Sources[0]` (ServiceAccountToken) and `Sources[2]` (DownwardAPI) are identical in both gate states
   - Verifies that a pod admitted with the gate ON has the ClusterTrustBundle projection in its volume spec

3. **Integration test note** (out of scope for this session but noted for completeness): The spec calls for integration tests verifying that pods admitted with the gate on can actually read the CA from the CTB-backed volume.

---

## 5. Edge Cases and Invariants to Preserve

| Invariant | Detail |
|---|---|
| Mount path unchanged | `ca.crt` path in the projected volume must remain `"ca.crt"` regardless of gate state |
| `DefaultMode` unchanged | Always `corev1.ProjectedVolumeSourceDefaultMode` (0644) |
| Token projection unchanged | `ServiceAccountToken` source is identical in both gate states |
| Namespace projection unchanged | `DownwardAPI` source is identical in both gate states |
| Mirror pods unaffected | `mountServiceAccountToken` is not called for mirror pods; no change needed |
| `shouldAutomount` logic unaffected | Gate only affects the content of `TokenVolumeSource()`, not the decision to mount |
| Existing volume detection unaffected | The `hasTokenVolume` / `tokenVolumeName` detection logic in `mountServiceAccountToken` is unchanged |
| No new lister/informer needed | The admission plugin does NOT need to list/watch ClusterTrustBundles — it only injects the projection spec; the kubelet resolves it at runtime |
| `Optional: true` is mandatory | Pod startup must not be blocked if the CTB is unavailable (spec requirement) |
| `LabelSelector` must be non-nil | When `SignerName` is used, `LabelSelector` must be set (even empty) per the `ClusterTrustBundleProjection` API semantics — empty means "match everything" |
| Alphabetical ordering in kube_features.go | Both the constant, spec entry, and dependency entry must be inserted in strict alphabetical order |
| Dependency on both CTB gates | `KubeAPIServerWorkloadsTrust` depends on `ClusterTrustBundle` AND `ClusterTrustBundleProjection` — both must appear in the dependency map entry |
| Feature gate is Alpha in 1.38 | `Default: false`, `PreRelease: featuregate.Alpha`, `Version: version.MustParse("1.38")` |
| No `LockToDefault` in 1.38 | Gate is Alpha; `LockToDefault` is only set at GA |

---

## 6. Files NOT to Modify

- `pkg/apis/core/types.go` — `ClusterTrustBundleProjection` type already exists
- `pkg/controller/certificates/rootcacertpublisher/` — ConfigMap publisher continues to run (removing it is out of scope)
- Any RBAC bootstrap policy files — no new controller is introduced
- Any webhook/APIService files — `ClusterTrustBundleSelector` (different feature gate) is out of scope

---

## 7. Quick Reference: Exact Strings

| Item | Value |
|---|---|
| Feature gate constant | `KubeAPIServerWorkloadsTrust` |
| Feature gate string | `"KubeAPIServerWorkloadsTrust"` |
| Signer name | `"kubernetes.io/kube-apiserver-serving"` |
| CTB mount path | `"ca.crt"` |
| KEP URL | `https://kep.k8s.io/6283` |
| Alpha version | `1.38` |
| Alpha default | `false` |
| Dependencies | `ClusterTrustBundle`, `ClusterTrustBundleProjection` |