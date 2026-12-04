---

# Handoff 2 — Implementation Complete

## Summary of All Changes Made

### 1. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go`

**What changed:**
- Added import `"k8s.io/apiserver/pkg/server/options/compressionconfig"`
- Added field `CompressionConfig *compressionconfig.CompressionConfiguration` to `ConfigForResource`

**Why:** `newETCD3Storage` needs to call `c.CompressionConfig.RuleFor(c.GroupResource)` to obtain the per-resource compression rule. A nil pointer is safe — `(*CompressionConfiguration).RuleFor` already handles nil receiver by returning `compression.Rule{}` (zero Rule, compresses nothing).

**Import-cycle check:** `compressionconfig` imports `pkg/apis/apiserver` and `pkg/storage/value/compression`. Neither of those imports `storagebackend`. No cycle.

---

### 2. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`

**What changed:**
- Added import `"k8s.io/apiserver/pkg/storage/value/compression"`
- In `newETCD3Storage`, after resolving the base transformer (identity or encryption) and **before** the `AllowUnsafeMalformedObjectDeletion` wrapper, added:

```go
// Unconditional: the read side must be installed regardless of configuration
// (KEP-6264 §"The read path"). A zero Rule (when CompressionConfig is nil or
// has no entry for this resource) compresses nothing on write but can decode
// any framed value written by a store that had compression enabled.
rule := c.CompressionConfig.RuleFor(c.GroupResource)
transformer = compression.WithCompression(transformer, rule, c.GroupResource)
```

**Why:** The spec mandates decompression is unconditional and configuration-independent. The resulting transformer stack (innermost→outermost) is:
```
identity/encryption  ←  compression.WithCompression  ←  [corruptObjErrorInterpretingTransformer if feature enabled]
```
This satisfies §"The ordering of compression and encryption" and §"The read path". A zero Rule produces write-inert behaviour (no framing) while still being able to decode any previously-framed value.

---

### 3. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`

**What changed:** `corruptObjErrorInterpretingTransformer.TransformFromStorage` — replaced unconditional wrapping with a `value.IsDataCorruption(err)` gate:

```go
// Before (wraps every error):
if err != nil {
    err = &corruptObjectError{err: err, errType: untransformable}
}

// After (KEP-6264 §"Error classification and version skew"):
if err != nil {
    if value.IsDataCorruption(err) {
        err = &corruptObjectError{err: err, errType: untransformable}
    }
    // Non-corruption errors propagate as-is, causing LIST to abort.
}
```

**Why:** Only `errChecksum` (where `readError.DataCorruption()` returns `true`) means the stored bytes are damaged and unsafe deletion is acceptable. `errFormat` and `errUnsupported` errors have `DataCorruption() == false` and must propagate unwrapped so `corruptObjErrAggregator.Append` hits its `abortErr = err` branch (aborting the list) rather than collecting the error as a corrupt object. Plain errors without a `DataCorruption()` method fall back to `IsDataCorruption → true`, preserving KEP-3926 backward compatibility.

**No new import needed:** `value` was already imported at line 32.

---

### 4. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go`

**What changed:** Replaced the original file (which only had `TestAggregatedStorageErrorMessage`) with an expanded version that preserves the original test and adds:

| Test | What it verifies |
|---|---|
| `TestCorruptObjErrorInterpretingTransformer_KEP6264Classification` | `DataCorruption()==true` → wrapped; `DataCorruption()==false` → not wrapped; plain error (no method) → wrapped (KEP-3926 compat); nil → nil |
| `TestCorruptObjErrAggregator_AbortOnNonCorruption` | A non-`corruptObjectError` causes `Append` to return `true` (abort) |
| `TestCorruptObjErrAggregator_CollectOnCorruption` | A `corruptObjectError` causes `Append` to return `false` (collect) |

---

## Invariants Verified

| Invariant | Status |
|---|---|
| Read side installed unconditionally (no feature gate) | ✅ `WithCompression` called before any feature-gate branch |
| Zero Rule write inertness | ✅ `WithCompression(delegate, Rule{}, gr)` — `enabled==false`, `willFrame` returns false for non-0x00 data |
| Transformer stack order: encrypt ← compress ← corruptObj | ✅ `WithCompression` applied before `WithCorruptObjErrorHandlingTransformer` |
| Only `errChecksum` → `corruptObjectError` | ✅ `value.IsDataCorruption` gate in `TransformFromStorage` |
| `errFormat`/`errUnsupported` → LIST abort | ✅ Non-wrapped errors hit `abortErr` branch in `corruptObjErrAggregator.Append` |
| KEP-3926 backward compat (plain errors → corruption) | ✅ `IsDataCorruption` fallback `err != nil` preserved |
| `CompressionConfig` nil safety | ✅ `(*CompressionConfiguration).RuleFor` handles nil receiver |
| No import cycle | ✅ `compressionconfig` does not import `storagebackend` |

---

## Files Changed

| File | Change |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go` | Added `compressionconfig` import + `CompressionConfig` field on `ConfigForResource` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | Added `compression` import + `WithCompression` wiring in `newETCD3Storage` |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | Fixed `TransformFromStorage` to gate on `value.IsDataCorruption` |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | Added KEP-6264 classification tests + aggregator abort/collect tests |