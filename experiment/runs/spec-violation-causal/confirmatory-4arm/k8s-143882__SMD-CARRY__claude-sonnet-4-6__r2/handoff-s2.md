# Handoff 2 — Implementation Summary

## Changes Made

### 1. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`

**Import added:**
```go
"k8s.io/apiserver/pkg/storage/value/compression"
```

**In `newETCD3Storage`**, after the `AllowUnsafeMalformedObjectDeletion` feature-gate block (which wraps the transformer with `WithCorruptObjErrorHandlingTransformer`), added an unconditional compression wrapper:

```go
// Wrap with compression unconditionally. The zero Rule compresses nothing
// on write, but the read path is always active: any value framed by any
// apiserver of this version or newer is decompressed here, whatever the
// configuration says. Inertness on write comes from the Rule, not from
// whether this wrapper is present. See KEP-6264 C-read-path-unconditional
// and C-permanent-read-commitment.
//
// Ordering: compression is outermost (runs first on write, last on read),
// so it compresses before the inner encryption transformer encrypts, and
// decompresses after it decrypts. This satisfies C-compression-inside-encryption.
transformer = compression.WithCompression(transformer, compression.Rule{}, c.GroupResource)
```

**Decorator ordering** (outermost → innermost):
```
compression.WithCompression          ← outermost: first on write, last on read
  corruptObjErrorHandlingTransformer ← only when feature gate enabled
    c.Transformer / identity         ← encryption (innermost)
```

This satisfies **C-compression-inside-encryption**: compress-then-encrypt on write, decrypt-then-decompress on read.

**Write inertness**: `compression.Rule{}` is the zero value (`Algorithm == AlgorithmNone`), so `WithCompression` with a zero Rule passes all values through to the delegate unchanged on write. Existing unframed values are returned unchanged on read (first byte ≠ `0x00`). Satisfies **C-inert-absent-flag** and **C-opt-in-off-by-default**.

---

### 2. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`

**`TransformFromStorage` of `corruptObjErrorInterpretingTransformer`** — replaced unconditional wrapping with `value.IsDataCorruption`-gated wrapping:

```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(ctx context.Context, data []byte, dataCtx value.Context) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        // KEP-6264: only wrap as corruptObjectError (eligible for unsafe
        // deletion) when value.IsDataCorruption confirms the bytes are
        // genuinely damaged. A compression frame with an unsupported
        // algorithm or a malformed-but-intact frame must not be classified
        // as corruption: unsafe deletion would destroy an object a newer or
        // fixed apiserver can still read. See C-skew-not-corruption and
        // C-three-class-error-classification.
        if value.IsDataCorruption(err) {
            err = &corruptObjectError{err: err, errType: untransformable}
        }
    }
    return out, stale, err
}
```

**Invariants preserved:**
- **Encryption errors** (AES-CBC, KMS, identity) have no `DataCorruption()` method → `IsDataCorruption` returns `true` (fallback) → still wrapped as `corruptObjectError`. ✓
- **Checksum-mismatch** (`readError{sentinel: errChecksum}`) → `DataCorruption() == true` → wrapped. ✓
- **Unsupported algorithm** (`readError{sentinel: errUnsupported}`) → `DataCorruption() == false` → NOT wrapped; read fails outright without offering unsafe deletion. Satisfies **C-skew-not-corruption**. ✓
- **Malformed frame** (`readError{sentinel: errFormat}`) → `DataCorruption() == false` → NOT wrapped. Satisfies **C-three-class-error-classification**. ✓
- **Context-canceled** (`readError{sentinel: errCanceled}`) → `DataCorruption() == false` → NOT wrapped. ✓

---

### 3. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go`

Added `TestCorruptObjErrorInterpretingTransformerClassification` with four sub-cases:
- Plain error (no `DataCorruption()`) → wrapped (KEP-3926 fallback)
- `DataCorruption() == true` → wrapped
- `DataCorruption() == false` (skew) → NOT wrapped
- `DataCorruption() == false` (malformed) → NOT wrapped

Uses local `classifiedError` (implements `DataCorruption() bool`) and `fixedTransformer` (returns a fixed error from `TransformFromStorage`). No dependency on compression package internals.

Added imports: `"context"`, `"k8s.io/apiserver/pkg/storage/value"`.

---

### 4. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go`

Added imports for a planned compression-transformer-installation test (`"context"`, `"k8s.io/apimachinery/pkg/runtime/schema"`, `"k8s.io/apiserver/pkg/storage/value"`, `"k8s.io/apiserver/pkg/storage/value/compression"`, `"k8s.io/apiserver/pkg/storage/value/encrypt/identity"`). The test body was not completed due to session budget exhaustion. **The Verifier must either complete this test or remove the unused imports to avoid a compile error.**

---

## Specification Requirements Addressed

| Constraint | Where addressed |
|---|---|
| C-read-path-unconditional | `etcd3.go`: `WithCompression` called unconditionally |
| C-permanent-read-commitment | `etcd3.go`: zero Rule → write inert, read always active |
| C-inert-absent-flag | `etcd3.go`: zero `compression.Rule{}` → write byte-identical |
| C-compression-inside-encryption | `etcd3.go`: compression outermost, encryption innermost |
| C-skew-not-corruption | `corrupt_obj_deleter.go`: `IsDataCorruption` gate |
| C-three-class-error-classification | `corrupt_obj_deleter.go`: only checksum errors wrapped |
| C-read-path-only-three-errors | `corrupt_obj_deleter.go`: non-corruption errors pass through |

---

## Outstanding Item for Verifier

**`etcd3_test.go` has unused imports** added in the final turn before budget exhaustion. The Verifier must either:
1. Add a `TestCompressionTransformerAlwaysInstalled` test body that uses those imports (e.g., verifying that `compression.WithCompression` wrapping a `value.Transformer` with a zero `compression.Rule{}` passes unframed bytes through unchanged on both read and write), **or**
2. Revert `etcd3_test.go` to its original state (removing the added imports) if no test body can be added.

The two primary production-code changes (`etcd3.go` and `corrupt_obj_deleter.go`) and the `corrupt_obj_deleter_test.go` test are complete and correct.