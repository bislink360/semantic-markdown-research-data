# Handoff 1 — Implementation Plan for KEP-6252 Hugepage Reservations

## Overview

Extend `parseResourceList` in `cmd/kubelet/app/server.go` to accept `hugepages-<size>` resource keys in `--system-reserved` and `--kube-reserved`, and update the flag help text in `cmd/kubelet/app/options/options.go`. Add corresponding unit tests in `cmd/kubelet/app/server_test.go`.

---

## Target Files

| File | Change |
|---|---|
| `cmd/kubelet/app/server.go` | Extend `parseResourceList` to accept hugepage keys with divisibility validation |
| `cmd/kubelet/app/options/options.go` | Update help text for `--system-reserved` and `--kube-reserved` flags |
| `cmd/kubelet/app/server_test.go` | Add unit tests for hugepage acceptance and rejection cases |

**No other files require changes** for this scope. The downstream consumers (`GetNodeAllocatableReservation`, `GetNodeAllocatableAbsolute`, cgroup enforcement, `validateNodeAllocatable`) already handle hugepage resource names generically and require no modification.

---

## Exact Behavioral Requirements (from KEP-6252 spec)

### 1. `parseResourceList` — New Hugepage Branch

**Location:** `cmd/kubelet/app/server.go`, lines 1412–1446.

The current `switch` statement accepts only `cpu`, `memory`, `ephemeral-storage`, and `pid`. The `default` branch returns `fmt.Errorf("cannot reserve %q resource", k)`.

**Required logic** — add an `else if` (or restructure as an `if`/`else if` chain) **after** the existing switch cases to handle hugepages:

```
if v1helper.IsHugePageResourceName(v1.ResourceName(k)) {
    // 1. Parse the quantity string
    q, err := resource.ParseQuantity(v)
    if err != nil {
        return nil, fmt.Errorf("failed to parse quantity %q for %q resource: %w", v, k, err)
    }
    // 2. Reject negative values
    if q.Sign() == -1 {
        return nil, fmt.Errorf("resource quantity for %q cannot be negative: %v", k, v)
    }
    // 3. Reject non-divisible values (quantity must be an integer multiple of page size)
    if !v1helper.IsHugePageResourceValueDivisible(v1.ResourceName(k), q) {
        return nil, fmt.Errorf("resource quantity for %q must be divisible by page size: %v", k, v)
    }
    rl[v1.ResourceName(k)] = q
} else {
    return nil, fmt.Errorf("cannot reserve %q resource", k)
}
```

**Implementation note on import:** `v1helper` (`k8s.io/kubernetes/pkg/apis/core/v1/helper`) is **not** currently imported in `server.go`. The implementer must add it. The alias used throughout the kubelet codebase is `v1helper`. Confirm the import path is `k8s.io/kubernetes/pkg/apis/core/v1/helper` — this package exposes both `IsHugePageResourceName(v1.ResourceName) bool` and `IsHugePageResourceValueDivisible(v1.ResourceName, resource.Quantity) bool`.

**Invariants that must be preserved:**
- Empty map input (`len(m) == 0`) still returns `nil, nil` — no change.
- All existing accepted resource types (`cpu`, `memory`, `ephemeral-storage`, `pid`) retain their exact current behavior including the CPU micro-rounding logic.
- The `default` error path (`"cannot reserve %q resource"`) still fires for any key that is neither a known standard resource nor a valid hugepage name.
- No feature gate guards this change — it is unconditionally active.
- The two flags (`--system-reserved`, `--kube-reserved`) are parsed independently; no cross-validation between them is performed inside `parseResourceList`.

### 2. Divisibility Validation — Exact Semantics

`IsHugePageResourceValueDivisible(name, quantity)` (in `pkg/apis/core/v1/helper/helpers.go`, delegating to `pkg/apis/core/helper/helpers.go`) returns `true` iff:
- The page size parsed from the resource name is a positive integer number of bytes (no fractional bytes).
- The quantity value (in whole bytes) is an integer multiple of the page size.
- The quantity fits in an `int64` when expressed as whole bytes (values outside int64 range return `false`).

A quantity that fails this check **must be rejected at parse time** with a clear error message. This matches pod admission behavior (`IsHugePageResourceValueDivisible` is also used in `pkg/apis/core/validation/pod_validation_options.go`).

### 3. Flag Help Text Updates

**Location:** `cmd/kubelet/app/options/options.go`, lines 503–504.

