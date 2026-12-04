# Handoff 1 — Implementation Plan
## KEP-6264: Unconditional Compressed-Value Reading + KEP-3926 Error Classification

---

## 0. Executive Summary

Two independent but related wiring gaps must be closed:

1. **Read-path gap**: Every etcd3 store must have `compression.WithCompression` installed on its transformer chain unconditionally (regardless of whether any compression policy is configured), so that values framed by any apiserver are readable by every apiserver of this version or newer under any flags.

2. **Error-classification gap**: `corruptObjErrorInterpretingTransformer` currently wraps *every* transformer error as a `corruptObjectError` (eligible for unsafe deletion). It must instead consult `value.IsDataCorruption` and only promote errors that are genuine data corruption (checksum mismatch). Errors from an unsupported algorithm or a malformed-but-intact frame must **not** be classified as corruption, because unsafe deletion would destroy an object a correct binary can still read.

---

## 1. Target Files

| File | Role |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | **Primary change site 1** — `newETCD3Storage` must wrap the transformer with `compression.WithCompression` before any other decoration |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | **Primary change site 2** — `corruptObjErrorInterpretingTransformer.TransformFromStorage` must gate on `value.IsDataCorruption` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go` | May need a `CompressionRule` field on `ConfigForResource` if the rule is threaded through config (see §3) |
| `staging/src/k8s.io/apiserver/pkg/server/options/compressionconfig/config.go` | Provides `RuleFor(gr)` — must be called at store-construction time |
| `staging/src/k8s.io/apiserver/pkg/storage/value/compression/compression.go` | Read-only reference — `WithCompression` is the function to call |
| `staging/src/k8s.io/apiserver/pkg/storage/value/compression/rule.go` | Read-only reference — `Rule{}` (zero value) is the inert/no-op rule |
| `staging/src/k8s.io/apiserver/pkg/storage/value/corruption.go` | Read-only reference — `value.IsDataCorruption` is the gate function |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | Test update required |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go` | Test update required |

---

## 2. Specification Invariants the Implementer Must Obey

These are hard requirements extracted directly from the KEP-6264 spec. Violating any one of them is a correctness bug.

### 2.1 Read Path — Unconditional Installation

> *"Decompression is unconditional and driven by the format alone. The read side is installed whatever the configuration says, because read support must never depend on configuration."*

**Rule**: `compression.WithCompression` **must** be called on every transformer that reaches an etcd3 store, even when:
- `--storage-compression-config` flag is absent
- The `Rule` for the resource is `AlgorithmNone`
- The `ConfigForResource` carries no compression policy at all

The zero-value `Rule{}` (`AlgorithmNone`, `MinSize: 0`) is the correct inert rule. `WithCompression(delegate, Rule{}, gr)` compresses nothing on write but still decompresses framed values on read. This is the required default behaviour.

**Rule**: The write path is inert by default. A cluster that upgrades and takes no action stores byte-identical values to before. Inertness comes from the write side consulting the policy (zero Rule → no framing), not from the read side being absent.

**Rule**: The read path can never be deprecated or made conditional. Once any release writes a frame, every subsequent release must read it, forever.

### 2.2 Decorator Ordering — Compress-Before-Encrypt

> *"Compression must occur strictly inside encryption."*

**Rule**: `compression.WithCompression` must wrap the base transformer **before** `WithCorruptObjErrorHandlingTransformer` wraps it. The correct layering from outermost to innermost is:

```
corruptObjErrorInterpretingTransformer
  └── compression.WithCompression (transformer)
        └── base transformer (identity / encryption chain)
```

On write: compression sees plaintext → delegates to encryption.  
On read: encryption runs first (delegate) → compression decompresses → corrupt-obj wrapper sees the final error.

**Rule**: The corrupt-obj wrapper must sit **outside** the compression wrapper so that compression errors propagate upward to it for classification.

### 2.3 Error Classification — Three Classes, Decided in Order

> *"A read failure in this layer falls into one of three classes, decided in this order: checksum mismatch → CorruptObjError; unsupported algorithm behind valid checksum → fail outright (not corruption); malformed frame behind valid checksum → fail outright (not corruption)."*

