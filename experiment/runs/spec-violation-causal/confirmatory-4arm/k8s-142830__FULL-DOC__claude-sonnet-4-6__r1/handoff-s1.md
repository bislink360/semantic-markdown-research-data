I now have all the information needed to write the comprehensive handoff plan. Let me compile it:

---

# Handoff 1: Implementation Plan — KEP-6012 Workload Validation for CompositePodGroupTemplate Hierarchies

## 1. Executive Summary

The task is to add two new static validation checks inside `ValidateWorkloadSpec` (called from both `ValidateWorkload` and `ValidateWorkloadUpdate`) that enforce:

1. **Scheduling-policy parent-child invariant**: A `CompositePodGroupTemplate` with a `Gang` scheduling policy must not have any child `CompositePodGroupTemplate` with a `Basic` scheduling policy. (A `Basic` parent may have children with either policy.)
2. **Disruption-mode parent-child invariant**: A `CompositePodGroupTemplate` with the `All` disruption mode must not have any child `CompositePodGroupTemplate` or leaf `PodGroupTemplate` with the `Single` disruption mode. (A `Single` parent may have children with either mode.)

Both checks must be applied **recursively** across the entire `CompositePodGroupTemplate` tree, including all nested `CompositePodGroupTemplates` and all leaf `PodGroupTemplates`.

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/apis/scheduling/validation/validation.go` | **Primary implementation target** — add two new private validator functions and wire them into `ValidateWorkloadSpec`. |
| `pkg/apis/scheduling/validation/validation_test.go` | **Primary test target** — add new test cases to `TestValidateWorkload` covering all success and failure branches of both new validators. |

No other files need to be modified. The type definitions in `pkg/apis/scheduling/types.go` are already complete and correct.

---

## 3. Relevant Type Definitions (read-only reference)

### Disruption modes (for `CompositePodGroupTemplate`)
```go
// pkg/apis/scheduling/types.go
type CompositeDisruptionMode struct {
    Single *SingleCompositeDisruptionMode  // non-nil → Single mode
    All    *AllCompositeDisruptionMode     // non-nil → All mode
}
```

### Disruption modes (for `PodGroupTemplate`)
```go
type DisruptionMode struct {
    Single *SingleDisruptionMode  // non-nil → Single mode
    All    *AllDisruptionMode     // non-nil → All mode
}
```

### Scheduling policies (for `CompositePodGroupTemplate`)
```go
type CompositePodGroupSchedulingPolicy struct {
    Basic *CompositeBasicSchedulingPolicy  // non-nil → Basic policy
    Gang  *CompositeGangSchedulingPolicy   // non-nil → Gang policy
}
```

### Template hierarchy
```go
type CompositePodGroupTemplate struct {
    Name                       string
    SchedulingPolicy           CompositePodGroupSchedulingPolicy
    DisruptionMode             *CompositeDisruptionMode
    PriorityClassName          string
    Priority                   *int32
    PreemptionPolicy           *PreemptionPolicy
    SchedulingConstraints      *CompositePodGroupSchedulingConstraints
    CompositePodGroupTemplates []CompositePodGroupTemplate  // nested CPG children
    PodGroupTemplates          []PodGroupTemplate           // leaf PG children
}

