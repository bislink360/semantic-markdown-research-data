# Handoff 1 — Implementation Plan for KEP-6252 Hugepages in `--system-reserved` / `--kube-reserved`

---

## 1. Overview

Extend `parseResourceList()` in `cmd/kubelet/app/server.go` to accept hugepage resource names (e.g. `hugepages-2Mi`, `hugepages-1Gi`) in addition to the four resources it already accepts (`cpu`, `memory`, `ephemeral-storage`, `pid`). Update the flag help text for `--system-reserved` and `--kube-reserved` in `cmd/kubelet/app/options/options.go` to advertise hugepages as a valid resource type. Add unit tests in `cmd/kubelet/app/server_test.go` covering the new acceptance and rejection paths.

**No feature gate is introduced.** No other files require changes for this scope.

---

## 2. Target Files

| File | Change |
|---|---|
| `cmd/kubelet/app/server.go` | Extend `parseResourceList()` switch; add import for `v1helper` |
| `cmd/kubelet/app/options/options.go` | Update help text strings for `--system-reserved` and `--kube-reserved` |
| `cmd/kubelet/app/server_test.go` | Add hugepage test cases to `TestValueOfAllocatableResources` and `TestParseResourceList` |

---

## 3. Exact Code Changes

### 3.1 `cmd/kubelet/app/server.go` — new import

Add the following import alias (consistent with the rest of the kubelet codebase):

```go
v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
```

The import block already imports `v1 "k8s.io/api/core/v1"` and `"k8s.io/apimachinery/pkg/api/resource"`, both of which are needed by the new branch. No other new imports are required.

> **Import restriction check:** `cmd/kubelet/app/.import-restrictions` only restricts `github.com/google/cadvisor` imports; it does not block `k8s.io/kubernetes/pkg/apis/core/v1/helper`. The import is safe.

---

### 3.2 `cmd/kubelet/app/server.go` — `parseResourceList()` rewrite

**Current function (lines 1410–1446):**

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
                // Round to the nearest milli while micro-cores fit an int64, where
                // micro+500 used to wrap into a negative reservation. Past that the
                // value is kept as parsed, so the cutoff is a step, not a no-op.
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

**Required replacement:**

```go
// parseResourceList parses the given configuration map into an API
// ResourceList or returns an error.
func parseResourceList(m map[string]string) (v1.ResourceList, error) {
    if len(m) == 0 {
        return nil, nil
    }
    rl := make(v1.ResourceList)
    for k, v := range m {
        rName := v1.ResourceName(k)
        switch {
        // CPU, memory, local storage, and PID resources are supported.
        case rName == v1.ResourceCPU, rName == v1.ResourceMemory,
            rName == v1.ResourceEphemeralStorage, rName == pidlimit.PIDs:
            q, err := resource.ParseQuantity(v)
            if err != nil {
                return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
            }
            if q.Sign() == -1 {
                return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
            }
            if rName == v1.ResourceCPU {
                // Round to the nearest milli while micro-cores fit an int64, where
                // micro+500 used to wrap into a negative reservation. Past that the
                // value is kept as parsed, so the cutoff is a step, not a no-op.
                if micro, ok := q.AsScaledInt64(resource.Micro); ok {
                    milli := micro / 1000
                    if micro%1000 >= 500 {
                        milli++
                    }
                    q.SetMilli(milli)
                }
            }
            rl[rName] = q
        case v1helper.IsHugePageResourceName(rName):
            q, err := resource.ParseQuantity(v)
            if err != nil {
                return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
            }
            if q.Sign() == -1 {
                return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
            }
            if !v1helper.IsHugePageResourceValueDivisible(v1.ResourceName(k), q) {
                return nil, fmt.Errorf("resource quantity for %q must be divisible by page size: %v", k, v)
            }
            rl[rName] = q
        default:
            return nil, fmt.Errorf("cannot reserve %q resource", k)
        }
    }
    return rl, nil
}
```

**Key invariants preserved:**
- The `switch` is converted from a type-switch on `v1.ResourceName` to a value-switch (`switch { case ...: }`) so that the `v1helper.IsHugePageResourceName()` predicate can be used as a case guard. This is the idiomatic Go pattern used throughout the kubelet codebase for this predicate.
- All existing cases (`cpu`, `memory`, `ephemeral-storage`, `pid`) are preserved with identical logic, including the CPU micro-rounding.
- The `default` error path is preserved unchanged.
- The `rName` local variable avoids repeated casts and is consistent with the existing `v1.ResourceName(k)` pattern.

---

### 3.3 `cmd/kubelet/app/options/options.go` — flag help text (lines 503–504)

**Current line 503:**
```go
fs.Var(cliflag.NewMapStringString(&c.SystemReserved), "system-reserved", "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for non-kubernetes components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]")
```

**Replacement:**
```go
fs.Var(cliflag.NewMapStringString(&c.SystemReserved), "system-reserved", "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for non-kubernetes components. Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]")
```

**Current line 504:**
```go
fs.Var(cliflag.NewMapStringString(&c.KubeReserved), "kube-reserved", "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for kubernetes system components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]")
```

