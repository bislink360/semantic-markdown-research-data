# Handoff 1 — Implementation Plan: KEP-6252 Hugepages Reservation in `--system-reserved` / `--kube-reserved`

---

## 1. Overview

Extend `parseResourceList()` in `cmd/kubelet/app/server.go` to accept `hugepages-<size>` resource keys (e.g. `hugepages-2Mi=512Mi`) in addition to the four already-accepted types (`cpu`, `memory`, `ephemeral-storage`, `pid`). Update the flag help text in `cmd/kubelet/app/options/options.go` to document the new accepted resource type. Add unit tests in `cmd/kubelet/app/server_test.go`.

**No feature gate is used.** The flags themselves are the opt-in mechanism.

---

## 2. Target Files

| File | Change type |
|---|---|
| `cmd/kubelet/app/server.go` | Modify `parseResourceList()` + add import |
| `cmd/kubelet/app/options/options.go` | Update help text for `--system-reserved` and `--kube-reserved` |
| `cmd/kubelet/app/server_test.go` | Add new test cases |

---

## 3. Detailed Change Specifications

### 3.1 `cmd/kubelet/app/server.go` — `parseResourceList()`

#### 3.1.1 New import

Add the v1 helper package import. The correct package used throughout the kubelet codebase (e.g. `pkg/kubelet/cm/helpers_linux.go`, `container_manager_linux.go`) is:

```go
v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
```

This package is already transitively available in `cmd/kubelet/app` (no import-restriction violation — the `.import-restrictions` file only restricts `github.com/google/cadvisor` to the `lib` sub-path; it places no restriction on internal `k8s.io/kubernetes/pkg` packages).

`IsHugePageResourceValueDivisible` lives only in `pkg/apis/core/helper` (the internal-types package), **not** in `pkg/apis/core/v1/helper`. The divisibility check must therefore use the internal helper. However, to avoid pulling in the internal-types package just for one function, the implementer should **inline the divisibility check** using `v1helper.HugePageSizeFromResourceName` (which is available in `pkg/apis/core/v1/helper`) and standard `resource.Quantity` arithmetic — or alternatively import `pkg/apis/core/helper` under an alias. See §3.1.3 for the exact approach.

#### 3.1.2 Current code (lines 1410–1446)

```go
// parseResourceList parses the given configuration map into an API
// ResourceList or returns an error.
func parseResourceList(m map[string]string) (v1.ResourceList, error) {
    if len(m) == 0 {
        return nil, nil
    }
    rl := make(v1.ResourceList)
    for k, v := range m {
        switch v1.ResourceName(k) {
        // CPU, memory, local storage, and PID resources are supported.
        case v1.ResourceCPU, v1.ResourceMemory, v1.ResourceEphemeralStorage, pidlimit.PIDs:
            q, err := resource.ParseQuantity(v)
            if err != nil {
                return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
            }
            if q.Sign() == -1 {
                return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
            }
            if v1.ResourceName(k) == v1.ResourceCPU {
                // Round to the nearest milli while micro-cores fit an int64 ...
                if micro, ok := q.AsScaledInt64(resource.Micro); ok {
                    milli := micro / 1000
                    if micro%1000 >= 500 {
                        milli++
                    }
                    q.SetMilli(milli)
                }
            }
            rl[v1.ResourceName(k)] = q
        default:
            return nil, fmt.Errorf("cannot reserve %q resource", k)
        }
    }
    return rl, nil
}
```

#### 3.1.3 Required new code structure

Replace the `switch` with a `switch` + an `else-if` branch for hugepages. The logic must be:

```
for k, v := range m {
    rName := v1.ResourceName(k)
    switch rName {
    case v1.ResourceCPU, v1.ResourceMemory, v1.ResourceEphemeralStorage, pidlimit.PIDs:
        // existing logic unchanged
    default:
        if v1helper.IsHugePageResourceName(rName) {
            // hugepages branch
        } else {
            return nil, fmt.Errorf("cannot reserve %q resource", k)
        }
    }
}
```