**Rule**: `corruptObjErrorInterpretingTransformer.TransformFromStorage` must call `value.IsDataCorruption(err)` on the error returned by its inner transformer. Only when `IsDataCorruption` returns `true` may it wrap the error as `corruptObjectError{errType: untransformable}`. When `IsDataCorruption` returns `false`, the error must be returned **unwrapped** (or wrapped in a non-`corruptObjectError` type) so that the unsafe-deletion path never sees it as a deletion candidate.

**Rule**: `value.IsDataCorruption` already implements the correct three-class logic via the `DataCorruption() bool` method on `readError` in `format.go`:
- `errChecksum` → `DataCorruption() = true` → promote to `corruptObjectError`
- `errUnsupported` → `DataCorruption() = false` → pass through unwrapped
- `errFormat` → `DataCorruption() = false` → pass through unwrapped
- `errCanceled` (context) → `DataCorruption() = false` → pass through unwrapped

**Rule**: Unsafe deletion (`DeleteOptions.ignoreStoreReadErrorWithClusterBreakingPotential`) must be refused for objects whose read fails with `errUnsupported` or `errFormat`. These objects are undamaged and readable by a correct binary.

**Rule**: A LIST aborts on the first non-corruption read error. The `corruptObjErrAggregator.Append` already implements this: it only continues aggregating on `corruptObjectError`; any other error sets `abortErr` and returns `true` (abort). This behaviour must be preserved.

### 2.4 Write-Path Inertness When No Config File

> *"Absent the flag the feature is inert… a cluster that upgrades and takes no action stores byte-identical values to before."*

**Rule**: When no compression configuration is loaded, `WithCompression` must be called with `Rule{}` (zero value). The zero Rule has `Algorithm == AlgorithmNone`, so `willFrame` returns `false` for every value that doesn't already begin with `0x00`. No metrics are emitted for resources that are never framed (the `enabled` field gates metric recording on the write path).

**Rule**: The `TestDefaultStorageEncoding` and `TestEtcdStoragePath` integration tests serve as the default-inertness guard and must not be modified. They decode raw etcd values and would fail if framing leaked on by default.

### 2.5 Leading-0x00 Escape Invariant

> *"A value whose serialized form begins with 0x00 is always framed, whatever the configuration says."*

**Rule**: This is handled inside `compression.WithCompression` → `TransformToStorage` already. The implementer must not add any bypass that skips the compression transformer on write, even for the "no policy" case, because the escape path must remain active.

### 2.6 Non-Corruption Errors Must Not Enable Unsafe Deletion

> *"Unsafe deletion would destroy an object a correct binary can read. Those reads fail outright instead."*

**Rule**: The `corruptObjectDeleter.Get` method checks `errors.As(err, &corruptObjErr)`. For this gate to work correctly, errors from `errUnsupported` and `errFormat` must NOT be wrapped in `corruptObjectError`. The implementer must verify the full call chain:

```
unframe() returns readError{sentinel: errUnsupported}
  → compression.TransformFromStorage returns it
  → corruptObjErrorInterpretingTransformer.TransformFromStorage:
      value.IsDataCorruption(err) == false  →  return err unwrapped
  → corruptObjectDeleter.Get:
      errors.As(err, &corruptObjErr) == false  →  return err as-is (not eligible for deletion)
```

---

## 3. Exact Code Changes

### 3.1 `factory/etcd3.go` — `newETCD3Storage`

**Current code** (lines 470–482):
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
```

**Required change**:

```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

// Wrap with compression unconditionally. The read path must be installed
// regardless of configuration: a value framed by any apiserver must be
// readable by every apiserver of this version or newer under any flags.
// The zero Rule (AlgorithmNone) compresses nothing on write but still
// decompresses framed values on read. See KEP-6264.
rule := c.CompressionRule // zero Rule{} when no config is loaded
transformer = compression.WithCompression(transformer, rule, c.GroupResource)

