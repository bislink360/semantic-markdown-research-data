# Handoff 1 — Implementation Plan: KEP-6283 `KubeAPIServerWorkloadsTrust` Feature Gate

---

## 1. Overview

KEP-6283 introduces the `KubeAPIServerWorkloadsTrust` feature gate. When enabled, the ServiceAccount admission plugin replaces the existing `ConfigMap`-based CA projection (`kube-root-ca.crt`) in the auto-mounted projected volume with a `ClusterTrustBundle`-based projection using the `kubernetes.io/kube-apiserver-serving` signer. The ConfigMap projection is retained when the gate is off (full backward compatibility).

---

## 2. Target Files

| File | Change Type |
|---|---|
| `pkg/features/kube_features.go` | Add `KubeAPIServerWorkloadsTrust` feature constant + spec entry |
| `plugin/pkg/admission/serviceaccount/admission.go` | Gate-guard `TokenVolumeSource()` to conditionally emit CTB projection |
| `plugin/pkg/admission/serviceaccount/admission_test.go` | Add/update tests for both gate-on and gate-off paths |

---

## 3. Specification Invariants (from KEP-6283)

### 3.1 Feature Gate

| Property | Value |
|---|---|
| Gate name | `KubeAPIServerWorkloadsTrust` |
| Component | `kube-apiserver` |
| Alpha default | `false` (off-by-default) |
| Beta default | `false` (off-by-default) |
| GA default | `true` (on-by-default) |
| Introduced in | Kubernetes **1.38** (Alpha) |
| Dependencies | `ClusterTrustBundle` AND `ClusterTrustBundleProjection` |

The gate **must not** be locked to default in 1.38 (it is Alpha).

### 3.2 Behavioral Invariants

1. **Gate OFF (default in 1.38):** `TokenVolumeSource()` MUST produce exactly the current three-source projected volume:
   - `ServiceAccountToken` (path `token`, expiration `WarnOnlyBoundTokenExpirationSeconds`)
   - `ConfigMap` (`kube-root-ca.crt`, key `ca.crt` → path `ca.crt`)
   - `DownwardAPI` (`metadata.namespace` → path `namespace`)

2. **Gate ON:** `TokenVolumeSource()` MUST produce a three-source projected volume where the `ConfigMap` source is **replaced** by a `ClusterTrustBundle` source:
   - `ServiceAccountToken` (path `token`, expiration `WarnOnlyBoundTokenExpirationSeconds`) — **unchanged**
   - `ClusterTrustBundle` (signer `kubernetes.io/kube-apiserver-serving`, path `ca.crt`, `Optional: false`) — **replaces ConfigMap**
   - `DownwardAPI` (`metadata.namespace` → path `namespace`) — **unchanged**

3. The `DefaultMode` field (`corev1.ProjectedVolumeSourceDefaultMode`, i.e. `0644`) MUST be set in both paths (existing invariant, see comment `#104464`).

4. The `ClusterTrustBundle` projection MUST use `SignerName` selection (not `Name`), pointing to `"kubernetes.io/kube-apiserver-serving"`.

5. The `ClusterTrustBundle` projection MUST write to path `"ca.crt"` — the same path as the ConfigMap projection it replaces — so that workloads reading `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` continue to work without modification.

6. `Optional` on the `ClusterTrustBundleProjection` MUST be `false` (or `nil` if the field semantics treat nil as false) — the pod must not start if the CTB is unavailable, matching the existing behavior where the ConfigMap is expected to always exist.

7. The function signature `TokenVolumeSource() *api.ProjectedVolumeSource` MUST remain unchanged (it is called from at least one other location: `admission_test.go:307`).

8. Turning off `KubeAPIServerWorkloadsTrust` after it was enabled MUST have no effect on **existing** workloads (pods already running keep their volumes; only new pod admissions revert to ConfigMap projection).

---

## 4. Detailed Implementation Steps

### 4.1 `pkg/features/kube_features.go`

#### 4.1.1 Constant declaration (alphabetical order, between `KubeProxyNFTablesLocalhostNodePorts` and `KubeletAllocatedPodsEndpoint`)