**Hugepages branch — exact invariants (from KEP §Flag Parsing):**

1. **Parse the quantity** with `resource.ParseQuantity(v)`. On error → `fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)`.
2. **Reject negative quantities**: if `q.Sign() == -1` → `fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)`.
3. **Divisibility check**: the quantity must be an integer multiple of the hugepage size. Use `v1helper.HugePageSizeFromResourceName(rName)` to get the page size, then verify `q` is divisible. The KEP states: *"Hugepage quantities should be divisible by the page size, matching pod admission (`IsHugePageResourceValueDivisible`). Non-divisible values should be rejected at parse time."*

   The divisibility check logic (mirroring `pkg/apis/core/helper.IsHugePageResourceValueDivisible`):
   ```go
   pageSize, err := v1helper.HugePageSizeFromResourceName(rName)
   if err != nil {
       return nil, fmt.Errorf("invalid hugepage resource name %q: %w", k, err)
   }
   // pageSize must be a positive whole number of bytes
   milliSize, ok := pageSize.AsMilliInt64()
   if pageSize.Sign() <= 0 || !ok || milliSize%1000 != 0 {
       return nil, fmt.Errorf("invalid hugepage size for resource %q", k)
   }
   sizeBytes := milliSize / 1000
   valueBytes, ok := q.AsScaledInt64(0)
   if !ok || valueBytes%sizeBytes != 0 {
       return nil, fmt.Errorf("hugepage resource %q value %q is not divisible by page size %v", k, v, pageSize.String())
   }
   ```
4. **Store in ResourceList**: `rl[rName] = q`.

**No CPU-style rounding is applied to hugepages.** Hugepages are byte quantities; the divisibility check already ensures alignment.

**Zero is a valid quantity** (Sign() == 0 is not -1, so it passes the negativity check). A zero reservation is a no-op but must not be rejected.

#### 3.1.4 Updated comment

Update the comment above the `switch` from:
```go
// CPU, memory, local storage, and PID resources are supported.
```
to:
```go
// CPU, memory, local storage, PID, and hugepages resources are supported.
```

---

### 3.2 `cmd/kubelet/app/options/options.go` — Flag help text (lines 503–504)

**Current text (line 503):**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for non-kubernetes components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

**Required new text:**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for non-kubernetes components. Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

**Current text (line 504):**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for kubernetes system components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

**Required new text:**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for kubernetes system components. Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

Key changes per flag:
- Add `hugepages-2Mi=512Mi` to the example string.
- Change "Currently only cpu, memory, pid and local ephemeral storage for root file system are supported" → "Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported" (drop "only", add "and hugepages").

---

### 3.3 `cmd/kubelet/app/server_test.go` — New unit tests

Add a new test function `TestParseResourceListHugepages` (or extend `TestParseResourceList` / `TestValueOfAllocatableResources`). The following cases **must** be covered:

#### Valid cases (must succeed, no error):

| Input | Assertion |
|---|---|
| `{"hugepages-2Mi": "512Mi"}` | Parses OK; `rl["hugepages-2Mi"]` == `resource.MustParse("512Mi")` |
| `{"hugepages-1Gi": "2Gi"}` | Parses OK; `rl["hugepages-1Gi"]` == `resource.MustParse("2Gi")` |
| `{"hugepages-2Mi": "0"}` | Parses OK; zero quantity is valid |
| `{"cpu": "200m", "memory": "500Mi", "hugepages-2Mi": "512Mi"}` | Mixed map parses OK |
| `{"hugepages-2Mi": "2Mi"}` | Exactly one page — valid |

#### Invalid cases (must return non-nil error):

