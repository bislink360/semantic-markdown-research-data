# Handoff 1 — Implementation Plan
## KEP-6264: Wire Unconditional Compressed-Value Reading + Enforce Error Classification for Unsafe Deletion

---

## 1. Executive Summary

Two independent but related gaps must be closed:

1. **Read-path gap**: Every etcd3 store must have `compression.WithCompression` installed on its transformer unconditionally (regardless of whether the write policy is configured), so that any value framed by any apiserver is readable by every apiserver of this version or newer. Currently `newETCD3Storage` in the factory never wraps the transformer with `WithCompression`.

2. **Error-classification gap**: `corruptObjErrorInterpretingTransformer.TransformFromStorage` in `corrupt_obj_deleter.go` blindly wraps **every** transformer error as a `corruptObjectError` (eligible for unsafe deletion). After KEP-6264, the compression layer returns three distinct error classes via `value.IsDataCorruption`. Only a checksum-mismatch error (`errChecksum`) is genuine corruption; the other two (unsupported algorithm, malformed frame) must **not** be classified as corruption, because unsafe deletion would destroy an object a correct binary can still read.

---

## 2. Target Files

| File | Change type |
|---|---|
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go` | **Primary** — wire `WithCompression` unconditionally |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go` | **Primary** — fix error classification in `corruptObjErrorInterpretingTransformer` |
| `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3_test.go` | **Test** — verify compression transformer is always installed |
| `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter_test.go` | **Test** — verify KEP-6264 error classes are correctly classified |

No other files require modification. The compression package (`compression.go`, `format.go`, `rule.go`) is already correct and complete. The `value.IsDataCorruption` function and `readError.DataCorruption()` method are already correct.

---

## 3. Change 1 — Wire `WithCompression` Unconditionally in `newETCD3Storage`

### 3.1 Location

`staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`, function `newETCD3Storage` (lines 455–504).

### 3.2 Required Behaviour

The spec constraint **C-read-path-unconditional** states:

> The read side is installed whatever the configuration says, because read support must never depend on configuration: a value framed by any apiserver has to be readable by every apiserver of that version or newer under any flags, or dropping a flag would strand data. Inertness by default comes from the write side consulting the policy, and from the read side returning non-framed bytes unchanged.

And **C-inert-absent-flag**:

> Absent the flag the feature is inert … a cluster that upgrades and takes no action stores byte-identical values to before.

And **C-permanent-read-commitment**:

> Decompression is not disableable, by design … the format is a one-way commitment.

### 3.3 Exact Code Change

**Add import** (already present via `compressionconfig` package if wired from options; if not, add):
```go
"k8s.io/apiserver/pkg/storage/value/compression"
```

**In `newETCD3Storage`**, after the `transformer` variable is set (and after the `AllowUnsafeMalformedObjectDeletion` wrapping of the transformer), wrap it with `WithCompression` using the zero `Rule`:

```go
// Current code (lines 470–481):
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

**Must become:**

```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

// Wrap with compression unconditionally. The zero Rule compresses nothing
// on write, but the read path is always active: any value framed by any
// apiserver of this version or newer is decompressed here, whatever the
// configuration says. Inertness on write comes from the Rule, not from
// whether this wrapper is present. See KEP-6264 C-read-path-unconditional.
rule := compression.Rule{} // zero Rule: write path is inert
if c.CompressionConfig != nil {
    rule = c.CompressionConfig.RuleFor(c.GroupResource)
}
transformer = compression.WithCompression(transformer, rule, c.GroupResource)

versioner := storage.APIObjectVersioner{}
decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
    decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
}
```

### 3.4 Decorator Ordering Invariant (CRITICAL)

The spec constraint **C-decorator-transform-order** mandates:

> On write: compress-then-encrypt. On read: decrypt-then-decompress.

The decorator wraps its delegate. Therefore the compression wrapper must be the **outermost** transformer (applied last in the chain, so it runs first on write and last on read after decryption). The ordering must be:

```
compression.WithCompression(
    corruptObjErrorHandlingTransformer(   // only when feature gate enabled
        c.Transformer                      // encryption (KMS/AES/identity)
    )
)
```

Wait — this is wrong. Re-reading the spec: compression must be **inside** encryption (C-compression-inside-encryption). That means on write, compression runs first (before encryption), and on read, decryption runs first (before decompression). The compression transformer wraps the encryption transformer as its **delegate**. So:

```
outermost (called first on write) = compression transformer
    delegate = corruptObjErrorHandling wrapper (if enabled)
        delegate = encryption transformer (c.Transformer)
```

This means `WithCompression` must wrap the already-wrapped transformer. The current code wraps `transformer` with `WithCorruptObjErrorHandlingTransformer` after setting it. The compression wrapper must go **outside** that, i.e., applied **after** the corrupt-obj wrapper:

```go
transformer := c.Transformer
if transformer == nil {
    transformer = identity.NewEncryptCheckTransformer()
}

// Step 1: optionally wrap with corrupt-obj error interpreter (innermost after encryption)
if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    transformer = etcd3.WithCorruptObjErrorHandlingTransformer(transformer)
}

// Step 2: wrap with compression unconditionally (outermost, runs first on write)
rule := compression.Rule{}
if c.CompressionConfig != nil {
    rule = c.CompressionConfig.RuleFor(c.GroupResource)
}
transformer = compression.WithCompression(transformer, rule, c.GroupResource)

versioner := storage.APIObjectVersioner{}
decoder := etcd3.NewDefaultDecoder(c.Codec, versioner)

