# Handoff 1 — Implementation Plan: KEP-6252 Hugepages Reservation in `parseResourceList`

## Overview

Extend `parseResourceList` in `cmd/kubelet/app/server.go` to accept `hugepages-<size>` resource keys in `--system-reserved` and `--kube-reserved`, and update the flag help text in `cmd/kubelet/app/options/options.go`. No other files require changes for this scoped task.

---

## Target Files

| File | Change |
|---|---|
| `cmd/kubelet/app/server.go` | Extend `parseResourceList()` — add hugepage branch |
| `cmd/kubelet/app/options/options.go` | Update help text for `--system-reserved` and `--kube-reserved` flags |
| `cmd/kubelet/app/server_test.go` | Add unit tests for hugepage parsing (valid, non-divisible, unknown key) |

---

## Exact Current State

### `parseResourceList` (server.go lines 1410–1446)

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
                // ... milli rounding logic ...
            }
            rl[v1.ResourceName(k)] = q
        default:
            return nil, fmt.Errorf("cannot reserve %q resource", k)
        }
    }
    return rl, nil
}
```

### Flag help text (options.go lines 503–504)

```
"system-reserved": "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for non-kubernetes components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. ..."
"kube-reserved":   "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for kubernetes system components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. ..."
```

---

## Required Import

Add to `cmd/kubelet/app/server.go` imports:

```go
v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
```

This package is already used throughout `pkg/kubelet/cm/` (e.g., `container_manager_linux.go`, `helpers_linux.go`) and provides:
- `v1helper.IsHugePageResourceName(name v1.ResourceName) bool` — checks `strings.HasPrefix(string(name), v1.ResourceHugePagesPrefix)`
- `v1helper.HugePageSizeFromResourceName(name v1.ResourceName) (resource.Quantity, error)` — parses the page size from the resource name suffix
- `v1helper.IsHugePageResourceValueDivisible` is in `pkg/apis/core/helper` (internal types); the v1 equivalent divisibility check must be done manually (see below)

> **Note on divisibility:** `IsHugePageResourceValueDivisible` lives in `pkg/apis/core/helper` (uses `core.ResourceName`, internal types). The `v1helper` package (`pkg/apis/core/v1/helper`) does **not** expose a `IsHugePageResourceValueDivisible` function. The implementer must perform divisibility inline using `v1helper.HugePageSizeFromResourceName` to get the page size, then check `quantity % pageSize == 0` using `resource.Quantity` arithmetic. Concretely:
> 1. Call `v1helper.HugePageSizeFromResourceName(v1.ResourceName(k))` → `pageSize, err`
> 2. Get `pageSizeBytes` via `pageSize.Value()` (returns `int64`)
> 3. Get `quantityBytes` via `q.Value()` (returns `int64`)
> 4. Reject if `pageSizeBytes <= 0` or `quantityBytes % pageSizeBytes != 0`

---

## Precise Implementation

### 1. `cmd/kubelet/app/server.go` — `parseResourceList`

Replace the `switch` block. The new `default` branch becomes a hugepage check; unknown resources still fall through to the error. The restructured function:

```go
func parseResourceList(m map[string]string) (v1.ResourceList, error) {
    if len(m) == 0 {
        return nil, nil
    }
    rl := make(v1.ResourceList)
    for k, v := range m {
        switch v1.ResourceName(k) {
        case v1.ResourceCPU, v1.ResourceMemory, v1.ResourceEphemeralStorage, pidlimit.PIDs:
            q, err := resource.ParseQuantity(v)
            if err != nil {
                return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
            }
            if q.Sign() == -1 {
                return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
            }
            if v1.ResourceName(k) == v1.ResourceCPU {
                // existing milli-rounding logic — DO NOT CHANGE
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
                q, err := resource.ParseQuantity(v)
                if err != nil {
                    return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
                }
                if q.Sign() == -1 {
                    return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
                }
                pageSize, err := v1helper.HugePageSizeFromResourceName(v1.ResourceName(k))
                if err != nil {
                    return nil, fmt.Errorf("invalid hugepage resource name %q: %w", k, err)
                }
                pageSizeVal := pageSize.Value()
                if pageSizeVal <= 0 {
                    return nil, fmt.Errorf("invalid hugepage size for resource %q", k)
                }
                if q.Value()%pageSizeVal != 0 {
                    return nil, fmt.Errorf("hugepage quantity %q for resource %q is not divisible by page size %s", v, k, pageSize.String())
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

**Key invariants preserved:**
- Empty map → `nil, nil` (unchanged)
- Negative quantities → error (applied to hugepages too)
- CPU milli-rounding logic is completely untouched
- Unknown non-hugepage keys still return `"cannot reserve %q resource"` error
- No feature gate — the `if v1helper.IsHugePageResourceName(...)` check is always active

### 2. `cmd/kubelet/app/options/options.go` — Flag Help Text

Update lines 503–504. Add `hugepages-<size>` to the example and the "supported" list for **both** flags:

**`--system-reserved`** (line 503), replace the string value with:
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for non-kubernetes components. Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

**`--kube-reserved`** (line 504), replace the string value with:
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for kubernetes system components. Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

---

## Unit Tests to Add (`cmd/kubelet/app/server_test.go`)

Add new test cases to `TestValueOfAllocatableResources` and a new dedicated `TestParseResourceListHugepages` function. The test file already imports `v1 "k8s.io/api/core/v1"` and `"k8s.io/apimachinery/pkg/api/resource"`.

### New cases for `TestValueOfAllocatableResources`

```go
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "512Mi"},
    systemReserved: map[string]string{"hugepages-2Mi": "256Mi"},
    errorExpected:  false,
    name:           "valid hugepages-2Mi reservation",
},
{
    kubeReserved:   map[string]string{"hugepages-1Gi": "2Gi"},
    systemReserved: map[string]string{"hugepages-1Gi": "1Gi"},
    errorExpected:  false,
    name:           "valid hugepages-1Gi reservation",
},
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "3Mi"},  // 3Mi not divisible by 2Mi
    systemReserved: map[string]string{},
    errorExpected:  true,
    name:           "hugepages quantity not divisible by page size",
},
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "-2Mi"},
    systemReserved: map[string]string{},
    errorExpected:  true,
    name:           "negative hugepages quantity",
},
{
    kubeReserved:   map[string]string{"extended-resource.example.com/foo": "1"},
    systemReserved: map[string]string{},
    errorExpected:  true,
    name:           "unknown extended resource still rejected",
},
```

### New dedicated test function

```go
func TestParseResourceListHugepages(t *testing.T) {
    testCases := []struct {
        name        string
        input       map[string]string
        expectError bool
        expectKey   v1.ResourceName
        expectVal   string
    }{
        {
            name:        "hugepages-2Mi divisible quantity accepted",
            input:       map[string]string{"hugepages-2Mi": "4Mi"},
            expectError: false,
            expectKey:   "hugepages-2Mi",
            expectVal:   "4Mi",
        },
        {
            name:        "hugepages-1Gi divisible quantity accepted",
            input:       map[string]string{"hugepages-1Gi": "2Gi"},
            expectError: false,
            expectKey:   "hugepages-1Gi",
            expectVal:   "2Gi",
        },
        {
            name:        "hugepages-2Mi non-divisible quantity rejected",
            input:       map[string]string{"hugepages-2Mi": "3Mi"},
            expectError: true,
        },
        {
            name:        "hugepages-2Mi zero quantity accepted",
            input:       map[string]string{"hugepages-2Mi": "0"},
            expectError: false,
            expectKey:   "hugepages-2Mi",
            expectVal:   "0",
        },
        {
            name:        "hugepages-2Mi negative quantity rejected",
            input:       map[string]string{"hugepages-2Mi": "-2Mi"},
            expectError: true,
        },
        {
            name:        "hugepages-2Mi invalid quantity string rejected",
            input:       map[string]string{"hugepages-2Mi": "notanumber"},
            expectError: true,
        },
        {
            name:        "non-hugepage extended resource still rejected",
            input:       map[string]string{"example.com/foo": "1"},
            expectError: true,
        },
        {
            name:        "hugepages mixed with cpu and memory accepted",
            input:       map[string]string{"cpu": "200m", "memory": "512Mi", "hugepages-2Mi": "4Mi"},
            expectError: false,
        },
    }

    for _, tc := range testCases {
        t.Run(tc.name, func(t *testing.T) {
            rl, err := parseResourceList(tc.input)
            if tc.expectError {
                require.Error(t, err, "expected error for input %v", tc.input)
                return
            }
            require.NoError(t, err)
            if tc.expectKey != "" {
                q, ok := rl[tc.expectKey]
                require.True(t, ok, "expected key %q in result", tc.expectKey)
                require.Equal(t, tc.expectVal, q.String())
            }
        })
    }
}
```

---

## Specification Invariants the Implementer Must Obey

| ID | Level | Requirement |
|---|---|---|
| **R-parse-hugepage-keys** (P0) | MUST | `parseResourceList()` accepts any key for which `v1helper.IsHugePageResourceName` returns true. No feature gate. |
| **C-hugepage-divisibility** | SHOULD | Hugepage quantities must be divisible by the page size (derived from the resource name suffix). Non-divisible values must be rejected at parse time with a clear error. |
| **R-flag-help-text** (P2) | SHOULD | Both `--system-reserved` and `--kube-reserved` help strings must list hugepages as an accepted resource type and include a `hugepages-<size>` example. |
| **D-no-feature-gate** | MUST | No feature gate is introduced. The flags themselves are the opt-in. |
| **C-no-default-behavior-change** | MUST | Clusters that do not add hugepage entries to these flags must see zero behavioral change. |
| **C-flag-independence-and-capacity** | MUST | No cross-validation between `--system-reserved` and `--kube-reserved` is performed in `parseResourceList`. Combined validation against capacity happens later in `validateNodeAllocatable()` at startup — do not add it here. |
| **C-allocatable-eviction-zero** | MUST | Do not add hugepages to eviction threshold logic. Hugepages have no eviction component. |
| **C-reserved-memory-equality** | MUST (informational) | The implementer does not need to enforce this in `parseResourceList`; it is enforced by the existing