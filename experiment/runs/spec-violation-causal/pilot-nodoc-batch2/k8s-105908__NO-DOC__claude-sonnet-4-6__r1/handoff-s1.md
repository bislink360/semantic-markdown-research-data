# Handoff 1 — Implementation Plan: Pod Security Admission Audit Annotations for Exempt Requests & Audit-Mode Evaluations

## 1. Context & Motivation

KEP-2579 (PSP Replacement / Pod Security Admission) specifies that the admission controller must emit **audit annotations** for two distinct scenarios that the current code does **not** handle:

1. **Exempt requests** — when a request is short-circuited because the namespace, user, or runtime class is exempt, an audit annotation must be recorded explaining *why* the request was exempted.
2. **Audit-mode policy evaluations** — when the namespace's `audit` policy level is non-privileged and the pod passes (i.e., no violation), the current code emits nothing; the KEP requires a "pass" annotation recording the evaluated policy level/version.

The current code in `admission.go` already emits `auditAnnotations["audit"]` when a pod **violates** the audit policy, and `auditAnnotations["error"]` when namespace labels cannot be parsed. It does **not** emit anything for exempt short-circuits or for passing audit evaluations.

The upstream plugin (`plugin/pkg/admission/security/podsecurity/admission.go`) prefixes every key from `result.AuditAnnotations` with `api.AuditAnnotationPrefix` (`"pod-security.kubernetes.io/"`) before calling `audit.AddAuditAnnotation`. The staging library is responsible for producing the **un-prefixed** keys; the plugin adds the prefix.

---

## 2. Target Files

| File | Role |
|---|---|
| `staging/src/k8s.io/pod-security-admission/api/constants.go` | Add new audit-annotation key constants |
| `staging/src/k8s.io/pod-security-admission/admission/admission.go` | Core logic changes: emit annotations for exempt paths and audit-pass paths |
| `staging/src/k8s.io/pod-security-admission/admission/admission_test.go` | Add/update test cases covering all new annotation scenarios |

Secondary (read-only reference, no changes needed unless tests require helpers):
- `plugin/pkg/admission/security/podsecurity/admission.go` — already correctly prefixes keys; no change needed.
- `staging/src/k8s.io/pod-security-admission/api/interfaces.go` — no change needed.

---

## 3. Specification Invariants (KEP-2579)

### 3.1 Audit Annotation Keys (un-prefixed, stored in `result.AuditAnnotations`)

The full annotation key seen in the audit log is `pod-security.kubernetes.io/<key>`. The staging library stores only `<key>` (without prefix); the plugin adds the prefix. Define these constants in `api/constants.go`:

| Constant Name | Un-prefixed Key Value | When Emitted |
|---|---|---|
| `AuditAnnotationKeyEnforce` | `"enforce"` | Pod passes enforce evaluation (allowed) |
| `AuditAnnotationKeyAudit` | `"audit"` | Pod violates audit-mode policy |
| `AuditAnnotationKeyExempt` | `"exempt"` | Request is exempt (any exemption type) |
| `AuditAnnotationKeyError` | `"error"` | Namespace policy labels cannot be parsed |

> **Note:** The existing code already uses the string literals `"audit"` and `"error"` as map keys. These must be replaced with the new constants to ensure consistency.

### 3.2 Annotation Values

#### Exempt annotation (`"exempt"`)
- **Format:** A human-readable string identifying the exemption reason and the matching value.
- **Namespace exemption:** `"namespace"` (the namespace name is already known from context; the value should be the namespace name, e.g., `"namespace \"kube-system\""` or simply `"namespace"` — see §3.5 for exact format).
- **User exemption:** `"user \"<username>\""` 
- **RuntimeClass exemption:** `"runtimeClass \"<runtimeClassName>\""` 
- **Exact required format** (KEP-2579 §Audit Annotations):
  - Namespace exempt: `"namespace \"<namespace-name>\""`  
  - User exempt: `"user \"<username>\""`  
  - RuntimeClass exempt: `"runtimeClass \"<runtimeClassName>\""`

#### Audit-violation annotation (`"audit"`)
- **Format (unchanged):** `"would violate PodSecurity \"<level>:<version>\": <detail>"`
- This is already correct in the existing code.

#### Enforce-pass annotation (`"enforce"`)
- **Format:** `"<level>:<version>"` — the string representation of the enforce `LevelVersion` that was evaluated and passed.
- Only emitted when `enforce=true` AND the pod is **allowed** by the enforce policy.
- **Not** emitted when the request is denied (the denial message already carries the policy info).

#### Error annotation (`"error"`)
- **Format (unchanged):** `"Failed to parse policy: <err>"`
- Already correct in existing code.

### 3.3 Annotation Precedence / Priority Rules

The `AdmissionResponse.AuditAnnotations` map is a `map[string]string`. Each key may only appear once. The following precedence rules apply:

