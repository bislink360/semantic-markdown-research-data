# Handoff 1 — Implementation Plan

## KEP-6264: Wire Unconditional Compression Reading + Enforce Read-Error Classification for Unsafe Deletion

---

## 1. Executive Summary

Two independent but related changes are required:

1. **Compression wiring** — Every etcd3 store must have `compression.WithCompression` installed on its transformer, unconditionally, so that any value written by a compression-enabled apiserver can be read back by any apiserver (including one with compression disabled). The `WithCompression` wrapper already handles the "read always, write only when configured" contract; the gap is that `newETCD3Storage` never installs it.

2. **KEP-6264 read-error classification** — The `corruptObjErrorInterpretingTransformer` in `corrupt_obj_deleter.go` wraps *every* `TransformFromStorage` error as a `corruptObjectError` (type `untransformable`), which causes `value.IsDataCorruption` to return `true` for errors that are **not** actual data corruption (e.g., `errFormat`, `errUnsupported`, `errCanceled` from the compression layer). The fix is to consult `value.IsDataCorruption` before wrapping, so that only genuine corruption errors trigger unsafe deletion eligibility.

---

## 2. Target Files

| File | Change type |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | **Primary** — wire `compression.WithCompression` into `newETCD3Storage` |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | **Primary** — fix `corruptObjErrorInterpretingTransformer.TransformFromStorage` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go` | **Test** — add/extend tests for compression wiring |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | **Test** — add tests for KEP-6264 classification |

---

## 3. Change 1 — Wire `compression.WithCompression` Unconditionally

### 3.1 Location

`staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`, function `newETCD3Storage` (lines 455–504).

### 3.2 Current state

```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}
// ... AllowUnsafeMalformedObjectDeletion wrapping ...
store, err := etcd3.New(..., transformer, ...)
```

`compression.WithCompression` is **never called** here. The only place it is called today is in `compressionconfig` tests and in the `compressionconfig` package itself (as documentation of the intended call site). No production code path installs it.

### 3.3 Required change

After the `transformer` is resolved (and before the `AllowUnsafeMalformedObjectDeletion` wrapping), wrap it with `compression.WithCompression` using the zero `compression.Rule{}` when no `CompressionConfiguration` is available, or `c.CompressionConfig.RuleFor(c.GroupResource)` when one is present.

**Concretely:**

```go
// Resolve base transformer
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

// Always install the compression layer so framed values written by any
// apiserver (including one with compression enabled) can be read back.
// The zero Rule compresses nothing on write; reading is unconditional.
compressionRule := compression.Rule{} // zero = no writes compressed
if c.CompressionConfig != nil {
    compressionRule = c.CompressionConfig.RuleFor(c.GroupResource)
}
transformer = compression.WithCompression(transformer, compressionRule, c.GroupResource)