| Input | Reason |
|---|---|
| `{"hugepages-2Mi": "-512Mi"}` | Negative quantity |
| `{"hugepages-2Mi": "513Mi"}` | Not divisible by 2Mi (513 is not a multiple of 2) |
| `{"hugepages-2Mi": "1Ki"}` | 1024 bytes is not divisible by 2Mi (2097152 bytes) |
| `{"hugepages-2Mi": "notanumber"}` | Unparseable quantity |
| `{"hugepages-badsize": "512Mi"}` | Invalid hugepage size suffix (cannot parse page size from resource name) |
| `{"network": "1G"}` | Unknown resource type — existing behavior preserved |

#### Existing tests must continue to pass unchanged:
- `TestValueOfAllocatableResources`
- `TestParseResourceList` (CPU rounding)
- `TestParseResourceListCPUOverflowsMicro`

---

## 4. Import Changes in `server.go`

Add to the import block (in the `k8s.io/kubernetes/pkg/...` group):

```go
v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
```

This is the same alias and package used by `pkg/kubelet/cm/helpers_linux.go`, `container_manager_linux.go`, etc. It provides `IsHugePageResourceName` and `HugePageSizeFromResourceName` operating on `v1.ResourceName` (not the internal `core.ResourceName`), which is what `parseResourceList` already uses.

---

## 5. Invariants the Implementer Must Obey

### Behavioral invariants (from KEP):

1. **No feature gate.** The change is unconditional. Any `hugepages-<size>` key in the flag map is now accepted; any other unknown key still returns `"cannot reserve %q resource"`.

2. **Divisibility is mandatory at parse time.** A quantity that is not an integer multiple of the hugepage page size must be rejected with an error during `parseResourceList`, not silently rounded.

3. **Negative quantities are rejected.** Same rule as existing resources.

4. **Zero is accepted.** `q.Sign() == 0` is not negative; a zero hugepage reservation is valid (no-op).

5. **Existing resource types are unaffected.** The `cpu`, `memory`, `ephemeral-storage`, `pid` branches and all their existing logic (including CPU micro-rounding) must remain byte-for-byte identical.

6. **The `default` error path is preserved.** Any resource name that is neither one of the four known types nor a hugepage name must still return `fmt.Errorf("cannot reserve %q resource", k)`.

7. **Both flags share the same parser.** `parseResourceList` is called for both `s.KubeReserved` (line 885) and `s.SystemReserved` (line 889). No per-flag logic is needed; the function is flag-agnostic.

8. **No cross-validation between the two flags.** `parseResourceList` validates each flag independently. Combined validation against node capacity is handled downstream by `validateNodeAllocatable()` — no changes needed there.

9. **Downstream paths require no changes.** `GetNodeAllocatableReservation()`, `GetNodeAllocatableAbsolute()`, `getCgroupConfigInternal()` (which already calls `HugePageLimits(rl)` unconditionally) all flow correctly once hugepages appear in the parsed `ResourceList`. The implementer must not touch those files.

10. **QoS cgroup manager** (`UpdateCgroups`) is **out of scope** for this session. The KEP describes a fix there (apply `GetNodeAllocatableAbsolute()` hugepage limits on the Guaranteed/kubepods tier), but that is a separate, larger change. This handoff covers only `parseResourceList` and the flag help text.

### Code-quality invariants:

11. **Error message format consistency.** Use the same `fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)` pattern for parse errors, and `fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)` for negativity errors — matching the existing resource branches exactly.

12. **Import restrictions.** The `.import-restrictions` file for `cmd/kubelet/app` only restricts `github.com/google/cadvisor` to the `lib` sub-path. Importing `k8s.io/kubernetes/pkg/apis/core/v1/helper` is permitted.

13. **Use `v1.ResourceName(k)` consistently.** The key `k` is a `string`; cast to `v1.ResourceName` before passing to `v1helper.IsHugePageResourceName` and `v1helper.HugePageSizeFromResourceName`.

14. **Do not import `pkg/apis/core/helper`** (the internal-types variant). That package operates on `core.ResourceName` (internal type), not `v1.ResourceName`. The `v1/helper` package is the correct one for this file.

---

## 6. Precise Code