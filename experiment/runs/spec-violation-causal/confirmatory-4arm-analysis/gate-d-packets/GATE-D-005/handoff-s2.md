The `value` package is already imported in `corrupt_obj_deleter.go`. All changes are complete and correct.

---

## Handoff 2 — Implementation Summary

### Changes Made

#### 1. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/config.go`

**What changed:**
- Added import: `"k8s.io/apiserver/pkg/storage/value/compression"`
- Added `CompressionRule compression.Rule` field to `ConfigForResource`

**Why:** The factory needs a per-resource compression rule to pass to `compression.WithCompression`. The zero value (`compression.Rule{}`, i.e. `AlgorithmNone`) is the correct inert default — all existing callers of `Config.ForResource(...)` automatically get write-inert behaviour without any code changes.

---

#### 2. `staging/src/k8s.io/apiserver/pkg/storage/storagebackend/factory/etcd3.go`

**What changed:**
- Added import: `"k8s.io/apiserver/pkg/storage/value/compression"`
- In `newETCD3Storage`, after the base transformer is resolved, added:
  ```go
  transformer = compression.WithCompression(transformer, c.CompressionRule, c.GroupResource)
  ```
  This sits **between** the base transformer and the `WithCorruptObjErrorHandlingTransformer` wrapper.

**Why:** KEP-6264 requires the read path to be installed unconditionally. The decorator stack from outermost to innermost is now:
```
corruptObjErrorInterpretingTransformer  (only when feature gate enabled)
  └── compression.WithCompression       (always — zero Rule = inert write)
        └── base transformer (identity / encryption chain)
```

---

#### 3. `staging/src/k8s.io/apiserver/pkg/storage/etcd3/corrupt_obj_deleter.go`

**What changed:**
- Removed the TODO comment and the unconditional `corruptObjectError` wrapping
- Replaced with a `value.IsDataCorruption(err)` gate:
  ```go
  if value.IsDataCorruption(err) {
      err = &corruptObjectError{err: err, errType: untransformable}
  }
  ```

**Why:** KEP-6264 §2.3 requires three-class error classification. `value.IsDataCorruption` returns `true` only for `errChecksum` (genuine data damage). `errUnsupported` and `errFormat` return `false`, so those errors pass through unwrapped — `corruptObjectDeleter.Get`'s `errors.As(err, &corruptObjErr)` check then returns `false`, refusing unsafe deletion for objects a correct binary can still read.

---

### Specification Invariants Verified

| Invariant | Status |
|---|---|
| Read path installed unconditionally (KEP-6264 §2.1) | ✅ `compression.WithCompression` called on every `newETCD3Storage` path |
| Write path inert by default (zero Rule) | ✅ `ConfigForResource.CompressionRule` zero-value = `AlgorithmNone`; `willFrame` returns `false` for all unframed data |
| Compress-before-encrypt ordering (KEP-6264 §2.2) | ✅ `compression.WithCompression` wraps base transformer; `corruptObjErrorInterpretingTransformer` wraps compression |
| Corrupt-obj wrapper outermost (§2.2) | ✅ Feature-gate block runs after compression wiring |
| `errChecksum` → `corruptObjectError` (§2.3) | ✅ `value.IsDataCorruption` returns `true` → promoted |
| `errUnsupported` → pass through unwrapped (§2.3) | ✅ `value.IsDataCorruption` returns `false` → not promoted |
| `errFormat` → pass through unwrapped (§2.3) | ✅ `value.IsDataCorruption` returns `false` → not promoted |
| Unsafe deletion refused for non-corruption errors (§2.6) | ✅ `errors.As(err, &corruptObjErr)` returns `false` for unwrapped errors |
| Existing callers need no changes | ✅ `ForResource` zero-initialises `CompressionRule`; `tls_test.go` unaffected |
| No test modifications to inertness guards | ✅ `TestDefaultStorageEncoding` / `TestEtcdStoragePath` untouched |