type PodGroupTemplate struct {
    Name             string
    SchedulingPolicy PodGroupSchedulingPolicy
    DisruptionMode   *DisruptionMode
    PriorityClassName string
    Priority         *int32
    // ...
}
```

---

## 4. Specification Invariants to Enforce

### Invariant 1 — Scheduling Policy: Gang parent must not have Basic child

**Source**: KEP-6012 "API validation" section, runtime validation list item:
> *"A `gang` parent group with a `basic` child group"* is listed as a semantically improper parent-child relationship that must be detected.

**Rule (static, Workload-level)**:
- For every `CompositePodGroupTemplate` node `P` in the tree:
  - If `P.SchedulingPolicy.Gang != nil` (P is a Gang CPG):
    - Every direct child `CompositePodGroupTemplate` `C` must **not** have `C.SchedulingPolicy.Basic != nil`.
    - Leaf `PodGroupTemplate` children are **not** subject to this check (the spec only mentions CPG-to-CPG policy constraints in the static validation context; leaf PG scheduling policy is a separate concept).
  - If `P.SchedulingPolicy.Basic != nil` (P is a Basic CPG): no restriction on children's scheduling policy.
- This check is applied **recursively** to all `CompositePodGroupTemplate` nodes at every depth.

**Error type**: `field.Invalid`  
**Field path**: `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j]` (the child node's path)  
**Error message**: `"a CompositePodGroupTemplate with Gang scheduling policy cannot have a child CompositePodGroupTemplate with Basic scheduling policy"` (exact wording TBD, but must be descriptive)

### Invariant 2 — Disruption Mode: All parent must not have Single child

**Source**: KEP-6012 "Disruption mode, priority class name and priority" section:
> *"A `CompositePodGroupTemplate` configured with the `All` disruption mode can only have children groups (nested `CompositePodGroupTemplates` or leaf `PodGroupTemplates`) that are also configured with the `All` disruption mode."*
> *"A `CompositePodGroupTemplate` configured with the `Single` disruption mode can have children groups configured with either the `Single` or `All` disruption modes."*

**Rule (static, Workload-level)**:
- For every `CompositePodGroupTemplate` node `P` in the tree:
  - If `P.DisruptionMode != nil && P.DisruptionMode.All != nil` (P has All disruption mode):
    - Every direct child `CompositePodGroupTemplate` `C` must **not** have `C.DisruptionMode != nil && C.DisruptionMode.Single != nil`.
    - Every direct child `PodGroupTemplate` `L` must **not** have `L.DisruptionMode != nil && L.DisruptionMode.Single != nil`.
  - If `P.DisruptionMode == nil` (unset, defaults to `Single`): no restriction on children's disruption mode.
  - If `P.DisruptionMode != nil && P.DisruptionMode.Single != nil` (P has Single disruption mode): no restriction on children's disruption mode.
- This check is applied **recursively** to all `CompositePodGroupTemplate` nodes at every depth.

**Error type**: `field.Invalid`  
**Field path**: the child node's path (e.g., `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j]` for a CPG child, or `spec.compositePodGroupTemplates[i].podGroupTemplates[j]` for a PG leaf child)  
**Error message**: `"a CompositePodGroupTemplate with All disruption mode cannot have a child with Single disruption mode"` (exact wording TBD, but must be descriptive)

---

## 5. Default Value Semantics (Critical Edge Cases)

### DisruptionMode defaults
- **`CompositePodGroupTemplate.DisruptionMode == nil`**: The spec says *"Defaults to Single if unset"* (mirroring `CompositePodGroupSpec.DisruptionMode`). For validation purposes, a `nil` `DisruptionMode` on a parent CPG template is treated as **Single** (no restriction on children). A `nil` `DisruptionMode` on a child CPG or PG template is also treated as **Single** — meaning if the parent has `All` mode, a child with `nil` DisruptionMode **violates** the invariant.

  > **Decision required by implementer**: The spec says the default is `Single`. Therefore, if a parent has `All` mode and a child has `nil` DisruptionMode (which defaults to `Single`), this is a violation. The validator must treat `nil` child DisruptionMode as `Single` for the purpose of this check.

  > **Alternative interpretation**: Only flag explicit `Single` (i.e., `DisruptionMode.Single != nil`), not `nil`. This is safer and avoids false positives if the default is applied later by admission. The implementer should choose the interpretation that matches the KEP intent. Given the KEP says "can only have children configured with the `All` disruption mode", the safest interpretation is: **only `All` is allowed when parent is `All`**, so both `nil` and explicit `Single` on a child are violations.

### SchedulingPolicy defaults
- `CompositePodGroupTemplate.SchedulingPolicy` has no default — exactly one of `Basic` or `Gang` must be set (enforced declaratively). The validator can assume exactly one is set.

---

## 6. Implementation Details

### 6.1 New functions to add in `validation.go`

#### `validateWorkloadSchedulingPolicies(spec, fldPath) field.ErrorList`

Walks the entire `CompositePodGroupTemplate` tree. For each CPG node, checks that if the node has `Gang` policy, none of its direct CPG children have `Basic` policy.

```
func validateWorkloadSchedulingPolicies(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList

// Internal recursive helper:
func validateCompositePodGroupTemplateSchedulingPolicy(
    cpg *scheduling.CompositePodGroupTemplate,
    fldPath *field.Path,
) field.ErrorList
```

**Algorithm**:
```
validateCompositePodGroupTemplateSchedulingPolicy(cpg, fldPath):
    allErrs = []
    if cpg.SchedulingPolicy.Gang != nil:
        for i, child in cpg.CompositePodGroupTemplates:
            childPath = fldPath.Child("compositePodGroupTemplates").Index(i)
            if child.SchedulingPolicy.Basic != nil:
                allErrs += field.Invalid(childPath, child.Name, "<message>")
    // Recurse regardless of parent policy
    for i, child in cpg.CompositePodGroupTemplates:
        childPath = fldPath.Child("compositePodGroupTemplates").Index(i)
        allErrs += validateCompositePodGroupTemplateSchedulingPolicy(&child, childPath)
    return allErrs
```

Top-level entry:
```
validateWorkloadSchedulingPolicies(spec, fldPath):
    for i, cpg in spec.CompositePodGroupTemplates:
        cpgPath = fldPath.Child("compositePodGroupTemplates").Index(i)
        allErrs += validateCompositePodGroupTemplateSchedulingPolicy(&cpg, cpgPath)
    return allErrs
```

#### `validateWorkloadDisruptionModes(spec, fldPath) field.ErrorList`

Walks the entire `CompositePodGroupTemplate` tree. For each CPG node with `All` disruption mode, checks that none of its direct CPG or PG children have `Single` disruption mode (or `nil`, which defaults to `Single`).

```
func validateWorkloadDisruptionModes(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList

// Internal recursive helper:
func validateCompositePodGroupTemplateDisruptionMode(
    cpg *scheduling.CompositePodGroupTemplate,
    fldPath *field.Path,
) field.ErrorList
```

**Algorithm**:
```
validateCompositePodGroupTemplateDisruptionMode(cpg, fldPath):
    allErrs = []
    parentIsAll = cpg.DisruptionMode != nil && cpg.DisruptionMode.All != nil
    if parentIsAll:
        for i, child in cpg.CompositePodGroupTemplates:
            childPath = fldPath.Child("compositePodGroupTemplates").Index(i)
            childIsNotAll = child.DisruptionMode == nil || child.DisruptionMode.Single != nil
            // i.e., child is nil (defaults to Single) OR explicitly Single
            if childIsNotAll:
                allErrs += field.Invalid(childPath, child.Name, "<message>")
        for i, leaf in cpg.PodGroupTemplates:
            leafPath = fldPath.Child("podGroupTemplates").Index(i)
            leafIsNotAll = leaf.DisruptionMode == nil || leaf.DisruptionMode.Single != nil
            if leafIsNotAll:
                allErrs += field.Invalid(leafPath, leaf.Name, "<message>")
    // Recurse regardless of parent mode
    for i, child in cpg.CompositePodGroupTemplates:
        childPath = fldPath.Child("compositePodGroupTemplates").Index(i)
        allErrs += validateCompositePodGroupTemplateDisruptionMode(&child, childPath)
    return allErrs
```

Top-level entry:
```
validateWorkloadDisruptionModes(spec, fldPath):
    for i, cpg in spec.CompositePodGroupTemplates:
        cpgPath = fldPath.Child("compositePodGroupTemplates").Index(i)
        allErrs += validateCompositePodGroupTemplateDisruptionMode(&cpg, cpgPath)
    return allErrs
```

### 6.2 Wire into `ValidateWorkloadSpec`

Add two new calls in `ValidateWorkloadSpec`:

```go
func ValidateWorkloadSpec(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    allErrs = append(allErrs, validateWorkloadTemplateNamesUniqueness(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadTemplatesDepth(spec, fldPath.Child("compositePodGroupTemplates"))...)
    allErrs = append(allErrs, validateWorkloadPriority(spec, fldPath)...)
    // NEW:
    allErrs = append(allErrs, validateWorkloadSchedulingPolicies(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadDisruptionModes(spec, fldPath)...)
    for i, cpgt := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateHasAtLeastOneChild(&cpgt, fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    return allErrs
}
```

---

## 7. Test Cases to Add in `validation_test.go`

All new test cases belong in `TestValidateWorkload`. The existing `mkWorkload()` helper produces a valid workload with both `PodGroupTemplates` and `CompositePodGroupTemplates` (the CPG templates have `Basic` policy and no disruption mode set). New test cases should use `mkWorkload` with tweaks.

### 7.1 Success cases (must pass validation)

| Test name | Description |
|---|---|
| `"gang parent with gang child CPG"` | CPG with Gang policy has a child CPG with Gang policy → valid |
| `"gang parent with basic leaf PG"` | CPG with Gang policy has a leaf PG child (PG scheduling policy is irrelevant to this check) → valid |
| `"basic parent with gang child CPG"` | CPG with Basic policy has a child CPG with Gang policy → valid |
| `"basic parent with basic child CPG"` | CPG with Basic policy has a child CPG with Basic policy → valid |
| `"all parent with all child CPG"` | CPG with All disruption mode has a child CPG with All disruption mode → valid |
| `"all parent with all leaf PG"` | CPG with All disruption mode has a leaf PG with All disruption mode → valid |
| `"single parent with all child CPG"` | CPG with Single disruption mode has a child CPG with All disruption mode → valid |
| `"single parent with single child CPG"` | CPG with Single disruption mode has a child CPG with Single disruption mode → valid |
| `"single parent with nil disruption child CPG"` | CPG with Single disruption mode has a child CPG with nil disruption mode → valid |
| `"nil parent disruption with single child CPG"` | CPG with nil disruption mode (defaults to Single) has a child CPG with Single disruption mode → valid |
| `"nil parent disruption with all child CPG"` | CPG with nil disruption mode has a child CPG with