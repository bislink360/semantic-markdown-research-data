# Handoff 1 — Implementation Plan

## KEP-6264: Wire Unconditional Compression Reading + Enforce Corrupt-Object Error Classification

---

## 1. Executive Summary

Two independent but related wiring gaps must be closed:

1. **Compression gap** — `compression.WithCompression` is never called inside `newETCD3Storage`. Every etcd3 store therefore cannot read values that were written with a compression frame (0x00-prefixed), even though the `compression` package is fully implemented and ready. The fix is to call `compression.WithCompression(transformer, compressionConfig.RuleFor(gr), gr)` unconditionally in `newETCD3Storage`, wrapping the existing transformer before it is handed to `etcd3.New`.

2. **Corrupt-object error classification gap** — `corruptObjErrorInterpretingTransformer.TransformFromStorage` wraps *every* transformer error as `corruptObjectError{errType: untransformable}`, which causes `value.IsDataCorruption` to return `true` for errors that are not actual data corruption (e.g., `errUnsupported`, `errCanceled`, `errFormat` from the compression layer). KEP-6264 requires that only a failed CRC32C checksum (`errChecksum`) is treated as data corruption eligible for unsafe deletion. The fix is to consult `value.IsDataCorruption(err)` before wrapping, so non-corruption errors propagate unwrapped.

---

## 2. Target Files

| File | Change type |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | **Primary** — wire `WithCompression` and thread `CompressionConfiguration` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go` | **Primary** — add `CompressionConfiguration` field to `Config` |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | **Primary** — fix `corruptObjErrorInterpretingTransformer.TransformFromStorage` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go` | Tests |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | Tests |

---

## 3. Detailed Specification

### 3.1 `storagebackend/config.go` — Add `CompressionConfiguration` to `Config`

**Change:** Add one field to `Config`:

```go
import "k8s.io/apiserver/pkg/server/options/compressionconfig"

type Config struct {
    // ... existing fields unchanged ...

    // CompressionConfiguration controls per-resource storage compression.
    // A nil value compresses nothing but still enables reading framed values.
    // See KEP-6264.
    CompressionConfiguration *compressionconfig.CompressionConfiguration
}
```

**Invariants:**
- The field is a pointer; `nil` is the valid zero value and means "no compression config loaded" — the zero `compression.Rule{}` is used, which compresses nothing on write but still reads framed values.
- `NewDefaultConfig` must **not** set this field (leave it `nil`); callers that load a compression config file set it themselves.
- `ForResource` copies `Config` by value, so the pointer is shared — this is intentional and safe because `CompressionConfiguration` is read-only after construction.
- Do **not** add this field to `ConfigForResource`; it lives on `Config` and is inherited via embedding.

---

### 3.2 `storagebackend/factory/etcd3.go` — Wire `WithCompression` in `newETCD3Storage`

**Current code (lines 470–482, abridged):**
```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

versioner := storage.APIObjectVersioner{}
decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
    decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
}
store, err := etcd3.New(client, compactor, c.Codec, newFunc, newListFunc, reverseKeyFunc,
    c.Prefix, resourcePrefix, c.GroupResource, transformer, ...)
```

**Required change — insert `WithCompression` wrapping before the corrupt-object decorator:**

```go
import (
    "k8s.io/apiserver/pkg/storage/value/compression"
)

func newETCD3Storage(...) (storage.Interface, DestroyFunc, error) {
    // ... compactor, client setup unchanged ...

    transformer := c.Transformer
    if transformer == nil {
        transformer = identity.NewEncryptCheckTransformer()
    }

    // KEP-6264: unconditionally wrap with compression so every store can read
    // framed values. Writing is controlled by the Rule (zero Rule = no writes).
    // This must wrap the raw encryption transformer, before the corrupt-object
    // decorator, so that compression errors surface with their own classification.
    transformer = compression.WithCompression(
        transformer,
        c.CompressionConfiguration.RuleFor(c.GroupResource), // nil-safe
        c.GroupResource,
    )

    versioner := storage.APIObjectVersioner{}
    decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

    if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
        transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
        decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
    }
    store, err := etcd3.New(client, compactor, c.Codec, newFunc, newListFunc, reverseKeyFunc,
        c.Prefix, resourcePrefix, c.GroupResource, transformer, ...)
    // ... rest unchanged ...
}
```

