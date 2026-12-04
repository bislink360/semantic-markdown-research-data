# Handoff 1 — Implementation Plan for KEP-6283: kube-apiserver Serving Certificate Trust Mounting

## Overview

KEP-6283 adds a new feature gate `KubeAPIServerServingCertTrustMount` (alpha, v1.38) that, when enabled, causes the ServiceAccount admission plugin to automatically inject a `ClusterTrustBundle` projected volume source for the `kubernetes.io/kube-apiserver-serving` signer into every auto-mounted service account token volume. This allows pods to automatically receive and trust the kube-apiserver's serving certificate chain without manual configuration.

The feature depends on both `ClusterTrustBundle` and `ClusterTrustBundleProjection` (both GA at v1.37, locked to default in v1.38).

---

## Target Files

| File | Change Type |
|------|-------------|
| `pkg/features/kube_features.go` | Add new feature gate constant + versioned spec entry + dependency entry |
| `plugin/pkg/admission/serviceaccount/admission.go` | Update `TokenVolumeSource()` to conditionally inject CTB projection |

---

## Part 1: `pkg/features/kube_features.go`

### 1a. New constant (alphabetical position: between `K` entries, after `KubeletServiceAccountTokenForCredentialProviders` and before `LocalStorageCapacityIsolationFSQuotaMonitoring`)

The new constant name is `KubeAPIServerServingCertTrustMount`. Alphabetically in the `const` block it falls between the `K`-prefixed entries. Specifically, `KubeAPIServerServingCertTrustMount` sorts after `KubeletServiceAccountTokenForCredentialProviders` (because `KubeA` < `Kubel`) — actually `KubeA` < `KubeP` < `Kubel`, so it goes **before** `KubeProxyIPVS`. Insert it between `KubeProxyNFTablesLocalhostNodePorts` and `KubeletAllocatedPodsEndpoint` — wait, let's be precise:

Alphabetical (case-sensitive, upper before lower) ordering of existing `K` entries in the const block:
1. `KubeProxyIPVS`
2. `KubeProxyNFTablesLocalhostNodePorts`
3. `KubeletAllocatedPodsEndpoint`
4. `KubeletCgroupDriverFromCRI`
5. `KubeletCrashLoopBackOffMax`
6. `KubeletEnsureSecretPulledImages`
7. `KubeletFineGrainedAuthz`
8. `KubeletInUserNamespace`
9. `KubeletPSI`
10. `KubeletPodResourcesDynamicResources`
11. `KubeletPodResourcesGet`
12. `KubeletPodResourcesListUseActivePods`
13. `KubeletRegistrationGetOnExistsOnly`
14. `KubeletSeparateDiskGC`
15. `KubeletServiceAccountTokenForCredentialProviders`

`KubeAPIServerServingCertTrustMount`: comparing character by character — `KubeA` vs `KubeP` → `A` (65) < `P` (80), so `KubeAPIServerServingCertTrustMount` sorts **before** `KubeProxyIPVS`.

**Insert position in `const` block:** Immediately before `KubeProxyIPVS` (currently at line ~569).

**Exact text to insert:**

```go
// owner: @ahmedtd
// kep: https://kep.k8s.io/6283
//
// When enabled, the ServiceAccount admission plugin will automatically inject
// a ClusterTrustBundle projected volume source for the
// kubernetes.io/kube-apiserver-serving signer into every auto-mounted
// service account token volume, giving pods automatic access to the
// kube-apiserver's serving certificate trust bundle.
// Depends on ClusterTrustBundle and ClusterTrustBundleProjection.
KubeAPIServerServingCertTrustMount featuregate.Feature = "KubeAPIServerServingCertTrustMount"
```

### 1b. Versioned spec entry in `defaultVersionedKubernetesFeatureGates`

**Alphabetical position:** Between `KubeProxyIPVS` and `KubeProxyNFTablesLocalhostNodePorts` entries — actually before `KubeProxyIPVS` for the same reason as above. Insert before the `KubeProxyIPVS:` entry in the map.

**Exact text to insert:**