**Replacement:**
```go
fs.Var(cliflag.NewMapStringString(&c.KubeReserved), "kube-reserved", "A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for kubernetes system components. Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]")
```

Changes per flag:
1. Example string gains `,hugepages-2Mi=512Mi`.
2. "Currently only cpu, memory, pid and local ephemeral storage for root file system are supported" → "Currently cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported" (removes "only", adds "and hugepages").

---

### 3.4 `cmd/kubelet/app/server_test.go` — new test cases

#### 3.4.1 Add to `TestValueOfAllocatableResources`

Insert the following cases into the `testCases` slice (before the closing `}`):

```go
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "512Mi"},
    systemReserved: map[string]string{"hugepages-1Gi": "2Gi"},
    errorExpected:  false,
    name:           "valid hugepage quantities",
},
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "513Mi"},
    systemReserved: map[string]string{"cpu": "100m"},
    errorExpected:  true,
    name:           "hugepage quantity not divisible by page size",
},
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "-512Mi"},
    systemReserved: map[string]string{"cpu": "100m"},
    errorExpected:  true,
    name:           "negative hugepage quantity",
},
{
    kubeReserved:   map[string]string{"hugepages-2Mi": "notaquantity"},
    systemReserved: map[string]string{"cpu": "100m"},
    errorExpected:  true,
    name:           "invalid hugepage quantity string",
},
{
    kubeReserved:   map[string]string{"hugepages-badsize": "512Mi"},
    systemReserved: map[string]string{"cpu": "100m"},
    errorExpected:  true,
    name:           "hugepage with unparseable page size is rejected by divisibility check",
},
{
    kubeReserved:   map[string]string{"extended-resource.example.com/foo": "1"},
    systemReserved: map[string]string{"cpu": "100m"},
    errorExpected:  true,
    name:           "non-hugepage extended resource still rejected",
},
```

#### 3.4.2 Add a dedicated `TestParseResourceListHugepages` function

```go
func TestParseResourceListHugepages(t *testing.T) {
    testCases := []struct {
        name          string
        input         map[string]string
        expectErr     bool
        expectKey     v1.ResourceName
        expectVal     string
    }{
        {
            name:      "hugepages-2Mi divisible quantity accepted",
            input:     map[string]string{"hugepages-2Mi": "512Mi"},
            expectErr: false,
            expectKey: "hugepages-2Mi",
            expectVal: "512Mi",
        },
        {
            name:      "hugepages-1Gi divisible quantity accepted",
            input:     map[string]string{"hugepages-1Gi": "2Gi"},
            expectErr: false,
            expectKey: "hugepages-1Gi",
            expectVal: "2Gi",
        },
        {
            name:      "hugepages-2Mi zero quantity accepted",
            input:     map[string]string{"hugepages-2Mi": "0"},
            expectErr: false,
            expectKey: "hugepages-2Mi",
            expectVal: "0",
        },
        {
            name:      "hugepages-2Mi non-divisible quantity rejected",
            input:     map[string]string{"hugepages-2Mi": "513Mi"},
            expectErr: true,
        },
        {
            name:      "hugepages-2Mi negative quantity rejected",
            input:     map[string]string{"hugepages-2Mi": "-2Mi"},
            expectErr: true,
        },
        {
            name:      "hugepages-2Mi invalid quantity string rejected",
            input:     map[string]string{"hugepages-2Mi": "abc"},
            expectErr: true,
        },
        {
            name:      "unknown resource still rejected",
            input:     map[string]string{"foo": "1"},
            expectErr: true,
        },
        {
            name:      "multiple hugepage sizes accepted together",
            input:     map[string]string{"hugepages-2Mi": "512Mi", "hugepages-1Gi": "1Gi"},
            expectErr: false,
        },
        {
            name:      "hugepages mixed with cpu and memory accepted",
            input:     map[string]string{"cpu": "200m", "memory": "1Gi", "hugepages-2Mi": "512Mi"},
            expectErr: false,
        },
    }

    for _, tc := range testCases {
        t.Run(tc.name, func(t *testing.T) {
            rl, err := parseResourceList(tc.input)
            if tc.expectErr {
                require.Error(t, err, "expected error for input %v", tc.input)
                return
            }
            require.NoError(t, err, "unexpected error for input %v", tc.input)
            if tc.expectKey != "" {
                q, ok := rl[tc.expectKey]
                require.True(t, ok, "expected key %q in result", tc.expectKey)
                require.Equal(t, tc.expectVal, q.String())
            }
        })
    }
}
```

> **Note on zero quantity:** `IsHugePageResourceValueDivisible` returns `true` for zero (0 % pageSize == 0), so `hugepages-2Mi=0` is accepted. This is consistent with how zero is handled for other resources (the `q.Sign() == -1` guard only rejects strictly negative values).

---

## 4. Specification Invariants the Implementer Must Obey

| # | Invariant | Source |
|---|---|---|
| I-1 | `parseResourceList()` MUST accept any key `k` for which `v1helper.IsHugePageResourceName(v1.Resource