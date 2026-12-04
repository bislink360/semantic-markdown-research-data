# Handoff 1 — Implementation Plan: KEP-6264 Unconditional Compressed-Value Reading & Error Classification

---

## 0. Executive Summary

Two independent but related gaps must be closed:

1. **Read gap** — `newETCD3Storage` in `factory/etcd3.go` never wraps the transformer with `compression.WithCompression(…)`, so framed values written by any apiserver with compression enabled cannot be decoded by stores that lack the wrapper. The spec mandates that decompression is **unconditional and configuration-independent**: the read side must be installed on every store regardless of flags or policy.

2. **Error-classification gap** — `corruptObjErrorInterpretingTransformer.TransformFromStorage` (in `corrupt_obj_deleter.go`) wraps **every** transformer error as a `corruptObjectError`, including `errFormat` and `errUnsupported` errors from the compression layer that the spec explicitly says must **not** be treated as corruption. Only `errChecksum` (i.e. `value.IsDataCorruption(err) == true`) qualifies for unsafe deletion.

---

## 1. Specification Invariants the Implementer Must Obey

All of the following are drawn verbatim from the KEP-6264 spec sections read above.

### 1.1 Read Path (§ "The read path")
> *"Decompression is unconditional and driven by the format alone. The read side is installed whatever the configuration says, because read support must never depend on configuration."*

- `compression.WithCompression` **must** be applied to the transformer for every etcd3 store, even when no `--storage-compression-config` flag is present and even when the resulting `Rule` is the zero value (compresses nothing).
- A zero `Rule` passed to `WithCompression` produces a transformer that writes nothing framed but can read any framed value. This is the correct default.
- Non-framed bytes (first byte ≠ `0x00`) are returned unchanged by `unframe`, so installing the wrapper on a store that has never written compressed values is a no-op on the read path.

### 1.2 Write Inertness by Default (§ "The write path", § "The read path")
> *"Inertness by default comes from the write side consulting the policy, and from the read side returning non-framed bytes unchanged."*

- Installing `WithCompression` with a zero `Rule` must **not** cause any write-side framing. The `transformer.willFrame` predicate returns `false` for a zero Rule (because `enabled == false` and the data does not begin with `0x00`), so `TransformToStorage` passes data through to the delegate unchanged.
- The staleness signal (`markStale`) also returns `false` for a zero Rule on unframed data, so no spurious rewrites occur.

### 1.3 Transformer Layering Order (§ "The ordering of compression and encryption")
> Compression wraps the delegate (encryption) transformer: compress → encrypt on write; decrypt → decompress on read.

- `WithCompression(delegate, rule, gr)` must be called with the **existing** transformer (identity or encryption) as `delegate`. The result replaces the transformer passed to `etcd3.New(…)`.
- The `AllowUnsafeMalformedObjectDeletion` wrapping (`WithCorruptObjErrorHandlingTransformer`) must be applied **after** `WithCompression`, so the error-interpreting layer sees errors that have already been classified by the compression layer.

### 1.4 Error Classification (§ "Error classification and version skew")
> *"A checksum mismatch means the stored bytes were damaged. It is reported as a `CorruptObjError`… An unsupported algorithm behind a valid checksum… [and] a malformed frame behind a valid checksum… Neither of the last two is reported as corruption, because unsafe deletion would destroy an object a correct binary can read."*

The three classes and their required handling:

| Condition | `readError.sentinel` | `DataCorruption()` | Required action |
|---|---|---|---|
| Checksum mismatch | `errChecksum` | `true` | Wrap as `corruptObjectError` → eligible for unsafe deletion |
| Unsupported algorithm (valid checksum) | `errUnsupported` | `false` | Fail outright; do NOT wrap as corrupt |
| Malformed frame (valid checksum) | `errFormat` | `false` | Fail outright; do NOT wrap as corrupt |
| Context canceled waiting for inflate slot | `errCanceled` | `false` | Fail outright; do NOT wrap as corrupt |

The `readError.DataCorruption()` method already encodes this: it returns `true` only when `errors.Is(e.sentinel, errChecksum)`.

