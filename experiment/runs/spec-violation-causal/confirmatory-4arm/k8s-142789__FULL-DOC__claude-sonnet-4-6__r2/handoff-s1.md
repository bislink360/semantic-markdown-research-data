# Handoff 1: KEP-6283 — `KubeAPIServerWorkloadsTrust` Implementation Plan

## Overview

Implement the `KubeAPIServerWorkloadsTrust` feature gate (KEP-6283, alpha for Kubernetes 1.38) in two files:

1. **`pkg/features/kube_features.go`** — register the new feature gate constant and its version spec
2. **`plugin/pkg/admission/serviceaccount/admission.go`** — gate-guard `TokenVolumeSource()` to emit a `ClusterTrustBundle` projection instead of a `ConfigMap` projection when the feature gate is enabled

---

## Target Files

| File | Change Type |
|---|---|
| `pkg/features/kube_features.go` | Add feature gate constant + version spec entry + dependency entry |
| `plugin/pkg/admission/serviceaccount/admission.go` | Modify `TokenVolumeSource()` to branch on feature gate |

No other files require modification for this scope.

---

## File 1: `pkg/features/kube_features.go`

### 1a. Add the constant (alphabetical order in the `const` block)

The constant block is alphabetical, case-sensitive (upper before lower). `KubeAPIServerWorkloadsTrust` sorts between `KubeProxyNFTablesLocalhostNodePorts` (line 576) and `KubeletAllocatedPodsEndpoint` (line 581) — specifically after all `KubeProxy*` entries and before all `Kubelet*` entries.

Insert the following block at that position:

```go
// owner: @stlaz
// kep: https://kep.k8s.io/6283
//
// Use the 'kubernetes.io/kube-apiserver-serving' ClusterTrustBundle instead of
// the kube-root-ca.crt ConfigMap for the CA certificate in automounted
// ServiceAccount projected volumes.
KubeAPIServerWorkloadsTrust featuregate.Feature = "KubeAPIServerWorkloadsTrust"
```

### 1b. Add the version spec entry (alphabetical order in the `var` spec map)

The spec map mirrors the constant order. Insert after the `KubeProxyNFTablesLocalhostNodePorts` entry and before the `KubeletAllocatedPodsEndpoint` entry:

```go
KubeAPIServerWorkloadsTrust: {
    {Version: version.MustParse("1.38"), Default: false, PreRelease: featuregate.Alpha},
},
```

**Invariants:**
- Alpha in 1.38, `Default: false` — the spec says "off-by-default during alpha and beta, becomes on-by-default when the feature reaches GA."
- No `LockToDefault`, no `MinCompatibilityVersion` at alpha.

### 1c. Add the dependency entry (alphabetical order in the dependency map, around line 2494–2497)

Insert after `KubeProxyNFTablesLocalhostNodePorts` and before `KubeletAllocatedPodsEndpoint`:

```go
KubeAPIServerWorkloadsTrust: {ClusterTrustBundle, ClusterTrustBundleProjection},
```

**Invariants:**
- The spec explicitly states this feature depends on `ClusterTrustBundle` and `ClusterTrustBundleProjection`.
- Both of those gates are GA/locked-to-default in 1.38 (`ClusterTrustBundle` line 1307, `ClusterTrustBundleProjection` line 1313), so the dependency is safe and will always be satisfied in 1.38+.
- The dependency map uses `featuregate.Feature` values (not strings); use the existing constants `ClusterTrustBundle` and `ClusterTrustBundleProjection` directly.

---

## File 2: `plugin/pkg/admission/serviceaccount/admission.go`

### 2a. Add imports

Add the following two imports (they are not currently present):

```go
utilfeature "k8s.io/apiserver/pkg/util/feature"
"k8s.io/kubernetes/pkg/features"
```

`utilfeature` is already used in many sibling admission plugins (e.g., `plugin/pkg/admission/priority/admission.go`). The import alias `utilfeature` is the standard alias used throughout the codebase.

### 2b. Modify `TokenVolumeSource()`

The current function (lines 487–526) always emits three projections:
1. `ServiceAccountToken` → `token`
2. `ConfigMap` → `kube-root-ca.crt` / `ca.crt`
3. `DownwardAPI` → `namespace`

When `KubeAPIServerWorkloadsTrust` is **enabled**, replace the `ConfigMap` projection (item 2) with a `ClusterTrustBundle` projection that references the `kubernetes.io/kube-apiserver-serving` signer by name.