// AllowUnsafeMalformedObjectDeletion wrapping (existing, unchanged)
if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
    ...
}
```

### 3.4 `storagebackend.ConfigForResource` must carry `CompressionConfig`

`ConfigForResource` embeds `Config` (in `storagebackend/config.go`). `Config` does **not** currently have a `CompressionConfig` field. The implementer must add one:

```go
// In staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go, Config struct:
// CompressionConfig, if non-nil, selects per-resource compression rules.
// A nil value installs the compression reader with the zero Rule (no writes compressed).
CompressionConfig *compressionconfig.CompressionConfiguration
```

**Import note:** `compressionconfig` is in `k8s.io/apiserver/pkg/server/options/compressionconfig`. To avoid an import cycle (`storagebackend` → `server/options`), the field type must be an interface or the `CompressionConfiguration` type must be moved/extracted. The cleanest approach consistent with the existing code is to define a minimal interface in `storagebackend/config.go`:

```go
// CompressionRuleProvider returns the compression Rule for a GroupResource.
type CompressionRuleProvider interface {
    RuleFor(gr schema.GroupResource) compression.Rule
}
```

Then `Config` holds:
```go
CompressionConfig CompressionRuleProvider // nil = zero Rule for all resources
```

`compressionconfig.CompressionConfiguration` already satisfies this interface (it has `RuleFor`). A nil `CompressionRuleProvider` means the zero Rule everywhere.

### 3.5 Required imports in `factory/etcd3.go`

```go
"k8s.io/apiserver/pkg/storage/value/compression"
```

(`compression.WithCompression`, `compression.Rule`)

### 3.6 Invariants that must be preserved

- **Write inertness**: When `CompressionConfig` is nil or `RuleFor` returns the zero `Rule{}`, `TransformToStorage` must pass bytes through unchanged (no framing). This is already guaranteed by `compression.WithCompression` with a zero Rule — the `willFrame` predicate returns false for all non-framed input, and `TransformToStorage` calls `t.delegate.TransformToStorage(ctx, data, dataCtx)` directly.
- **Read universality**: `TransformFromStorage` must succeed for both framed and unframed values regardless of the Rule. This is already guaranteed by `unframe` returning `(data, unframed, nil)` for any byte slice that doesn't start with `0x00`.
- **Decorator order**: The compression layer must wrap the encryption/identity transformer, not the other way around. The order must be: `compression.WithCompression(encryptionTransformer, rule, gr)`. The `AllowUnsafeMalformedObjectDeletion` wrapper goes on the outside of the compression wrapper (outermost layer), so the error it sees is already a compression read error.
- **No double-wrapping**: If the caller of `newETCD3Storage` has already wrapped the transformer with `WithCompression` (which no current caller does), wrapping again would be wrong. Since no current caller does this, the factory is the single installation point.
- **Nil safety**: A nil `c.Transformer` already falls back to `identity.NewEncryptCheckTransformer()`. The compression wrapper must be applied after that fallback, never to nil.

---

## 4. Change 2 — KEP-6264 Read-Error Classification in `corruptObjErrorInterpretingTransformer`

### 4.1 Location

`staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`, lines 187–195.

### 4.2 Current state

```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(ctx context.Context, data []byte, dataCtx value.Context) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        err = &corruptObjectError{err: err, errType: untransformable}
    }
    return out, stale, err
}
```

**Problem**: Every error — including `errFormat` (malformed frame), `errUnsupported` (unknown algorithm, possibly written by a newer apiserver), and `errCanceled` (context deadline) — is wrapped as `corruptObjectError{errType: untransformable}`. When `value.IsDataCorruption` is called on this wrapped error, it returns `true` (because `corruptObjectError` has no `DataCorruption()` method, so `IsDataCorruption` falls back to `err != nil → true`). This means a value with an unsupported compression algorithm or a canceled context would be eligible for unsafe deletion — which is wrong.

### 4.3 Required change

Consult `value.IsDataCorruption(err)` before wrapping. Only wrap as `corruptObjectError` when the underlying error is genuine data corruption:

```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(ctx context.Context, data []byte, dataCtx value.Context) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        // Only errors that represent genuinely damaged bytes are eligible for
        // unsafe deletion. KEP-6264: errFormat, errUnsupported and errCanceled
        // from the compression layer set DataCorruption() = false; wrapping
        // them as corruptObjectError would allow deleting a value that a
        // newer or fixed apiserver can still read.
        if value.IsDataCorruption(err) {
            err = &corruptObjectError{err: err, errType: untransformable}
        }
    }
    return out, stale, err
}
```

### 4.4 Invariants that must be preserved

- **`errChecksum` → corruption = true**: A frame that fails its CRC32C checksum has `DataCorruption() = true` (see `format.go` line 132). It must still be wrapped as `corruptObjectError` and remain eligible for unsafe deletion.
- **`errFormat` → corruption = false**: A frame that passes its checksum but doesn't parse (bad magic, invalid declared length, stream length mismatch) has `DataCorruption() = false`. It must **not** be wrapped as `corruptObjectError`. An intact frame with a format error could be readable by a fixed apiserver.
- **`errUnsupported` → corruption = false**: A frame with an unknown algorithm ID has `DataCorruption() = false`. It must **not** be wrapped. It was written by a newer apiserver and will be readable after upgrade.
- **`errCanceled` → corruption = false**: A context cancellation during inflate has `DataCorruption() = false` (the `readError` wraps `ctx.Err()` as cause, and `errCanceled` is not `errChecksum`). It must **not** be wrapped.
- **Encryption errors (no `DataCorruption` method)**: Errors from the encryption transformer (KMS, AES-CBC, etc.) that do not implement `DataCorruption()` fall back to `IsDataCorruption(err) = true` (the existing KEP-3926 behavior). These must still be wrapped as `corruptObjectError`. The new code must not break this.
- **`stale` passthrough**: The `stale` bool must be returned unchanged regardless of whether the error is wrapped.
- **`out` passthrough on error**: When `err != nil`, `out` is typically nil/zero; it must be returned as-is.

### 4.5 The `value.IsDataCorruption` contract (do not change)

`value.IsDataCorruption` in `corruption.go`:
```go
func IsDataCorruption(err error) bool {
    var c interface{ DataCorruption() bool }
    if errors.As(err, &c) {
        return c.DataCorruption()
    }
    return err != nil
}
```
- If the error (or any error it wraps) implements `DataCorruption() bool`, that method's return value is authoritative.
- Otherwise, any non-nil error is treated as corruption (KEP-3926 backward compatibility).
- **Do not modify this function.**

---

## 5. Interaction Between the Two Changes

The decorator order in `newETCD3Storage` after both changes is:

```
corruptObjErrorInterpretingTransformer   ← outermost (AllowUnsafeMalformedObjectDeletion only)
  └─ compression.WithCompression         ← always installed (Change 1)
       └─ encryption transformer         ← identity / AES / KMS