```go
KubeAPIServerServingCertTrustMount: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

### 1c. Dependency entry in the feature gate dependency map

The file contains a second map (around line 2370) that lists feature gate dependencies (used for validation that dependent gates are enabled). This map is also alphabetically ordered.

**Alphabetical position:** Before `KubeProxyIPVS` entry (same logic).

**Exact text to insert:**

```go
KubeAPIServerServingCertTrustMount: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

> **Note:** Inspect the exact structure of the dependency map at lines 2340–2420 to confirm the map name and syntax. The pattern seen for `ClusterTrustBundleProjection: {ClusterTrustBundle}` is the model — a set of prerequisite feature gates that must also be enabled.

---

## Part 2: `plugin/pkg/admission/serviceaccount/admission.go`

### 2a. New import

Add the `utilfeature` and `features` packages to the import block:

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

These are already used elsewhere in the codebase (e.g., other admission plugins). Confirm no import cycle exists — `pkg/features` does not import `plugin/pkg/admission/serviceaccount`.

### 2b. New constant for the CTB name/path

Add a package-level constant for the well-known signer name and the projected path:

```go
// KubeAPIServerServingSignerName is the signer name for the kube-apiserver serving certificate trust bundle.
KubeAPIServerServingSignerName = "kubernetes.io/kube-apiserver-serving"

// KubeAPIServerServingCAPath is the path within the projected volume where the serving CA bundle is written.
KubeAPIServerServingCAPath = "kube-apiserver-serving-ca.crt"
```

> **Placement:** In the existing `const` block at the top of the file (lines 44–61), after the existing constants, maintaining logical grouping.

### 2c. Update `TokenVolumeSource()`

The function currently returns a `*api.ProjectedVolumeSource` with three projections:
1. `ServiceAccountToken` → `token`
2. `ConfigMap` (`kube-root-ca.crt`) → `ca.crt`
3. `DownwardAPI` → `namespace`

When `KubeAPIServerServingCertTrustMount` is enabled, a fourth projection must be appended:

```go
// TokenVolumeSource returns the projected volume source for service account token.
func TokenVolumeSource() *api.ProjectedVolumeSource {
    pvs := &api.ProjectedVolumeSource{
        // explicitly set default value, see #104464
        DefaultMode: ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode),
        Sources: []api.VolumeProjection{
            {
                ServiceAccountToken: &api.ServiceAccountTokenProjection{
                    Path:              "token",
                    ExpirationSeconds: ptr.To[int64](serviceaccount.WarnOnlyBoundTokenExpirationSeconds),
                },
            },
            {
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
            },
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

    if utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerServingCertTrustMount) {
        pvs.Sources = append(pvs.Sources, api.VolumeProjection{
            ClusterTrustBundle: &api.ClusterTrustBundleProjection{
                SignerName: ptr.To(KubeAPIServerServingSignerName),
                Path:       KubeAPIServerServingCAPath,
                Optional:   ptr.To(true),
            },
        })
    }

    return pvs
}
```

**Key design decisions for the CTB projection:**
- Use `SignerName` (not `Name`) so all CTBs for the signer are selected, not a single named object.
- Set `Optional: ptr.To(true)` so pods are not blocked from starting if the CTB does not yet exist (e.g., on older clusters or before the controller has run). This is critical for safe alpha behavior.
- `LabelSelector` is left `nil` (select all CTBs for the signer).
- `Path` is `"kube-apiserver-serving-ca.crt"` — distinct from `"ca.crt"` (which is the cluster CA from `kube-root-ca.crt`) to avoid confusion and collision.

---

## Invariants and Constraints the Implementer Must Obey

### Feature Gate Invariants
1. **Alphabetical ordering** — Both the `const` block and `defaultVersionedKubernetesFeatureGates` map are strictly alphabetically ordered (case-sensitive, uppercase before lowercase). `KubeAPIServerServingCertTrustMount` must be inserted before `KubeProxyIPVS` in all three locations.
2. **Alpha at v1.38, default false** — The versioned spec must be `{Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha}`. Do not set `LockToDefault: true`.
3. **Dependency declaration** — The dependency map entry `KubeAPIServerServingCertTrustMount: {ClusterTrustBundle, ClusterTrustBundleProjection}` must be present. Both dependencies are GA/locked in 1.38 so they will always be enabled when this gate is checked, but the dependency must still be declared for correctness and tooling.
4. **Comment format** — Follow the exact comment format used by all other entries: `// owner: @<github-handle>`, `// kep: https://kep.k8s.io/6283`, blank comment line, description lines.

