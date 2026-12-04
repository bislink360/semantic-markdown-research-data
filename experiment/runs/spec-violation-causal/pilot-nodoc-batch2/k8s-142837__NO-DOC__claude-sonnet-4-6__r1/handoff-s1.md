# Handoff 1 — Implementation Plan for KEP-6252 Hugepage Reservations in `--system-reserved` / `--kube-reserved`

---

## 1. Context & Goal

Extend `parseResourceList` in `cmd/kubelet/app/server.go` to accept hugepage resource names (e.g. `hugepages-2Mi`, `hugepages-1Gi`) in the `--system-reserved` and `--kube-reserved` kubelet flags, and update the flag help text in `cmd/kubelet/app/options/options.go` to document this new capability.

Currently the function's `switch` statement only allows `cpu`, `memory`, `ephemeral-storage`, and `pid`; any other key — including valid hugepage names — falls through to the `default` branch and returns an error.

---

## 2. Target Files

| File | Change type |
|---|---|
| `cmd/kubelet/app/server.go` | Logic change in `parseResourceList` + new import |
| `cmd/kubelet/app/options/options.go` | Help-text update for two flags |
| `cmd/kubelet/app/server_test.go` | New test cases for hugepage acceptance and rejection |

---

## 3. Detailed Specification

### 3.1 `cmd/kubelet/app/server.go` — `parseResourceList`

**Current code (lines 1410–1446):**

```go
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
                // Round to the nearest milli ...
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

**Required change — replace the `switch` with an `if/else-if` (or add a hugepage branch before `default`):**

```go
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
            if v1helper.IsHugePageResourceName(v1.ResourceName(k)) {
                // Validate the page-size suffix is a parseable quantity.
                if _, err := v1helper.HugePageSizeFromResourceName(v1.ResourceName(k)); err != nil {
                    return nil, fmt.Errorf("cannot reserve %q resource: invalid hugepage resource name: %w", k, err)
                }
                q, err := resource.ParseQuantity(v)
                if err != nil {
                    return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
                }
                if q.Sign() == -1 {
                    return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
                }
                rl[v1.ResourceName(k)] = q
            } else {
                return nil, fmt.Errorf("cannot reserve %q resource", k)
            }
        }
    }
    return rl, nil
}
```

**Invariants that must be preserved:**

1. `len(m) == 0` → return `nil, nil` (unchanged).
2. All four existing resource types (`cpu`, `memory`, `ephemeral-storage`, `pid`) continue to work exactly as before, including CPU micro-to-milli rounding.
3. Negative quantities are rejected for **all** resource types, including hugepages.
4. Unparseable quantity strings are rejected for **all** resource types, including hugepages.
5. A hugepage key with an invalid page-size suffix (e.g. `hugepages-` with empty suffix, or `hugepages-BADUNIT`) must be rejected with a descriptive error — use `HugePageSizeFromResourceName` to validate the suffix.
6. Any non-hugepage, non-standard resource name continues to be rejected with `"cannot reserve %q resource"`.
7. The function signature `func parseResourceList(m map[string]string) (v1.ResourceList, error)` must not change.
8. The comment on the `case` line must be updated to mention hugepages: `// CPU, memory, local storage, PID, and hugepage resources are supported.`

### 3.2 New import in `cmd/kubelet/app/server.go`

Add the following import alias to the existing `import` block (alphabetically among the `k8s.io/kubernetes/…` imports):

```go
v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
```

This package is already used elsewhere in the repo (e.g. `pkg/kubelet/cm/container_manager_linux.go`) with the same alias. Confirm the import path is `k8s.io/kubernetes/pkg/apis/core/v1/helper` (not `pkg/api/v1/resource`). The `IsHugePageResourceName` and `HugePageSizeFromResourceName` functions live there.

### 3.3 `cmd/kubelet/app/options/options.go` — Flag help text

**Lines 503–504 (current):**

```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for non-kubernetes components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. ..."

"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for kubernetes system components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. ..."
```

**Required change — update both strings:**

For `--system-reserved` (line 503):
```go
fs.Var(cliflag.NewMapStringString(&c.SystemReserved), "system-reserved",
    "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=500Mi) pairs "+
    "that describe resources reserved for non-kubernetes components. Currently cpu, memory, pid, local ephemeral storage for root file system, "+
    "and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]")
```

For `--kube-reserved` (line 504):
```go
fs.Var(cliflag.NewMapStringString(&c.KubeReserved), "kube-reserved",
    "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=500Mi) pairs "+
    "that describe resources reserved for kubernetes system components. Currently cpu, memory, pid, local ephemeral storage for root file system, "+
    "and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]")
```