`value.IsDataCorruption(err)` is the correct gate: it calls `DataCorruption()` if the error implements it, and falls back to `err != nil` for errors that don't implement the interface (preserving KEP-3926 backward compatibility for non-compression errors).

### 1.5 LIST Abort Behavior (§ "Error classification and version skew")
> *"A LIST aborts on the first such value rather than skipping it, so a single bad value fails the whole list."*

- `errFormat` and `errUnsupported` errors from the compression layer must propagate as non-`corruptObjectError` errors so that `corruptObjErrAggregator.Append` hits its `abortErr = err` branch (not the `corruptObjErr` branch), causing the list to abort immediately.

---

## 2. Target Files

| File | Change type |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | **Primary** — wire `WithCompression` |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | **Primary** — fix error classification gate |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go` | Tests for both changes |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | Tests for classification fix |

---

## 3. Detailed Change Specifications

### 3.1 `factory/etcd3.go` — Wire `WithCompression` Unconditionally

**Location:** `newETCD3Storage` function (lines 455–504).

**Current code (simplified):**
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
store, err := etcd3.New(client, compactor, c.Codec, newFunc, newListFunc,
    reverseKeyFunc, c.Prefix, resourcePrefix, c.GroupResource,
    transformer, c.LeaseManagerConfig, decoder, versioner)
```

**Required change:**

After resolving the base transformer (identity or encryption) and **before** applying the `AllowUnsafeMalformedObjectDeletion` wrapper, wrap with `compression.WithCompression`:

```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

// Unconditional: the read side must be installed regardless of configuration.
// A zero Rule (when c.CompressionConfig is nil or has no entry for this
// resource) compresses nothing on write but can decode any framed value.
rule := c.CompressionConfig.RuleFor(c.GroupResource)
transformer = compression.WithCompression(transformer, rule, c.GroupResource)

versioner := storage.APIObjectVersioner{}
decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
    decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
}
```

**Required import additions to `factory/etcd3.go`:**
```go
"k8s.io/apiserver/pkg/storage/value/compression"
```

**`ConfigForResource` must carry `CompressionConfig`:**

`storagebackend.ConfigForResource` (in `config.go`) does not currently have a `CompressionConfig` field. The implementer must add:

```go
// In storagebackend/config.go, ConfigForResource:
CompressionConfig *compressionconfig.CompressionConfiguration
```

This field is a pointer; `nil` is valid and means "no compression config" — `RuleFor` on a nil `*CompressionConfiguration` already returns the zero `Rule` (see `compressionconfig/config.go` line 82: `if c == nil { return compression.Rule{} }`).

The import needed in `config.go`:
```go
"k8s.io/apiserver/pkg/server/options/compressionconfig"
```

> **Cycle check:** Verify there is no import cycle between `storagebackend` and `compressionconfig`. If a cycle exists, the `CompressionConfig` field should instead be typed as `interface{ RuleFor(schema.GroupResource) compression.Rule }` or the `RuleFor` result (`compression.Rule`) should be stored directly on `ConfigForResource` as `CompressionRule compression.Rule`, eliminating the dependency. The implementer must check `go.mod` and existing imports before choosing the approach.

**Layering invariant:** The final transformer stack from innermost to outermost must be:
```
identity/encryption  ←  compression.WithCompression  ←  [corruptObjErrorInterpretingTransformer if feature enabled]
```

### 3.2 `corrupt_obj_deleter.go` — Fix Error Classification in `corruptObjErrorInterpretingTransformer`

**Location:** `corruptObjErrorInterpretingTransformer.TransformFromStorage` (lines 187–195).

**Current code:**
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

**Problem:** Every transformer error is unconditionally wrapped as `corruptObjectError{errType: untransformable}`, which makes it eligible for unsafe deletion. The spec requires that only checksum-mismatch errors (where `value.IsDataCorruption(err) == true`) are treated as corruption.

