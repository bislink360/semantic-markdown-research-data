# Handoff 1 — Implementation Plan: KEP-6264 Storage-Compressed Value Reading & Error Classification

---

## 1. Executive Summary

Two independent gaps exist in the current codebase:

1. **Wiring gap**: `compression.WithCompression` is fully implemented in `staging/src/k8s.io/apiserver/pkg/storage/value/compression/` and `compressionconfig.CompressionConfiguration.RuleFor()` is fully implemented in `staging/src/k8s.io/apiserver/pkg/server/options/compressionconfig/`, but **`newETCD3Storage` in `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` never calls either**. Every etcd3 store is therefore built without the compression transformer, so no store can read compressed values even though the compression package is complete.

2. **Error-classification gap**: `corruptObjErrorInterpretingTransformer.TransformFromStorage` (in `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`) wraps **every** transformer error as `corruptObjectError{errType: untransformable}` with no discrimination. When the compression layer returns `errUnsupported` (version-skew) or `errFormat` (malformed-but-intact frame), the corrupt-object wrapper promotes them to corruption, making them eligible for unsafe deletion via `DeleteOptions.ignoreStoreReadErrorWithClusterBreakingPotential`. KEP-6264 §"Error classification and version skew" explicitly forbids this: only `errChecksum` (failed CRC32C) is corruption; the other two classes must fail outright and must never be deletable.

---

## 2. Target Files

| File | Change type |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | **Primary wiring** — add `compression.WithCompression` call |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go` | **Config carrier** — add `CompressionConfig *compressionconfig.CompressionConfiguration` field to `Config` |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | **Error classification** — make `corruptObjErrorInterpretingTransformer` consult `value.IsDataCorruption` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go` | Tests for wiring inertness and compression read-back |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | Tests for KEP-6264 error classification |

Possibly also touched (read-only verification, no logic change needed):
- `staging/src/k8s.io/apiserver/pkg/storage/value/compression/compression.go` — already correct
- `staging/src/k8s.io/apiserver/pkg/server/options/compressionconfig/config.go` — already correct
- `staging/src/k8s.io/apiserver/pkg/storage/value/corruption.go` — already correct (`IsDataCorruption` already dispatches on `DataCorruption() bool`)

---

## 3. Change 1 — Wire `compression.WithCompression` into Every etcd3 Store

### 3a. Add `CompressionConfig` to `storagebackend.Config`

**File**: `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go`

Add one field to `Config`:

```go
import "k8s.io/apiserver/pkg/server/options/compressionconfig"

type Config struct {
    // ... existing fields unchanged ...

    // CompressionConfig, when non-nil, enables reading compressed values and
    // writing them for resources the configuration selects. When nil the write
    // path is inert and the read path still handles any framed values already
    // in etcd. A nil value is the correct default; callers that load
    // --storage-compression-config set this field.
    CompressionConfig *compressionconfig.CompressionConfiguration
}
```

**Invariants**:
- The zero value of `Config` (nil `CompressionConfig`) must produce a store that writes nothing compressed and reads unframed values unchanged — identical behaviour to today.
- `ConfigForResource` inherits the field through embedding; no change to `ForResource()` is needed.
- Do **not** add a `CompressionConfig` field to `ConfigForResource` separately; it must come from the embedded `Config`.

### 3b. Call `compression.WithCompression` in `newETCD3Storage`

**File**: `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`

Current code (lines 470–482, abridged):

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

**Required change** — insert the compression wrapper **before** the corrupt-object wrapper, so the layer order from outermost to innermost on read is:

```
corruptObjErrorInterpretingTransformer   ← outermost (optional, feature-gated)
  └─ compression.WithCompression         ← always present
       └─ encryption transformer (c.Transformer / identity)  ← innermost
```

Concretely:

```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

// Always install the compression layer, even when CompressionConfig is nil.
// The zero Rule compresses nothing on write; the read path handles any framed
// values already in etcd regardless of configuration. This is the KEP-6264
// requirement: "decompression is unconditional and cannot be disabled".
rule := c.CompressionConfig.RuleFor(c.GroupResource)  // nil-safe: returns zero Rule
transformer = compression.WithCompression(transformer, rule, c.GroupResource)

versioner := storage.APIObjectVersioner{}
decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
    decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
}
store, err := etcd3.New(...)
```

**Required imports to add**:
```go
"k8s.io/apiserver/pkg/storage/value/compression"
```

(`compressionconfig` is not needed here because `c.CompressionConfig` is already typed as `*compressionconfig.CompressionConfiguration` and `RuleFor` is called on it directly.)

### 3c. Invariants for Change 1

| # | Invariant | Source |
|---|---|---|
| I-1 | `compression.WithCompression` is called for **every** store, regardless of whether `CompressionConfig` is nil or whether the resource is selected. | KEP §"The read path": "The read side is installed whatever the configuration says." |
| I-2 | When `CompressionConfig` is nil, `RuleFor` returns the zero `Rule` (`Algorithm == AlgorithmNone`, `MinSize == 0`). The write path then frames nothing and emits no metrics. | KEP §"Inertness" test requirement; `compressionconfig.CompressionConfiguration.RuleFor` is nil-safe by design. |
| I-3 | The compression wrapper sits **inside** (i.e., wraps) the encryption transformer and **outside** (i.e., is wrapped by) the corrupt-object error interpreter. On write: compress → encrypt. On read: decrypt → decompress. | KEP §"The ordering of compression and encryption". |
| I-4 | The write path is inert with no config file. Stored bytes must be byte-identical to pre-feature bytes when `CompressionConfig` is nil. `TestDefaultStorageEncoding` and `TestEtcdStoragePath` must continue to pass without modification. | KEP §"Upgrade is a no-op." |
| I-5 | A store built with a nil `CompressionConfig` must still successfully read back values that were framed by a store built with a non-nil config. The read path never consults the policy. | KEP §"The read path": "a value framed by any apiserver has to be readable by every apiserver of that version or newer under any flags." |
| I-6 | `compression.WithCompression` calls `RegisterMetrics()` internally; the factory must not call it separately. | Existing `compression.go` line 48. |