**Invariants:**
- `compression.WithCompression` is called **unconditionally** — not gated on any feature flag, not gated on whether `CompressionConfiguration` is non-nil. The `nil`-safe `RuleFor` returns the zero `Rule{}` when `c.CompressionConfiguration` is nil, which disables writes but enables reads.
- The wrapping order is: `identity/encryption` → `compression.WithCompression` → (optionally) `WithCorruptObjErrorHandlingTransformer`. This order is mandatory: compression sits between encryption and the corrupt-object decorator so that compression errors are classified by the compression layer's own `DataCorruption()` method before the corrupt-object decorator sees them.
- `TransformToStorage` with a zero `Rule{}` must pass data through unchanged (no framing, no compression). This is already guaranteed by `compression.go`'s `willFrame` logic — the implementer must not add any condition that skips the `WithCompression` call when the rule is zero.
- `c.CompressionConfiguration.RuleFor(c.GroupResource)` is nil-safe because `RuleFor` has an explicit `if c == nil { return compression.Rule{} }` guard.
- No import cycle is introduced: `storagebackend/factory` already imports `k8s.io/apiserver/pkg/storage/value`; adding `k8s.io/apiserver/pkg/storage/value/compression` is a sub-package of the same module.

---

### 3.3 `etcd3/corrupt_obj_deleter.go` — Fix `corruptObjErrorInterpretingTransformer`

**Current code (lines 187–195):**
```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(
    ctx context.Context, data []byte, dataCtx value.Context,
) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        err = &corruptObjectError{err: err, errType: untransformable}
    }
    return out, stale, err
}
```

**Problem:** Every transformer error — including `errUnsupported` (intact frame, unknown algorithm), `errCanceled` (context deadline), and `errFormat` (malformed but intact frame) — is wrapped as `corruptObjectError{untransformable}`. The `corruptObjectDeleter.Get` and `corruptObjErrAggregator.Append` then treat all of these as candidates for unsafe deletion. But `value.IsDataCorruption` on a `corruptObjectError` returns `true` (because `corruptObjectError` has no `DataCorruption()` method, so the fallback `return err != nil` fires). This means a value stored with a newer compression algorithm (intact, just unsupported) could be unsafely deleted.

**Required change:**

```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(
    ctx context.Context, data []byte, dataCtx value.Context,
) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        // KEP-6264: only wrap as corruptObjectError when the error represents
        // actual data corruption (failed checksum). Errors that are not data
        // corruption — unsupported algorithm, context cancellation, malformed
        // but intact frame — must not be eligible for unsafe deletion.
        if value.IsDataCorruption(err) {
            err = &corruptObjectError{err: err, errType: untransformable}
        }
    }
    return out, stale, err
}
```