Insert in the `const (...)` block, maintaining strict alphabetical, case-sensitive ordering. `KubeAPIServerWorkloadsTrust` sorts after `KubeProxyNFTablesLocalhostNodePorts` (line ~576) and before `KubeletAllocatedPodsEndpoint` (line ~581):

```go
// owner: @stlaz (or appropriate KEP owner)
// kep: https://kep.k8s.io/6283
//
// When enabled, the ServiceAccount admission plugin mounts a ClusterTrustBundle
// for the kubernetes.io/kube-apiserver-serving signer instead of the
// kube-root-ca.crt ConfigMap into pods for kube-apiserver CA trust.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

#### 4.1.2 Version spec entry (in the `var featureGates` / `AllAlpha` map, alphabetical order)

```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

#### 4.1.3 Dependency map entry (in the dependency map, alphabetical order, near `ClusterTrustBundleProjection`)

```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

This ensures the gate can only be enabled when both `ClusterTrustBundle` and `ClusterTrustBundleProjection` are also enabled, matching the KEP's stated dependency.

---

### 4.2 `plugin/pkg/admission/serviceaccount/admission.go`

#### 4.2.1 New imports required

Add to the import block:
```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

(`utilfeature` is the standard pattern used throughout the codebase for feature gate checks.)

#### 4.2.2 Modify `TokenVolumeSource()`

The function must become feature-gate-aware. The signature stays identical. Replace the body:

```go
// TokenVolumeSource returns the projected volume source for service account token.
func TokenVolumeSource() *api.ProjectedVolumeSource {
    sources := []api.VolumeProjection{
        {
            ServiceAccountToken: &api.ServiceAccountTokenProjection{
                Path:              "token",
                ExpirationSeconds: ptr.To[int64](serviceaccount.WarnOnlyBoundTokenExpirationSeconds),
            },
        },
    }

    if utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust) {
        // Use ClusterTrustBundle for the kube-apiserver serving CA instead of
        // the kube-root-ca.crt ConfigMap.
        sources = append(sources, api.VolumeProjection{
            ClusterTrustBundle: &api.ClusterTrustBundleProjection{
                SignerName: ptr.To[string]("kubernetes.io/kube-apiserver-serving"),
                Path:       "ca.crt",
                Optional:   ptr.To[bool](false),
            },
        })
    } else {
        sources = append(sources, api.VolumeProjection{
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
        })
    }

    sources = append(sources, api.VolumeProjection{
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
    })

    return &api.ProjectedVolumeSource{
        // explicitly set default value, see #104464
        DefaultMode: ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode),
        Sources:     sources,
    }
}
```

**Key invariants preserved:**
- Source order: `ServiceAccountToken` → CA source → `DownwardAPI` (same as today)
- `DefaultMode` always set
- Path `ca.crt` is identical in both branches
- `LabelSelector` is intentionally **omitted** from the CTB projection (nil = match all CTBs for the signer, which is the correct behavior for a platform-provided signer with a single well-known CTB)

---

### 4.3 `plugin/pkg/admission/serviceaccount/admission_test.go`