---

## 4. Change 2 — KEP-6264 Error Classification in `corruptObjErrorInterpretingTransformer`

### 4a. The Problem

`corruptObjErrorInterpretingTransformer.TransformFromStorage` currently does:

```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(
    ctx context.Context, data []byte, dataCtx value.Context,
) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        err = &corruptObjectError{err: err, errType: untransformable}  // ← wraps ALL errors
    }
    return out, stale, err
}
```

When the compression layer returns `errUnsupported` or `errFormat` (both wrapped in `*readError` with `DataCorruption() bool` returning `false`), this wrapper promotes them to `corruptObjectError`. The `corruptObjErrAggregator.Append` then calls `errors.As(err, &corruptObjErr)` which succeeds, and the object becomes eligible for unsafe deletion. This violates KEP-6264 §"Error classification and version skew":

> "Neither of the last two [unsupported algorithm, malformed frame] is reported as corruption, because unsafe deletion would destroy an object a correct binary can read. Those reads fail outright instead."

### 4b. The Fix

**File**: `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`

Replace the unconditional wrap with a `value.IsDataCorruption` gate:

```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(
    ctx context.Context, data []byte, dataCtx value.Context,
) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        // Only wrap as corruptObjectError when the layer that produced the
        // error has classified it as actual data corruption (e.g. a failed
        // CRC32C checksum). Errors that implement DataCorruption() bool and
        // return false — specifically compression's errUnsupported (version
        // skew) and errFormat (malformed-but-intact frame) — must not be
        // wrapped, because unsafe deletion would destroy an object a newer or
        // fixed apiserver can still read. See KEP-6264 §"Error classification
        // and version skew".
        if value.IsDataCorruption(err) {
            err = &corruptObjectError{err: err, errType: untransformable}
        }
    }
    return out, stale, err
}
```

**Required imports**: `value.IsDataCorruption` is already in scope via the existing `"k8s.io/apiserver/pkg/storage/value"` import.

### 4c. Invariants for Change 2

| # | Invariant | Source |
|---|---|---|
| I-7 | A `*readError` with `sentinel == errChecksum` has `DataCorruption() == true`. `value.IsDataCorruption` returns `true`. The wrapper promotes it to `corruptObjectError`. Unsafe deletion is permitted. | KEP §"Error classification": "A checksum mismatch means the stored bytes were damaged. It is reported as a `CorruptObjError`." |
| I-8 | A `*readError` with `sentinel == errUnsupported` has `DataCorruption() == false`. `value.IsDataCorruption` returns `false`. The wrapper does **not** promote it. The error propagates unwrapped. `corruptObjErrAggregator.Append` sees a non-`corruptObjectError` and sets `abortErr`, aborting the LIST. Unsafe deletion is refused. | KEP §"Error classification": "An unsupported algorithm behind a valid checksum was written by a newer apiserver… Neither of the last two is reported as corruption." |
| I-9 | A `*readError` with `sentinel == errFormat` has `DataCorruption() == false`. Same path as I-8. Unsafe deletion is refused. | KEP §"Error classification": "A malformed frame behind a valid checksum was produced by this layer, since nothing else writes a leading `0x00`, so it is a bug rather than damage." |
| I-10 | A `*readError` with `sentinel == errCanceled` has `DataCorruption() == false` (it wraps `ctx.Err()`, not `errChecksum`). The wrapper does not promote it. The context error propagates as a plain cancellation. | KEP §"Corruption is recoverable and nothing else is": "A read abandoned while waiting for an inflation slot returns a plain context error, which must not be reported as corruption either." |
| I-11 | Errors from the encryption layer beneath the compression layer that do **not** implement `DataCorruption() bool` are treated as corruption by `value.IsDataCorruption` (the fallback `return err != nil`). This preserves the existing KEP-3926 behaviour for encryption errors. | `value/corruption.go` line 31: `return err != nil`. |
| I-12 | The `corruptObjErrorInterpretingDecoder` is unchanged. Decode errors remain unconditionally wrapped as `corruptObjectError{errType: undecodable}`. Only the transformer wrapper changes. | Scope of this task. |
| I-13 | The `corruptObjErrAggregator` is unchanged. It already correctly aborts on non-`corruptObjectError` errors (line 105: `a.abortErr = err; return true`). After Change 2, `errUnsupported` and `errFormat` reach it unwrapped and trigger the abort path. | Existing code is correct once the wrapper is fixed. |

---

## 5. Interaction Between the Two Changes

The layer order after both changes, when `AllowUnsafeMalformedObjectDeletion` is enabled:

```
TransformFromStorage call chain (read direction, outermost first):

corruptObjErrorInterpretingTransformer.TransformFromStorage
  │  calls delegate:
  └─ compression.WithCompression.TransformFromStorage
       │  calls delegate:
       └─ encryption transformer (identity / aescbc / aesgcm / kms)
            │  returns (plaintext, stale, err)
       ← compression unframes plaintext; on error returns *readError
  ← corruptObjErrorInterpretingTransformer checks value.IsDataCorruption(err):
       errChecksum  → wraps as corruptObjectError  → eligible for unsafe deletion
       errUnsupported → passes through unwrapped   → LIST aborts, no deletion
       errFormat    → passes through unwrapped      → LIST aborts, no deletion
       errCanceled  → passes through unwrapped      → context cancellation
       encryption err (