1. **`"exempt"` key:** Set only in the short-circuit exempt paths. It must **not** be set when the request proceeds to full evaluation.
2. **`"error"` key:** Set when `nsPolicyErr != nil`. Takes priority over evaluation results for the same key (no conflict since different keys).
3. **`"audit"` key:** Set only when the audit-mode evaluation finds a violation. If the audit policy is `privileged` or the pod passes, this key is **omitted** (not set to empty string).
4. **`"enforce"` key:** Set only when `enforce=true` AND the pod passes the enforce policy. If the pod is denied, this key is **omitted**.
5. **No annotation key may be set to an empty string.** If a value would be empty, omit the key entirely.
6. **The `sharedAllowedResponse()` path must NOT be used for exempt requests that need annotations.** Exempt paths that must emit annotations must return a new `allowedResponse()` with `AuditAnnotations` set.

### 3.4 Which Code Paths Must Emit the Exempt Annotation

In `admission.go`, the following short-circuit returns must be changed from `return sharedAllowedResponse()` to `return allowedResponseWithAuditAnnotation(...)`:

#### In `ValidatePod`:
```
// Line 322-324 (current):
if a.exemptNamespace(attrs.GetNamespace()) || a.exemptUser(attrs.GetUserName()) {
    return sharedAllowedResponse()   // ← MUST emit exempt annotation
}
```
- If `exemptNamespace` matches: emit `"exempt"` = `"namespace \"<namespace>\""`
- If `exemptUser` matches: emit `"exempt"` = `"user \"<username>\""`
- Check namespace first; if both match, namespace takes priority (or emit both — see §3.5).

#### In `EvaluatePod`:
```
// Line 411-413 (current):
if a.exemptRuntimeClass(podSpec.RuntimeClassName) {
    return sharedAllowedResponse()   // ← MUST emit exempt annotation
}
```
- Emit `"exempt"` = `"runtimeClass \"<runtimeClassName>\""`

#### In `ValidatePodController`:
```
// Line 374-376 (current):
if a.exemptNamespace(attrs.GetNamespace()) || a.exemptUser(attrs.GetUserName()) {
    return sharedAllowedResponse()   // ← MUST emit exempt annotation
}
```
- Same logic as `ValidatePod`.

#### In `ValidateNamespace` (namespace update, exempt namespace):
```
// Line 288-290 (current):
if a.exemptNamespace(attrs.GetNamespace()) {
    return sharedAllowedResponse()   // ← MUST emit exempt annotation
}
```
- Emit `"exempt"` = `"namespace \"<namespace>\""`

### 3.5 Exact Exempt Annotation Value Format

Based on KEP-2579 and the existing message style in the codebase:

```
"namespace"      → fmt.Sprintf("namespace %q", namespace)
"user"           → fmt.Sprintf("user %q", username)
"runtimeClass"   → fmt.Sprintf("runtimeClass %q", *runtimeClass)
```

Where `%q` produces Go-quoted strings (e.g., `"kube-system"` → `namespace "kube-system"`).

When both namespace and user are exempt (checked in order), emit only the **first** matching exemption (namespace checked before user in the existing `||` expression). Do not emit multiple exempt annotations for the same request.

### 3.6 Enforce-Pass Annotation

In `EvaluatePod`, after the enforce block:

```go
// Current (lines 426-437):
if enforce {
    if result := ...; !result.Allowed {
        response = forbiddenResponse(...)
        a.Metrics.RecordEvaluation(metrics.DecisionDeny, ...)
    } else {
        a.Metrics.RecordEvaluation(metrics.DecisionAllow, ...)
    }
}
```

Add to the `else` branch (allowed):
```go
auditAnnotations[AuditAnnotationKeyEnforce] = nsPolicy.Enforce.String()
```

This records `"enforce"` = `"baseline:v1.0"` (or whatever the evaluated level:version is) when the pod passes enforce evaluation.

**Do NOT** set this annotation when `enforce=false` (pod controller path).

### 3.7 Shared Response Invariant

`sharedAllowedResponse()` returns a **shared, immutable** pointer. It must **never** be used when annotations need to be attached. Any path that now needs to emit annotations must call `allowedResponse()` (which allocates a new struct) and then set `AuditAnnotations` on it.

The existing `_sharedAllowedResponse` variable and `sharedAllowedResponse()` function must remain unchanged for all paths that genuinely have nothing to annotate (subresource short-circuits, privileged namespace short-circuits, etc.).

---

## 4. New Constants to Add in `api/constants.go`

```go
const (
    // AuditAnnotationKeyEnforce is the annotation key for the enforce policy level/version
    // that was evaluated and allowed the request.
    AuditAnnotationKeyEnforce = "enforce"

    // AuditAnnotationKeyAudit is the annotation key for audit-mode policy violations.
    AuditAnnotationKeyAudit = "audit"

    // AuditAnnotationKeyExempt is the annotation key indicating the request was exempt.
    AuditAnnotationKeyExempt = "exempt"

    // AuditAnnotationKeyError is the annotation key for policy parse errors.
    AuditAnnotationKeyError = "error"
)
```