### Admission Plugin Invariants
5. **No behavioral change when gate is disabled** — When `KubeAPIServerServingCertTrustMount` is `false`, `TokenVolumeSource()` must return exactly the same struct as before (three projections, same values). The existing tests must pass without modification.
6. **`Optional: true` is mandatory** — The CTB projection must be optional so pods are not blocked if the CTB object does not exist. This is a safety invariant for alpha.
7. **Use `SignerName`, not `Name`** — The projection must select by signer name (`kubernetes.io/kube-apiserver-serving`), not by a specific CTB object name, to be resilient to CTB object naming conventions.
8. **Path must not collide** — The path `"kube-apiserver-serving-ca.crt"` must not collide with existing paths (`"token"`, `"ca.crt"`, `"namespace"`). Do not use `"ca.crt"`.
9. **`TokenVolumeSource()` is a pure function** — It takes no arguments. The feature gate check happens inside the function body via `utilfeature.DefaultFeatureGate.Enabled(...)`. Do not change the function signature.
10. **Import hygiene** — Only add imports that are actually used. Both `utilfeature` and `features` must be added. Verify no import cycle is introduced.
11. **`ptr.To` for pointer fields** — Follow the existing pattern: use `ptr.To(...)` for `*string` (`SignerName`) and `*bool` (`Optional`). The `ptr` package is already imported.
12. **`LabelSelector` must be nil** — Do not set a label selector; selecting all CTBs for the signer is the correct behavior.

### Testing Invariants
13. **Existing tests must pass unchanged** — The existing `admission_test.go` tests exercise `TokenVolumeSource()` indirectly. Since the gate defaults to `false`, all existing test assertions about the projected volume's `Sources` slice length (3 elements) must continue to pass.
14. **New tests should be added** — Add test cases in `admission_test.go` that:
    - Enable the feature gate and verify the returned `Sources` slice has 4 elements.
    - Verify the 4th element is a `ClusterTrustBundle` projection with `SignerName = "kubernetes.io/kube-apiserver-serving"`, `Optional = true`, `Path = "kube-apiserver-serving-ca.crt"`.
    - Verify that with the gate disabled, `Sources` has exactly 3 elements (regression guard).

### Structural Invariants to Preserve
15. **`DefaultMode`** — Must remain `ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)` regardless of gate state.
16. **Existing projection order** — The first three projections (ServiceAccountToken, ConfigMap, DownwardAPI) must remain in their current order. The CTB projection is appended as the fourth element.
17. **`mountServiceAccountToken` is unchanged** — Only `TokenVolumeSource()` changes. The calling code in `mountServiceAccountToken` (line 480) passes the result directly and must not be modified.

---

## Summary of All Changes

```
pkg/features/kube_features.go
  const block (~line 569, before KubeProxyIPVS):
    + KubeAPIServerServingCertTrustMount featuregate.Feature = "KubeAPIServerServingCertTrustMount"
    + (with owner/kep/description comment block)

  defaultVersionedKubernetesFeatureGates map (before KubeProxyIPVS entry):
    + KubeAPIServerServingCertTrustMount: {
    +     {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
    + },

  dependency map (before KubeProxyIPVS entry, ~line 2490):
    + KubeAPIServerServingCertTrustMount: {ClusterTrustBundle, ClusterTrustBundleProjection},

plugin/pkg/admission/serviceaccount/admission.go
  imports:
    + utilfeature "k8s.io/apiserver/pkg/util/feature"
    + "k8s.io/kubernetes/pkg/features"

  const block:
    + KubeAPIServerServingSignerName = "kubernetes.io/kube-apiserver-serving"
    + KubeAPIServerServingCAPath     = "kube-apiserver-serving-ca.crt"

  TokenVolumeSource():
    + if utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerServingCertTrustMount) {
    +     pvs.Sources = append(pvs.Sources, api.VolumeProjection{
    +         ClusterTrustBundle: &api.ClusterTrustBundleProjection{
    +             SignerName: ptr.To(KubeAPIServerServingSignerName),
    +             Path:       KubeAPIServerServingCAPath,
    