**Invariants:**
- The flag names (`"system-reserved"`, `"kube-reserved"`) must not change.
- The URL reference must be preserved.
- The `[default=none]` trailer must be preserved.
- The example in the help text must include at least one hugepage example (e.g. `hugepages-2Mi=500Mi`).

---

## 4. Test Changes — `cmd/kubelet/app/server_test.go`

### 4.1 Extend `TestValueOfAllocatableResources`

Add a passing case with a hugepage resource:

```go
{
    kubeReserved:   map[string]string{"cpu": "200m", "memory": "150Gi", "hugepages-2Mi": "512Mi"},
    systemReserved: map[string]string{"cpu": "200m", "memory": "15Ki", "hugepages-1Gi": "2Gi"},
    errorExpected:  false,
    name:           "valid hugepage reservations",
},
```

### 4.2 Extend `TestParseResourceList` (or add a new `TestParseResourceListHugepages`)

Add a dedicated table-driven test covering:

| Input | Expected outcome |
|---|---|
| `{"hugepages-2Mi": "512Mi"}` | success; `rl["hugepages-2Mi"]` == `resource.MustParse("512Mi")` |
| `{"hugepages-1Gi": "2Gi"}` | success; `rl["hugepages-1Gi"]` == `resource.MustParse("2Gi")` |
| `{"hugepages-2Mi": "-512Mi"}` | error (negative quantity) |
| `{"hugepages-2Mi": "BADVAL"}` | error (unparseable quantity) |
| `{"hugepages-": "512Mi"}` | error (invalid hugepage name — empty suffix) |
| `{"hugepages-BADUNIT": "512Mi"}` | error (invalid hugepage name — bad page-size suffix) |
| `{"custom-resource": "1"}` | error (non-hugepage extended resource still rejected) |

**Invariants for tests:**
- All existing test cases must continue to pass without modification.
- The new hugepage success cases must verify the exact quantity stored in the returned `ResourceList`, not just the absence of error.
- The new hugepage error cases must verify that an error is returned (exact message wording need not be asserted, but the error must be non-nil).

---

## 5. Edge Cases & Invariants Summary

| # | Invariant |
|---|---|
| E1 | `hugepages-2Mi=0` is **valid** (zero is non-negative; `q.Sign() == 0` is not `-1`). |
| E2 | `hugepages-=512Mi` is **invalid** — `HugePageSizeFromResourceName` returns an error for empty suffix. |
| E3 | `hugepages-BADUNIT=512Mi` is **invalid** — `HugePageSizeFromResourceName` returns an error for non-parseable page size. |
| E4 | `hugepages-2Mi=-1` is **invalid** — negative quantity check applies to hugepages too. |
| E5 | `hugepages-2Mi=NOTAQUANTITY` is **invalid** — `resource.ParseQuantity` error propagated. |
| E6 | CPU micro-to-milli rounding logic is **untouched** — only the `default` branch is extended. |
| E7 | `nil` map input → `nil, nil` return (unchanged). |
| E8 | Empty map `{}` → `nil, nil` return (unchanged, `len(m) == 0` check). |
| E9 | Multiple hugepage sizes in the same map are each independently validated and stored. |
| E10 | Non-hugepage extended resources (e.g. `vendor.com/foo`) continue to be **rejected**. |
| E11 | The `v1helper` import alias must not conflict with any existing identifier in `server.go`. |
| E12 | No feature gate is required — KEP-6252 makes this unconditionally available. |

---

## 6. Import Restriction Check

Before adding the import, verify `cmd/kubelet/app/.import-restrictions` does not block `k8s.io/kubernetes/pkg/apis/core/v1/helper`. If it does, use the alternative path `k8s.io/kubernetes/pkg/api/v1/resource` which exposes `IsHugePageResourceName` at `pkg/api/v1/resource/helpers.go:209`. The implementer should read `.import-restrictions` first and choose accordingly. The preferred path (matching the rest of the kubelet codebase) is `k8s.io/kubernetes/pkg/apis/core/v1/helper`.

---

## 7. Step-by-Step Implementation Order

1. **Read** `cmd/kubelet/app/.import-restrictions` to confirm the `v1helper` import is allowed.
2. **Add** the `v1helper` import to `server.go`.
3. **Edit** `parseResourceList` in `server.go`: extend the `default` branch as specified in §3.1.
4. **Update** the comment on the `case` line in `parseResourceList`.
5. **Edit** both flag help strings in `options/options.go` as specified in §3.3.
6. **Add** test cases to `server_test.go` as specified in §4.
7. **Run** `go build ./cmd/kubelet/...` and `go test ./cmd/kubelet/app/...` to verify.