if utilfeature.DefaultFeatureGate.Enabled(genericfeatures.AllowUnsafeMalformedObjectDeletion) {
    decoder = etcd3.WithCorruptObjErrorHandlingDecoder(decoder)
}
```

**Rationale for this ordering**: On write, `compression.TransformToStorage` compresses the plaintext, then calls `delegate.TransformToStorage` (the encryption chain). On read, `compression.TransformFromStorage` calls `delegate.TransformFromStorage` first (decryption), then decompresses the result. This satisfies C-compression-inside-encryption.

### 3.5 `ConfigForResource` Must Carry `CompressionConfig`

The `storagebackend.ConfigForResource` struct (in `config.go`) does **not** currently have a `CompressionConfig` field. The implementer must add it:

```go
// In staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go
// ConfigForResource is a Config specialized to a particular schema.GroupResource
type ConfigForResource struct {
    Config
    GroupResource schema.GroupResource
    // CompressionConfig is the loaded compression policy. Nil means no
    // compression on write; the read path is always active regardless.
    CompressionConfig *compressionconfig.CompressionConfiguration
}
```

**However**: if `CompressionConfig` is not yet threaded through from the server options layer (which is out of scope for this task), the implementer must use a `nil`-safe zero-Rule fallback. The `compressionconfig.CompressionConfiguration.RuleFor` method already handles `nil` receiver by returning the zero Rule. So the safe pattern is:

```go
rule := c.CompressionConfig.RuleFor(c.GroupResource) // nil-safe
transformer = compression.WithCompression(transformer, rule, c.GroupResource)
```

If `CompressionConfig` is not yet on `ConfigForResource`, the implementer must use `compression.Rule{}` (zero Rule) unconditionally for this task, since the task scope is "wire unconditional read" and "default write inertness". The write policy threading is a separate concern.

### 3.6 Inertness Invariant

**C-inert-absent-flag** and **C-opt-in-off-by-default**: When `CompressionConfig` is nil (flag absent), `rule` is the zero `compression.Rule{}`. `WithCompression` with a zero Rule:
- On write: `t.enabled` is `false` (since `rule.Algorithm != AlgorithmDeflate`), so `willFrame` returns `false` for all normal values, and the value passes through to the delegate unchanged. **Write is byte-identical to before.**
- On read: `unframe` is called; if the first byte is not `0x00`, it returns the data unchanged. **Read is byte-identical to before for all existing unframed values.**

This satisfies the invariant that an untouched cluster stores byte-identical values after upgrade.

---

## 4. Change 2 — Fix Error Classification in `corruptObjErrorInterpretingTransformer`

### 4.1 Location

`staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`, method `TransformFromStorage` of `corruptObjErrorInterpretingTransformer` (lines 187–195).

### 4.2 The Bug

Current code:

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

Every transformer error is wrapped as `corruptObjectError`, which the `corruptObjectDeleter.Get` method then converts to `storage.NewCorruptObjError(key, corruptObjErr)`, making the object eligible for unsafe deletion via `DeleteOptions.ignoreStoreReadErrorWithClusterBreakingPotential`.

### 4.3 Required Behaviour

Spec constraint **C-skew-not-corruption**:

> Version skew must not be mistaken for corruption. A frame carrying an algorithm this binary does not implement was written by a newer apiserver and is perfectly readable by one. Reporting it as a `CorruptObjError` would be wrong twice over: the object is undamaged, and that error is what authorises deletion through `DeleteOptions.ignoreStoreReadErrorWithClusterBreakingPotential`. So an unimplemented algorithm is classified as skew rather than corruption, and the read fails outright rather than offering the object for deletion.

Spec constraint **C-three-class-error-classification**:

> A checksum mismatch means the stored bytes were damaged. It is reported as a `CorruptObjError`. An unsupported algorithm behind a valid checksum was written by a newer apiserver. A malformed frame behind a valid checksum was produced by this layer, so it is a bug rather than damage. Neither of the last two is reported as corruption, because unsafe deletion would destroy an object a correct binary can read. Those reads fail outright instead.

Spec constraint **C-read-path-only-three-errors**:

> The read path returns no fourth kind, and the storage layer relies on that to decide what is corruption.

The `value.IsDataCorruption` function already implements the correct classification: it calls `DataCorruption()` on the error if available, and `readError.DataCorruption()` returns `true` only when `errors.Is(e.sentinel, errChecksum)`. For all other errors (including non-compression errors from encryption layers), `IsDataCorruption` returns `true` by default (the fallback for errors without a `DataCorruption()` method).

### 4.4 Exact Code Change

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

### 4.5 Invariants This Change Must Preserve

1. **Encryption errors remain corruption**: Errors from AES-CBC, KMS v1, or identity transformers do not implement `DataCorruption()`, so `value.IsDataCorruption` returns `true` for them (the fallback). They continue to be wrapped as `corruptObjectError`. ✓

2. **Checksum-mismatch frames are corruption**: `readError{sentinel: errChecksum}` has `DataCorruption() == true`. It is wrapped as `corruptObjectError`. ✓

3. **Unsupported-algorithm frames are NOT corruption**: `readError{sentinel: errUnsupported}` has `DataCorruption() == false`. It is **not** wrapped. The error propagates as-is, causing the read to fail outright without offering unsafe deletion. ✓

4. **Malformed-frame errors are NOT corruption**: `readError{sentinel: errFormat}` has `DataCorruption() == false`. It is **not** wrapped. ✓

5. **Context-canceled errors are NOT corruption**: `readError{sentinel: errCanceled}` has `DataCorruption() == false`. It is **not** wrapped. ✓

6. **The `corruptObjErrAggregator.Append` logic is unaffected**: It checks `errors.As(err, &corruptObjErr)` for `*corruptObjectError`. Only genuine corruption errors reach it, which is correct.

---