```

When `TransformFromStorage` is called:
1. `corruptObjErrorInterpretingTransformer` calls its delegate.
2. The compression transformer calls the encryption transformer, then calls `unframe`.
3. If `unframe` returns `errChecksum`, `compression.transformer.TransformFromStorage` returns that error (as a `*readError` with `DataCorruption() = true`).
4. `corruptObjErrorInterpretingTransformer` calls `value.IsDataCorruption` → `true` → wraps as `corruptObjectError`.
5. If `unframe` returns `errFormat` or `errUnsupported`, `DataCorruption() = false` → not wrapped → caller sees the raw compression error.

This is the correct KEP-6264 behavior.

---

## 6. Edge Cases and Gotchas

| Scenario | Expected behavior | Risk if wrong |
|---|---|---|
| Value written without compression (no `0x00` prefix) | `unframe` returns `(data, unframed, nil)` — passes through | None; already correct |
| Value written with compression enabled, read with compression disabled (zero Rule) | `unframe` decodes the frame; `markStale` returns true (rewrite needed) | If compression not wired, read fails with codec error |
| Value starts with `0x00` legitimately (escaped) | `storedFrame` wraps it; `unframe` unwraps it | If compression not wired, codec sees `0x00` prefix and fails |
| `AllowUnsafeMalformedObjectDeletion` = false | `corruptObjErrorInterpretingTransformer` is not installed; Change 2 has no effect | None |
| `AllowUnsafeMalformedObjectDeletion` = true, checksum failure | Must still be eligible for unsafe deletion | Regression if `IsDataCorruption` check is inverted |
| `AllowUnsafeMalformedObjectDeletion` = true, unknown algorithm | Must NOT be eligible for unsafe deletion | Data loss if incorrectly wrapped |
| Context canceled during inflate | Must NOT be eligible for unsafe deletion | Spurious unsafe deletion under load |
| Encryption error (no `DataCorruption` method) | Must still be eligible (KEP-3926 compat) | Regression if `IsDataCorruption` check breaks the fallback |
| `CompressionConfig` is nil | Zero Rule installed; no writes compressed; reads work | Panic if nil not handled |
| Double-call to `compression.RegisterMetrics` | `sync.Once` inside `RegisterMetrics` makes it idempotent | None |

---

## 7. Test Requirements

### 7.1 `factory/etcd3_test.go` (or new `factory/compression_test.go`)

- **TestCompressionAlwaysWired**: Call `newETCD3Storage` with `c.CompressionConfig = nil`. Write a deflate-framed value directly into etcd (bypassing the transformer). Read it back via the store. Assert no error and correct plaintext.
- **TestCompressionZeroRuleDoesNotFrame**: Call `newETCD3Storage` with `c.CompressionConfig = nil`. Write a value via `store.Create`. Assert the raw bytes in etcd do NOT start with `0x00` (no framing when Rule is zero).
- **TestCompressionRuleFromConfig**: Call `newETCD3Storage` with a `Com