**Invariants:**
- `value.IsDataCorruption(err)` is the single gate. It returns `true` when `err` (or any error it wraps) has a `DataCorruption() bool` method that returns `true`, or when no such method exists (legacy path — pre-compression errors from encryption transformers that don't implement the interface).
- For compression errors specifically:
  - `errChecksum` → `readError.DataCorruption()` returns `true` → wrapped → eligible for unsafe deletion ✓
  - `errFormat` → `readError.DataCorruption()` returns `false` → **not** wrapped → not eligible ✓
  - `errUnsupported` → `readError.DataCorruption()` returns `false` → **not** wrapped → not eligible ✓
  - `errCanceled` → `readError.DataCorruption()` returns `false` → **not** wrapped → not eligible ✓
- For legacy encryption transformer errors (aescbc, KMS v1, identity) that do **not** implement `DataCorruption()`: `value.IsDataCorruption` returns `true` (the `err != nil` fallback). These continue to be wrapped as `corruptObjectError` — **backward compatibility is preserved**.
- The `corruptObjErrorInterpretingDecoder` is **not** changed. Decode errors are always `undecodable` and the classification question doesn't apply there (a decode error is always a corrupt object from the unsafe-deletion perspective).
- The `TODO` comment in the existing code ("right now any error is deemed as undecodable, in the future, we can apply some filter") is the exact hook this change fulfills for the transformer side.

---

## 4. Layering / Call-Stack Invariants

The transformer stack in `newETCD3Storage` after the change must be, from outermost to innermost:

```
[corruptObjErrorHandlingTransformer]  ← only when feature gate enabled
        ↓ wraps
[compression.transformer]             ← ALWAYS present (new)
        ↓ wraps
[identity / encryption transformer]   ← existing, from c.Transformer
```

**Read path** (`TransformFromStorage`, outermost first):
1. `corruptObjErrorHandlingTransformer.TransformFromStorage` calls inner
2. `compression.transformer.TransformFromStorage` calls inner, then calls `unframe(ctx, plain)`
3. `identity/encryption.TransformFromStorage` decrypts raw etcd bytes

**Write path** (`TransformToStorage`, outermost first):
1. `corruptObjErrorHandlingTransformer` passes through (no write logic)
2. `compression.transformer.TransformToStorage` optionally frames/compresses, then calls inner
3. `identity/encryption.TransformToStorage` encrypts

This ordering ensures:
- Compression errors carry their own `DataCorruption()` classification before the corrupt-object decorator sees them.
- A zero `Rule{}` (no compression config) produces zero write overhead — `willFrame` returns `false`, `TransformToStorage` calls the delegate directly.
- Reads always attempt `unframe`, which is a no-op for unframed values (first byte ≠ 0x00).

---

## 5. Edge Cases and Gotchas

| Scenario | Expected behavior | Why |
|---|---|---|
| `c.CompressionConfiguration == nil` | Zero `Rule{}` used; writes unframed; reads still handle framed values | `RuleFor` nil-guard |
| Value begins with `0x00` but is not a valid frame (legacy data) | `unframe` returns `errChecksum` (too short or bad CRC); `IsDataCorruption` → `true` | Frame discriminator check in `unframe` |
| Value written by newer apiserver with unknown algorithm | `errUnsupported`; `IsDataCorruption` → `false`; not eligible for unsafe deletion | `readError.DataCorruption()` |
| Context canceled while waiting for inflate budget | `errCanceled` wrapping `ctx.Err()`; `IsDataCorruption` → `false` | `readError.DataCorruption()` |
| Feature gate `AllowUnsafeMalformedObjectDeletion` disabled | `WithCorruptObjErrorHandlingTransformer` not called; compression still wired | Compression is unconditional |
| Feature gate enabled, checksum failure | `errChecksum` → `IsDataCorruption` → `true` → wrapped → unsafe deletion eligible | Correct path |
| Feature gate enabled, format error (intact but malformed frame) | `errFormat` → `IsDataCorruption` → `false` → **not** wrapped → list continues | Correct path |
| Encryption transformer error (no `DataCorruption()` method) | `IsDataCorruption` fallback → `true` → wrapped → backward compatible | Fallback in `value.IsDataCorruption` |
| `stale` flag from compression layer | Propagated correctly; `markStale` in `compression.transformer` ORs with delegate's stale | Existing logic, unchanged |
| `WithCompression` called with zero `Rule{}` and `enabled=false` | `TransformToStorage` skips framing; `TransformFromStorage` still calls `unframe` | `willFrame` returns `false`; `unframe` is always called |

---

## 6. Tests the Implementer Must Write or Update

### `storagebackend/factory/etcd3_test.go`
- **`TestNewETCD3StorageAlwaysInstallsCompression`**: construct a `ConfigForResource` with `CompressionConfiguration: nil`, call `newETCD3Storage`, write a deflate-framed value directly to etcd, read it back via the store — must succeed.
- **`TestNewETCD3StorageWithCompressionConfig`**: same but with a non-nil `CompressionConfiguration` that enables deflate for the test resource — write via store, verify the stored bytes are framed, read back correctly.
- **`TestNewETCD3StorageZeroRuleNoWriteOverhead`**: with nil config, `TransformToStorage` on a plain value must return the same bytes (no framing added).

### `etcd3/corrupt_obj_deleter_test.go`
- **`TestCorruptObjErrorInterpretingTransformer_ChecksumError`**: transformer returns an error where `value.IsDataCorruption` is `true` → must be wrapped as `corruptObjectError`.
- **`TestCorruptObjErrorInterpretingTransformer_FormatError`**: transformer returns an error where `value.IsDataCorruption`