**Required change:**
```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(
    ctx context.Context, data []byte, dataCtx value.Context,
) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        // Only a checksum mismatch means the stored bytes are damaged and
        // unsafe deletion is an acceptable recovery (KEP-6264 §"Error
        // classification and version skew"). An unsupported algorithm or a
        // malformed frame behind a valid checksum must not be treated as
        // corruption: unsafe deletion would destroy an object a correct or
        // newer binary can still read.
        if value.IsDataCorruption(err) {
            err = &corruptObjectError{err: err, errType: untransformable}
        }
        // Non-corruption errors propagate as-is, causing LIST to abort
        // rather than skip the object.
    }
    return out, stale, err
}
```

**Required import addition to `corrupt_obj_deleter.go`:**
```go
"k8s.io/apiserver/pkg/storage/value"
```

(Check whether `value` is already imported; it is already present via `"k8s.io/apiserver/pkg/storage/value"` in the existing import block — line 32 — so no new import is needed.)

---

## 4. Invariants That Must Be Preserved

### 4.1 Zero-Rule Write Inertness
- A store created with `compression.WithCompression(delegate, compression.Rule{}, gr)` must produce **byte-identical** output to a store using `delegate` directly, for all inputs that do not begin with `0x00`.
- Inputs beginning with `0x00` are escaped into a `storedFrame` regardless of the Rule. This is correct and required by the write-path spec.
- No existing test that checks stored byte content should break.

### 4.2 Stale Flag Correctness
- `markStale` returns `false` for a zero Rule on unframed data. No spurious `GuaranteedUpdate` rewrites must occur.
- `markStale` returns `true` for a zero Rule on framed data (because `willFrame` returns `false` but the data is framed). This is correct: a framed value stored under a previous configuration should be rewritten bare when the Rule no longer selects it.

### 4.3 Transformer Stack Order
- `WithCompression` must sit **between** the base transformer and `WithCorruptObjErrorHandlingTransformer`.
- Reversing the order would cause the error-interpreting layer to see raw encryption errors (which have no `DataCorruption()` method and thus fall back to `IsDataCorruption → true`), incorrectly marking every decryption failure as corruption.

### 4.4 `corruptObjErrAggregator` Abort Behavior
- After the fix, a `errFormat` or `errUnsupported` error from the compression layer will **not** be wrapped as `corruptObjectError`, so `corruptObjErrAggregator.Append` will hit the `a.abortErr = err; return true` branch, aborting the list immediately. This matches the spec's "LIST aborts on the first such value" requirement.
- A `errChecksum` error **will** be wrapped as `corruptObjectError`, so the aggregator will collect it (up to `maxCorruptObjErrsToAggregate = 100`) and continue listing. This is the correct behavior for genuine corruption.

### 4.5 `value.IsDataCorruption` Fallback
- For transformer errors that do not implement `DataCorruption() bool` (e.g., network errors, KMS errors), `value.IsDataCorruption` returns `true` (the `err != nil` fallback). This preserves KEP-3926 backward compatibility: pre-existing non-compression transform failures continue to be treated as corruption.
- The implementer must not change `value.IsDataCorruption` itself.

### 4.6 `ConfigForResource` Nil Safety
- `c.CompressionConfig` may be `nil` in all existing call sites that do not set it. `compressionconfig.(*CompressionConfiguration).RuleFor` already handles `nil` receiver by returning `compression.Rule{}`. No nil-check is needed at the call site in `newETCD3Storage`.

### 4.7 No Feature Gate on Read
- The `WithCompression` wrapping must **not** be gated on any feature flag. The spec is explicit: "The read side is installed whatever the configuration says." Gating it would strand data when a flag is dropped.

---

## 5. Required Test Coverage

### 5.1 `factory/etcd3_test.go`
- **Test: compression wrapper is always present.** Create a store with `CompressionConfig: nil` (zero Rule). Write a value through the store. Manually construct a `storedFrame` or `deflateFrame` of the same plaintext and write it directly to etcd. Read it back through the store. Assert the decoded object matches. This proves the read side is installed even with no config.
- **Test: zero Rule does not frame writes.** Write a value through a store with `CompressionConfig: nil`. Read the raw bytes from etcd. Assert the first byte is not `0x00` (no frame was added).
- **