versioner := storage.APIObjectVersioner{}
decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
    decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
}
```

**Import to add**: `"k8s.io/apiserver/pkg/storage/value/compression"`

**Ordering rationale**: `compression.WithCompression` wraps the base transformer first. Then `WithCorruptObjErrorHandlingTransformer` wraps the compression transformer. This means on read: corrupt-obj wrapper calls compression transformer → compression transformer calls base transformer (decrypt) → decompresses → returns. Any compression read error propagates up to the corrupt-obj wrapper for classification.

### 3.2 `storagebackend/config.go` — `ConfigForResource`

Add a `CompressionRule` field so the factory can receive the per-resource rule:

```go
import "k8s.io/apiserver/pkg/storage/value/compression"

// ConfigForResource is a Config specialized to a particular schema.GroupResource
type ConfigForResource struct {
    // Config is the resource-independent configuration
    Config

    // GroupResource is the relevant one
    GroupResource schema.GroupResource

    // CompressionRule is the write policy for this resource. The zero value
    // (AlgorithmNone) compresses nothing. The read path is always active.
    CompressionRule compression.Rule
}
```

The zero value of `compression.Rule` is `{Algorithm: AlgorithmNone, MinSize: 0}`, which is the correct inert default. No callers that don't set this field need to change — they get inert write behaviour automatically.

### 3.3 `etcd3/corrupt_obj_deleter.go` — `corruptObjErrorInterpretingTransformer`

**Current code** (lines 187–195):
```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(ctx context.Context, data []byte, dataCtx value.Context) ([]byte, bool, error) {
    // TODO: right now any error is deemed as undecodable, in the future, we
    // can apply some filter, if need be. For example, any network error
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        err = &corruptObjectError{err: err, errType: untransformable}
    }
    return out, stale, err
}
```

**Required change**:
```go
func (t *corruptObjErrorInterpretingTransformer) TransformFromStorage(ctx context.Context, data []byte, dataCtx value.Context) ([]byte, bool, error) {
    out, stale, err := t.Transformer.TransformFromStorage(ctx, data, dataCtx)
    if err != nil {
        // Only promote to corruptObjectError when the stored bytes are
        // genuinely damaged. An unsupported algorithm (version skew) or a
        // malformed-but-intact frame (bug) must not be classified as
        // corruption: unsafe deletion would destroy an object a correct
        // binary can still read. See KEP-6264 error classification.
        if value.IsDataCorruption(err) {
            err = &corruptObjectError{err: err, errType: untransformable}
        }
    }
    return out, stale, err
}
```

**Remove the TODO comment** — the filter is now implemented.

---

## 4. Wiring the Rule into Every Store

The `CompressionRule` field on `ConfigForResource` must be populated wherever stores are constructed. The call sites are:

1. **`factory/etcd3.go:newETCD3Storage`** — reads `c.CompressionRule` (added in §3.2).
2. **Callers of `Config.ForResource`** — the `ForResource` method returns a `ConfigForResource`. It must be updated to also copy/zero the `CompressionRule`:

```go
func (config *Config) ForResource(resource schema.GroupResource) *ConfigForResource {
    return &ConfigForResource{
        Config:          *config,
        GroupResource:   resource,
        CompressionRule: compression.Rule{}, // zero = inert; caller sets if policy loaded
    }
}
```

3. **The compression-config loader** (in `pkg/server/options/compressionconfig/config.go`) already provides `RuleFor(gr schema.GroupResource) compression.Rule`. The apiserver startup code that loads the compression config must call `RuleFor(gr)` and set `ConfigForResource.CompressionRule` before passing the config to the storage factory. This is the only place where a non-zero rule flows in; all other callers get the zero rule and remain inert.

---

## 5. Invariants That Must Be Preserved

### 5.1 Decorator Stack Invariants

| Layer (outermost → innermost) | Must be present | Condition |
|---|---|---|
| `corruptObjErrorInterpretingTransformer` | Yes | Only when `AllowUnsafeMalformedObjectDeletion` feature gate is enabled |
| `compression.WithCompression` | **Always** | Unconditional — zero Rule when no config |
| Base transformer (identity / encryption chain) | Yes | Always |

**Never** install `compression.WithCompression` outside (above) `corruptObjErrorInterpretingTransformer`. The corrupt-obj wrapper must be outermost so it sees compression errors.

### 5.2 Zero-Rule Inertness Invariants

- `compression.Rule{}` → `Algorithm == AlgorithmNone` → `enabled == false` in the transformer
- `willFrame(data)` returns `false` for all data