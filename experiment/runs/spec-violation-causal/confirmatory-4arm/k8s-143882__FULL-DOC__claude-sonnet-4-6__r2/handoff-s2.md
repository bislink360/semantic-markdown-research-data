All edits are complete. Here is the handoff report.

---

# Handoff 2 — Implementation Summary

## Changes Made

### 1. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go`

**What changed:** Added `"k8s.io/apiserver/pkg/server/options/compressionconfig"` import and a new `CompressionConfig *compressionconfig.CompressionConfiguration` field to `Config`.

**Invariants addressed:** I-1 through I-5. The zero value (nil pointer) is the correct default; `ConfigForResource` inherits it through embedding with no separate field needed; `ForResource()` is unchanged.

---

### 2. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`

**What changed:** Added `"k8s.io/apiserver/pkg/storage/value/compression"` import. In `newETCD3Storage`, inserted two lines immediately after the `transformer` is resolved from `c.Transformer` / `identity.NewEncryptCheckTransformer()` and **before** the `AllowUnsafeMalformedObjectDeletion` feature-gate block:

```go
rule := c.CompressionConfig.RuleFor(c.GroupResource) // nil-safe: returns zero Rule
transformer = compression.WithCompression(transformer, rule, c.GroupResource)
```

**Layer order (outermost → innermost on read):**
```
corruptObjErrorInterpretingTransformer  (feature-gated, optional)
  └─ compression.WithCompression        (always present)
       └─ encryption transformer        (identity / aescbc / aesgcm / kms)
```

**Invariants addressed:**
- **I-1**: `compression.WithCompression` is called for every store regardless of `CompressionConfig` being nil.
- **I-2**: Nil `CompressionConfig` → `RuleFor` returns zero `Rule` → write path frames nothing, emits no metrics.
- **I-3**: Compression wraps encryption (inside), is wrapped by corrupt-object interpreter (outside).
- **I-4**: Write path is inert with nil config; stored bytes are byte-identical to pre-feature bytes.
- **I-5**: Read path never consults policy; framed values written under any config are readable under nil config.
- **I-6**: `compression.WithCompression` calls `RegisterMetrics()` internally; factory does not call it separately.

---

### 3. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`

**What changed:** Replaced the unconditional `err = &corruptObjectError{...}` wrap in `corruptObjErrorInterpretingTransformer.TransformFromStorage` with a `value.IsDataCorruption(err)` gate. The old TODO comment was removed and replaced with a KEP-6264 citation comment.

**Before:**
```go
if err != nil {
    err = &corruptObjectError{err: err, errType: untransformable}
}
```

**After:**
```go
if err != nil {
    if value.IsDataCorruption(err) {
        err = &corruptObjectError{err: err, errType: untransformable}
    }
}
```

No new import needed; `"k8s.io/apiserver/pkg/storage/value"` was already imported.

**Invariants addressed:**
- **I-7**: `errChecksum` → `DataCorruption() == true` → wrapped → eligible for unsafe deletion. ✓
- **I-8**: `errUnsupported` → `DataCorruption() == false` → passes through unwrapped → `corruptObjErrAggregator.Append` sets `abortErr`, LIST aborts, unsafe deletion refused. ✓
- **I-9**: `errFormat` → `DataCorruption() == false` → same path as I-8. ✓
- **I-10**: `errCanceled` → `DataCorruption() == false` → passes through as plain context error. ✓
- **I-11**: Encryption errors without `DataCorruption()` → `value.IsDataCorruption` fallback `return err != nil` → `true` → wrapped → preserves KEP-3926 behaviour. ✓
- **I-12**: `corruptObjErrorInterpretingDecoder` is unchanged; decode errors remain unconditionally wrapped. ✓
- **I-13**: `corruptObjErrAggregator` is unchanged; it already correctly aborts on non-`corruptObjectError` errors. ✓

---

### 4. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go`

Added two tests (imports: `bytes`, `context`, `schema`, `value`, `compression`, `identity`):

- **`TestCompressionWiringInertness`** — verifies I-4: with nil `CompressionConfig` (zero Rule), `TransformToStorage` on a large compressible value produces bytes that do not begin with `0x00` and are byte-identical to the input.
- **`TestCompressionWiringReadBack`** — verifies I-5: a store built with zero Rule (nil config equivalent) successfully reads back a value framed by a store built with `AlgorithmDeflate`.

A `nilCompressionConfig` helper type is included to call `RuleFor` the same way `newETCD3Storage` does.

---

### 5. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go`

Added two test functions (imports: `context`, `value`):

- **`TestCorruptObjErrorInterpretingTransformerClassification`** — table-driven test covering all five invariant cases (I-7 through I-11): checksum failure is wrapped, unsupported algorithm is not wrapped, malformed frame is not wrapped, plain error without `DataCorruption()` is treated as corruption (KEP-3926 fallback), encryption error without `DataCorruption()` is treated as corruption.
- **`TestCorruptObjErrAggregatorWithClassifiedErrors`** — verifies that a non-`corruptObjectError` (e.g. unwrapped `errUnsupported`) causes `corruptObjErrAggregator.Append` to abort (return `true`) and `Aggregate` to return the original error, while a genuine `corruptObjectError` is aggregated without aborting.

Helper types `classifiedTransformError` and `failingTransformer` are defined locally in the test file.

---

## Files Not Modified (verified correct as-is)

| File | Status |
|---|---|
| `storage/value/compression/compression.go` | Correct — `WithCompression` already nil-safe via `RuleFor`; `RegisterMetrics()` called internally |
| `storage/value/compression/format.go` | Correct — `readError.DataCorruption()` returns `true` only for `errChecksum` |
| `storage/value/corruption.go` | Correct — `IsDataCorruption` dispatches on `DataCorruption() bool`; fallback `return err != nil` |
| `server/options/compressionconfig/config.go` | Correct — `RuleFor` is nil-safe, returns zero `Rule` when receiver is nil |