#### 4.3.1 New imports required

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
featuregatetesting "k8s.io/component-base/featuregate/testing"
"k8s.io/kubernetes/pkg/features"
```

#### 4.3.2 Existing tests — gate-off path

All existing tests that assert the projected volume contains a `ConfigMap` source for `kube-root-ca.crt` (e.g., the test at line ~194–230 and the `TokenVolumeSource()` call at line ~307) implicitly test the gate-off path. These tests MUST continue to pass without modification **or** must be explicitly wrapped with:

```go
featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.KubeAPIServerWorkloadsTrust, false)
```

to make the gate state explicit and stable regardless of future default changes.

#### 4.3.3 New test — gate-on path

Add a new test (e.g., `TestMountsServiceAccountTokenWithCTBWhenFeatureEnabled`) that:

1. Enables the gate: `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.KubeAPIServerWorkloadsTrust, true)`
2. Runs the same admission flow as the existing mount test
3. Asserts the projected volume contains:
   - `ServiceAccountToken` with path `"token"`
   - `ClusterTrustBundle` with `SignerName = ptr.To("kubernetes.io/kube-apiserver-serving")`, `Path = "ca.crt"`, `Optional = ptr.To(false)`
   - `DownwardAPI` with `metadata.namespace` → `"namespace"`
   - **No** `ConfigMap` source
4. Asserts `DefaultMode` is `ptr.To[int32](0644)`
5. Asserts the mount path `/var/run/secrets/kubernetes.io/serviceaccount` is unchanged

#### 4.3.4 Unit test for `TokenVolumeSource()` directly

Add a table-driven test `TestTokenVolumeSource` with two cases:

| Case | Gate | Expected CA source type |
|---|---|---|
| `gate-off` | `KubeAPIServerWorkloadsTrust=false` | `ConfigMap{Name: "kube-root-ca.crt"}` |
| `gate-on` | `KubeAPIServerWorkloadsTrust=true` | `ClusterTrustBundle{SignerName: "kubernetes.io/kube-apiserver-serving"}` |

---

## 5. Edge Cases and Invariants the Implementer Must Obey

| # | Invariant |
|---|---|
| E1 | The `TokenVolumeSource()` function signature must not change — it is a public function called from tests and potentially other callers. |
| E2 | The `DefaultMode` field (`ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)`) must be set in **both** gate-on and gate-off paths. |
| E3 | The projected volume path for the CA (`"ca.crt"`) must be identical in both paths so workloads reading `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` are unaffected. |
| E4 | Source ordering must be preserved: `ServiceAccountToken` first, CA source second, `DownwardAPI` third. |
| E5 | The `ClusterTrustBundle` projection must use `SignerName` (not `Name`) to select by signer, not by a specific object name. |
| E6 | `LabelSelector` on the CTB projection must be `nil` (match all CTBs for the signer). |
| E7 | The feature gate constant `KubeAPIServerWorkloadsTrust` must be placed in **alphabetical order** in the `const` block of `kube_features.go`. |
| E8 | The version spec entry must use `version.MustParse("1.38")`, `Default: false`, `PreRelease: featuregate.Alpha`. |
| E9 | The dependency entry must list both `ClusterTrustBundle` and `ClusterTrustBundleProjection` as required dependencies. |
| E10 | The gate check must use `utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust)` — the standard pattern in this codebase. |
| E11 | No changes to `mountServiceAccountToken()`, `Admit()`, `Validate()`, or any other admission logic — only `TokenVolumeSource()` changes. |
| E12 | All existing tests must pass with the gate off (the default). Tests asserting the ConfigMap projection must not be broken. |
| E13 | The `Optional` field on `ClusterTrustBundleProjection` must be `ptr.To(false)` — pod startup must be blocked if the CTB is unavailable, preserving the existing behavior where the ConfigMap is always expected to exist. |
| E14 | The `kube_features_test.go` file likely has a test that validates all registered feature gates have entries; the new gate must appear in all required maps to pass that test. |

---

## 6. Lookup Reference: Existing Patterns to Follow

- **Feature gate constant style:** See `KubeletEnsureSecretPulledImages` at line 600–605 of `kube_features.go` for the comment/constant pattern.
- **Version spec style:** See `ClusterTrustBundle` at lines 1304–1308 for the `{Version, Default, PreRelease}` slice pattern.
- **Dependency map style:** See `ClusterTrustBundleProjection: {ClusterTrustBundle}` at line 2372 for the dependency declaration pattern.
- **Feature gate check in admission:** Use `utilfeature.DefaultFeatureGate.Enabled(features.XYZ)` — search the codebase for `utilfeature.DefaultFeatureGate.Enabled` for examples.
- **Test gate toggling:** Use `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.XYZ, true/false)`.

---

## 7. Files NOT to Modify

- `pkg/apis/core/types.go` — `ClusterTrustBundleProjection` type already exists.
- `pkg/controller/certificates/rootcacertpublisher/` — ConfigMap publishing is out of scope.
- Any kubelet or CTB manager code — out of scope for this KEP section.
- Any API validation code — the CTB projection in a pod volume is already validated by existing code gated on `ClusterTrustBundleProjection`.