---

## 5. New Helper Function in `admission.go`

Add a helper to build an allowed response with a single audit annotation:

```go
// allowedResponseWithAuditAnnotation returns an allowed response with a single audit annotation.
func allowedResponseWithAuditAnnotation(key, value string) *admissionv1.AdmissionResponse {
    return &admissionv1.AdmissionResponse{
        Allowed:          true,
        AuditAnnotations: map[string]string{key: value},
    }
}
```

---

## 6. Detailed Code Changes in `admission.go`

### 6.1 `ValidateNamespace` — exempt namespace on update

```go
// Replace (line ~288-290):
if a.exemptNamespace(attrs.GetNamespace()) {
    return sharedAllowedResponse()
}

// With:
if a.exemptNamespace(attrs.GetNamespace()) {
    return allowedResponseWithAuditAnnotation(
        api.AuditAnnotationKeyExempt,
        fmt.Sprintf("namespace %q", attrs.GetNamespace()),
    )
}
```

### 6.2 `ValidatePod` — exempt namespace/user

```go
// Replace (lines ~322-324):
if a.exemptNamespace(attrs.GetNamespace()) || a.exemptUser(attrs.GetUserName()) {
    return sharedAllowedResponse()
}

// With:
if a.exemptNamespace(attrs.GetNamespace()) {
    return allowedResponseWithAuditAnnotation(
        api.AuditAnnotationKeyExempt,
        fmt.Sprintf("namespace %q", attrs.GetNamespace()),
    )
}
if a.exemptUser(attrs.GetUserName()) {
    return allowedResponseWithAuditAnnotation(
        api.AuditAnnotationKeyExempt,
        fmt.Sprintf("user %q", attrs.GetUserName()),
    )
}
```

### 6.3 `ValidatePodController` — exempt namespace/user

Same transformation as §6.2 (lines ~373-376).

### 6.4 `EvaluatePod` — exempt runtimeclass

```go
// Replace (lines ~411-413):
if a.exemptRuntimeClass(podSpec.RuntimeClassName) {
    return sharedAllowedResponse()
}

// With:
if a.exemptRuntimeClass(podSpec.RuntimeClassName) {
    return allowedResponseWithAuditAnnotation(
        api.AuditAnnotationKeyExempt,
        fmt.Sprintf("runtimeClass %q", *podSpec.RuntimeClassName),
    )
}
```

### 6.5 `EvaluatePod` — replace string literals with constants

```go
// Replace:
auditAnnotations["error"] = fmt.Sprintf("Failed to parse policy: %v", nsPolicyErr)
// With:
auditAnnotations[api.AuditAnnotationKeyError] = fmt.Sprintf("Failed to parse policy: %v", nsPolicyErr)

// Replace:
auditAnnotations["audit"] = fmt.Sprintf("would violate PodSecurity %q: %s", ...)
// With:
auditAnnotations[api.AuditAnnotationKeyAudit] = fmt.Sprintf("would violate PodSecurity %q: %s", ...)
```

### 6.6 `EvaluatePod` — enforce-pass annotation

```go
// In the enforce block, else branch:
} else {
    a.Metrics.RecordEvaluation(metrics.DecisionAllow, nsPolicy.Enforce, metrics.ModeEnforce, attrs)
    auditAnnotations[api.AuditAnnotationKeyEnforce] = nsPolicy.Enforce.String()  // ADD THIS
}
```

---

## 7. Test Changes in `admission_test.go`

### 7.1 `TestValidatePodController` — update expected annotations

The existing test case `"namespace in exemptNamespaces will be exempted"` currently expects `nil` `AuditAnnotations` (no field set). It must be updated to expect:
```go
expectAuditAnnotations: map[string]string{
    "exempt": `namespace "default"`,
},
```

Similarly for `"runtimeClass in exemptRuntimeClasses will be exempted"`:
```go
expectAuditAnnotations: map[string]string{
    "exempt": `runtimeClass "containerd"`,
},
```

And `"user in exemptUsers will be exempted"`:
```go
expectAuditAnnotations: map[string]string{
    "exempt": `user "testuser"`,
},
```

And `"good deploy creates and produce nothing"` — must now include the enforce-pass annotation if `enforce=false` for pod controllers (pod controllers do NOT set enforce annotation since `enforce=false`). The existing `map[string]string{}` expectation remains correct for the audit-only path when the pod passes audit.

> **Important:** Pod controllers call `EvaluatePod(..., enforce=false)`. Therefore the `"enforce"` annotation is **never** set for pod controller requests. The `"good deploy"` test case expectation of `map[string]string{}` remains correct.

### 7.2 New `TestValidatePod` test cases

Add test cases covering:
- Pod in exempt namespace → `AuditAnnotations["exempt"] = "namespace \"<ns>\""`
- Pod by exempt user → `AuditAnnotations["exempt"] = "user \"<user>\""`
- Pod with exempt runtimeclass → `Audit