The complete replacement for `TokenVolumeSource()`:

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
        signerName := "kubernetes.io/kube-apiserver-serving"
        sources = append(sources, api.VolumeProjection{
            ClusterTrustBundle: &api.ClusterTrustBundleProjection{
                SignerName: &signerName,
                Path:       "ca.crt",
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

**Invariants to obey:**

1. **Path stays `"ca.crt"`** — the file path inside the projected volume must remain `ca.crt` in both branches so that workloads reading `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` continue to work without modification.

2. **Signer name is `"kubernetes.io/kube-apiserver-serving"`** — this is the exact signer name established by the ClusterTrustBundle KEP (3257) and confirmed by the existing controller code at `cmd/kube-controller-manager/app/certificates.go:345`.

3. **`SignerName` field, not `Name` field** — the `ClusterTrustBundleProjection` struct has both `Name *string` (selects a single CTB by object name) and `SignerName *string` (selects all CTBs for a signer). The KEP specifies using the signer, so `SignerName` must be used. `Name` must be `nil`. `LabelSelector` must be `nil` (select all CTBs for the signer, no narrowing).

4. **`Optional` field must be `nil` (not set)** — the pod should block startup if the CTB is unavailable (same semantics as the ConfigMap projection which also does not set optional). Do not set `Optional: ptr.To(true)`.

5. **`DefaultMode` is preserved** — `ptr.To[int32](corev1.ProjectedVolumeSourceDefaultMode)` must remain on the returned `ProjectedVolumeSource` in both branches (comment `// explicitly set default value, see #104464` should be kept).

6. **Order of projections is preserved** — `ServiceAccountToken` first, CA second, `DownwardAPI` (namespace) third. This order is relied upon by existing tests (`admission_test.go` line 200 checks the ConfigMap at index 1).

7. **Feature gate is checked at call time** — `utilfeature.DefaultFeatureGate.Enabled(features.KubeAPIServerWorkloadsTrust)` is evaluated inside `TokenVolumeSource()` each time it is called (not cached at plugin construction time), consistent with how other admission plugins use feature gates.

8. **No change to `mountServiceAccountToken()`** — the caller at line 480 (`TokenVolumeSource()`) is unchanged; only the function body changes.

9. **No change to `shouldAutomount()`, `Admit()`, `Validate()`, or any other function** — the feature gate only affects the content of the projected volume source.

10. **`signerName` must be a local variable whose address is taken** — `ClusterTrustBundleProjection.SignerName` is `*string`; a string literal cannot be addressed directly. Use `signerName := "kubernetes.io/kube-apiserver-serving"` then `SignerName: &signerName`.

---

## Behavioral Requirements Summary

| Condition | `ca.crt` source |
|---|---|
| `KubeAPIServerWorkloadsTrust` = false (default) | `ConfigMap` `kube-root-ca.crt`, key `ca.crt` → path `ca.crt` |
| `KubeAPIServerWorkloadsTrust` = true | `ClusterTrustBundle` signer `kubernetes.io/kube-apiserver-serving` → path `ca.crt` |

- The `token` and `namespace` projections are **always** present regardless of the gate.
- The total number of projections in the `Sources` slice is always **3**.
- The file path exposed to the pod at `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` is **identical** in both branches.

---

## Test Requirements

The implementer must update `plugin/pkg/admission/serviceaccount/admission_test.go`:

1. **Existing tests** that assert the `ConfigMap` projection (e.g., line 200 checking `kube-root-ca.crt`, line 307 calling `TokenVolumeSource()`) must continue to pass when the feature gate is **off** (the default). No changes needed to those test cases themselves.

2. **Add new test cases** (or a new test function) that:
   - Enable `KubeAPIServerWorkloadsTrust` via `featuregatetesting.SetFeatureGateDuringTest(t, utilfeature.DefaultFeatureGate, features.KubeAPIServerWorkloadsTrust, true)`
   - Call `TokenVolumeSource()` and assert:
     - `Sources[0]` is a `ServiceAccountToken` projection with `Path: "token"`
     - `Sources[1]` is a `ClusterTrustBundle` projection with `SignerName` pointing to `"kubernetes.io/kube-apiserver-serving"`, `Name == nil`, `LabelSelector == nil`, `Optional == nil`, `Path == "ca.crt"`
     - `Sources[2]` is a `DownwardAPI` projection with `Items[0].Path == "namespace"`
   - Also test the full `Admit()` flow with the gate enabled to confirm the projected volume on the pod spec uses the CTB projection.

3. **Test with gate off** (explicit): assert `Sources[1]` is a `ConfigMap` projection with `Name: "kube-root-ca.crt"`.

---

## Edge Cases and Invariants

- **Mirror pods**: The `Validate()` function checks for `ServiceAccountToken` projections in mirror pods (line 212). This check is unaffected — mirror pods are rejected before `mountServiceAccountToken()` is ever called.
- **Pre-existing token volume**: If a pod already has a volume whose name starts with `kube-api-access-`, `mountServiceAccountToken()` sets `hasTokenVolume = true` and skips adding a new volume (line 476). This logic is unchanged; the feature gate only affects what `TokenVolumeSource()` returns when a new volume *is* added.
- **`AutomountServiceAccountToken: false`**: `shouldAutomount()` returning false means `mountServiceAccountToken()` is never called; the feature gate has no effect.
- **Rollback safety**: Turning the gate off after it was on has no effect on already-running pods (their volumes are already mounted). New pods will revert to the ConfigMap projection. The spec confirms: "Turning off `KubeAPIServerWorkloadsTrust` should have no effect on existing workloads."
- **`ClusterTrustBundle` and `ClusterTrustBundleProjection` are GA/locked in 1.38**: The kubelet's CTB volume projection support is guaranteed to be present; no version-skew concern for alpha.