**Current text (both flags):**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000) pairs that describe resources reserved for non-kubernetes components. Currently only cpu, memory, pid and local ephemeral storage for root file system are supported. ..."
```

**Required change:** Add `hugepages-<size>` to the example and remove or update the "Currently only…" restriction clause to include hugepages.

**Exact updated text for `--system-reserved`:**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for non-kubernetes components. Currently only cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

**Exact updated text for `--kube-reserved`:**
```
"A set of ResourceName=ResourceQuantity (e.g. cpu=200m,memory=500Mi,ephemeral-storage=1Gi,pid=1000,hugepages-2Mi=512Mi) pairs that describe resources reserved for kubernetes system components. Currently only cpu, memory, pid, local ephemeral storage for root file system, and hugepages are supported. See https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/ for more detail. [default=none]"
```

The implementer may adjust the exact wording slightly for clarity, but **must** include `hugepages-<size>` in the example and list hugepages as a supported type.

---

## Unit Tests to Add (`cmd/kubelet/app/server_test.go`)

Add the following cases. The existing `TestValueOfAllocatableResources` and `TestParseResourceList` functions should be extended (or a new `TestParseResourceListHugepages` function added).

### Acceptance cases (must succeed, no error):

| Input key | Input value | Notes |
|---|---|---|
| `hugepages-2Mi` | `"2Mi"` | Exactly one page — divisible |
| `hugepages-2Mi` | `"4Mi"` | Multiple pages — divisible |
| `hugepages-1Gi` | `"2Gi"` | 1Gi page size, 2 pages |
| `hugepages-64Ki` | `"128Ki"` | Small page size, 2 pages |
| `hugepages-2Mi` | `"0"` | Zero is divisible by any page size |

For acceptance cases, also assert that the returned `ResourceList` contains the key with the correct parsed quantity.

### Rejection cases (must return non-nil error):

| Input key | Input value | Expected error reason |
|---|---|---|
| `hugepages-2Mi` | `"3Mi"` | Not divisible by 2Mi page size |
| `hugepages-2Mi` | `"-2Mi"` | Negative quantity |
| `hugepages-2Mi` | `"notaquantity"` | Unparseable quantity |
| `hugepages-badsize` | `"2Mi"` | Invalid hugepage name (page size unparseable) — `IsHugePageResourceValueDivisible` returns false |
| `hugepages-2Mi` | `"1Ki"` | 1Ki < 2Mi, not divisible |
| `unknown-resource` | `"100m"` | Still rejected by default branch |
| `hugepages-2Mi` | `"1"` | 1 byte is not divisible by 2Mi |

### Quantity value assertions for acceptance cases:

For `hugepages-2Mi=4Mi`, assert `rl[v1.ResourceName("hugepages-2Mi")].Cmp(resource.MustParse("4Mi")) == 0`.

---

## Import Changes Required

### `cmd/kubelet/app/server.go`

Add to the import block:
```go
v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
```

This import is already used extensively in `pkg/kubelet/cm/` with the same alias and path, confirming it is the correct package.

### `cmd/kubelet/app/server_test.go`

No new imports are required for the test additions — `v1`, `resource`, and `require` are already imported.

---

## Invariants That Must NOT Be Broken

1. **Existing resource types unchanged.** The `cpu` micro-rounding logic, negative-value rejection, and parse-error handling for `cpu`, `memory`, `ephemeral-storage`, and `pid` must remain byte-for-byte identical.

2. **Empty map returns nil.** `parseResourceList(nil)` and `parseResourceList(map[string]string{})` must still return `nil, nil`.

3. **No feature gate.** Do not add any `utilfeature.DefaultFeatureGate.Enabled(...)` check. The flag entries themselves are the opt-in.

4. **No cross-flag validation.** `parseResourceList` is called independently for `KubeReserved` and `SystemReserved` (lines 885 and 889 of `server.go`). No logic comparing the two maps should be added.

5. **Downstream unchanged.** `GetNodeAllocatableReservation`, `GetNodeAllocatableAbsolute`, `validateNodeAllocatable`, and cgroup enforcement already iterate over `cm.capacity` keys and handle hugepage resource names. Do not modify them.

6. **Import restrictions.** The `.import-restrictions` file in `cmd/kubelet/app/` only restricts cadvisor imports. The `v1helper` import from `k8s.io/kubernetes/pkg/apis/core/v1/helper` is permitted.

7. **Error message format.** The existing error string `"cannot reserve %q resource"` must be preserved for the default (unknown resource) case. New error messages for hugepage-specific failures (parse error, negative, non-divisible) should follow the existing style: `"failed to parse quantity %q for %q resource: %w"` and `"resource quantity for %q cannot be negative: %v"`.

---

## Summary of All Changes

```
cmd/kubelet/app/server.go
  - Add import: v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
  - parseResourceList(): add hugepage branch in the switch/default block
    using v1helper.IsHugePageResourceName + v1helper.IsHugePageResourceValueDivisible

cmd/kubelet/app/options/options.go
  - Line 503: update --system-reserved help text to include hugepages-<size> example
  - Line 504: update --kube-reserved help text to include hugepages-<size> example

cmd/kubelet/app/server_test.go
  - Add TestParseResourceListHugepages (or extend TestValueOfAllocatableResources)
    covering: valid divisible hugepages, zero, non-divisible, negative, bad parse,
    invalid hugepage name, and unknown resource still rejected
```