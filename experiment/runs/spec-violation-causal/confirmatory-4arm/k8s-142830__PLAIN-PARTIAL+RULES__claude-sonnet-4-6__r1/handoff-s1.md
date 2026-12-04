I now have a complete picture of the codebase and specification. Let me compile the full handoff plan.

---

# Handoff 1: Implementation Plan — KEP-6012 Static Workload Validation for Scheduling Policy and Disruption Mode Invariants

## 1. Executive Summary

The task is to extend `ValidateWorkloadSpec` (and its recursive helpers) in `pkg/apis/scheduling/validation/validation.go` with two new recursive tree-walk validators that enforce the parent-child scheduling policy and disruption mode invariants across the entire `CompositePodGroupTemplate` hierarchy embedded in a `Workload`. Corresponding tests must be added to `validation_test.go`. No other files need to change.

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/apis/scheduling/validation/validation.go` | **Primary target.** Add two new private functions and wire them into `ValidateWorkloadSpec`. |
| `pkg/apis/scheduling/validation/validation_test.go` | **Test target.** Add table-driven test cases to `TestValidateWorkload` (success and failure). |

No type changes, no new constants, no changes to generated files.

---

## 3. Relevant Types (all in `pkg/apis/scheduling/types.go`)

```
CompositePodGroupTemplate
  .SchedulingPolicy  CompositePodGroupSchedulingPolicy
      .Basic  *CompositeBasicSchedulingPolicy   // nil means not set
      .Gang   *CompositeGangSchedulingPolicy    // nil means not set
  .DisruptionMode  *CompositeDisruptionMode     // nil = unset (defaults to Single at runtime)
      .Single  *SingleCompositeDisruptionMode
      .All     *AllCompositeDisruptionMode
  .CompositePodGroupTemplates  []CompositePodGroupTemplate  // nested CPG children
  .PodGroupTemplates           []PodGroupTemplate           // leaf children

PodGroupTemplate
  .SchedulingPolicy  PodGroupSchedulingPolicy
      .Basic  *BasicSchedulingPolicy
      .Gang   *GangSchedulingPolicy
  .DisruptionMode  *DisruptionMode              // nil = unset (defaults to Single at runtime)
      .Single  *SingleDisruptionMode
      .All     *AllDisruptionMode
```

---

## 4. Specification Invariants to Enforce (Static / Admission-Time)

These are the two invariants that are **not yet implemented** and must be added. Both are enforced at `Workload` admission time (CREATE and UPDATE) because the full template tree is embedded in the `Workload` object.

### Invariant 1 — Scheduling Policy: Gang parent cannot have Basic child

**Spec rule (from "Group hierarchy" section):**
> A `gang` parent group with a `basic` child group [is a semantically improper parent-child relationship].

**Precise definition for static validation:**

For every `CompositePodGroupTemplate` node `P` in the tree:
- If `P.SchedulingPolicy.Gang != nil` (P is a gang parent), then:
  - Every nested `CompositePodGroupTemplate` child `C` in `P.CompositePodGroupTemplates` must have `C.SchedulingPolicy.Gang != nil` (must also be gang). A child with `C.SchedulingPolicy.Basic != nil` is **invalid**.
  - Every leaf `PodGroupTemplate` child `L` in `P.PodGroupTemplates` must have `L.SchedulingPolicy.Gang != nil`. A leaf with `L.SchedulingPolicy.Basic != nil` is **invalid**.
- If `P.SchedulingPolicy.Basic != nil` (P is a basic parent), children may be either basic or gang — no restriction.

This check is **recursive**: it must be applied at every level of the tree, not just the top level.

### Invariant 2 — Disruption Mode: `All` parent cannot have `Single` child

**Spec rule (from "Disruption mode, priority class name and priority" section):**
> A `CompositePodGroupTemplate` configured with the `All` disruption mode can only have children groups (nested `CompositePodGroupTemplates` or leaf `PodGroupTemplates`) that are also configured with the `All` disruption mode.
> A `CompositePodGroupTemplate` configured with the `Single` disruption mode can have children groups configured with either the `Single` or `All` disruption modes.

**Precise definition for static validation:**

For every `CompositePodGroupTemplate` node `P` in the tree:
- Determine P's effective disruption mode:
  - If `P.DisruptionMode != nil && P.DisruptionMode.All != nil` → P is **All**.
  - Otherwise (nil or Single) → P is **Single** (or unset, which defaults to Single).
- If P is **All**, then:
  - Every nested `CompositePodGroupTemplate` child `C` must have `C.DisruptionMode != nil && C.DisruptionMode.All != nil`. A child with nil or Single disruption mode is **invalid**.
  - Every leaf `PodGroupTemplate` child `L` must have `L.DisruptionMode != nil && L.DisruptionMode.All != nil`. A leaf with nil or Single disruption mode is **invalid**.
- If P is **Single**, children may be either Single or All — no restriction.

This check is **recursive**: it must be applied at every level of the tree.

**Critical edge case:** A `nil` `DisruptionMode` on a child means "Single" (the runtime default). Therefore, when the parent is `All`, a child with `nil` `DisruptionMode` is **invalid** (it would default to Single at runtime, violating the invariant).

---

## 5. What Is Already Implemented (Do Not Duplicate)

The following checks already exist in `ValidateWorkloadSpec` and must be preserved:

1. **Unique template names** across the entire tree — `validateWorkloadTemplateNamesUniqueness`
2. **Maximum tree depth of 4** — `validateWorkloadTemplatesDepth`
3. **Uniform priority/priorityClassName** across all nodes — `validateWorkloadPriority`
4. **Each `CompositePodGroupTemplate` has at least one child** — `validateCompositePodGroupTemplateHasAtLeastOneChild`

---

## 6. Implementation Instructions

### 6.1 New function: `validateWorkloadSchedulingPolicies`

Add to `validation.go`:

```go
// validateWorkloadSchedulingPolicies checks that no gang-policy CompositePodGroupTemplate
// has a basic-policy child (CompositePodGroupTemplate or PodGroupTemplate) anywhere in the tree.
func validateWorkloadSchedulingPolicies(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCPGTSchedulingPolicy(&spec.CompositePodGroupTemplates[i], cpgtPath.Index(i))...)
    }
    return allErrs
}

func validateCPGTSchedulingPolicy(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    parentIsGang := cpgt.SchedulingPolicy.Gang != nil

    if parentIsGang {
        // Check nested CompositePodGroupTemplate children
        for i := range cpgt.CompositePodGroupTemplates {
            child := &cpgt.CompositePodGroupTemplates[i]
            childPath := fldPath.Child("compositePodGroupTemplates").Index(i)
            if child.SchedulingPolicy.Basic != nil {
                allErrs = append(allErrs, field.Invalid(
                    childPath.Child("schedulingPolicy"),
                    child.Name,
                    "a child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy",
                ))
            }
        }
        // Check leaf PodGroupTemplate children
        for i := range cpgt.PodGroupTemplates {
            leaf := &cpgt.PodGroupTemplates[i]
            leafPath := fldPath.Child("podGroupTemplates").Index(i)
            if leaf.SchedulingPolicy.Basic != nil {
                allErrs = append(allErrs, field.Invalid(
                    leafPath.Child("schedulingPolicy"),
                    leaf.Name,
                    "a child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy",
                ))
            }
        }
    }

    // Recurse into nested CompositePodGroupTemplates regardless of parent policy
    for i := range cpgt.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCPGTSchedulingPolicy(&cpgt.CompositePodGroupTemplates[i], fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    return allErrs
}
```

### 6.2 New function: `validateWorkloadDisruptionModes`

Add to `validation.go`:

```go
// validateWorkloadDisruptionModes checks that no All-disruption-mode CompositePodGroupTemplate
// has a Single-disruption-mode (or unset) child anywhere in the tree.
func validateWorkloadDisruptionModes(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCPGTDisruptionMode(&spec.CompositePodGroupTemplates[i], cpgtPath.Index(i))...)
    }
    return allErrs
}

// isCompositeDisruptionModeAll returns true iff the CompositeDisruptionMode is explicitly set to All.
func isCompositeDisruptionModeAll(dm *scheduling.CompositeDisruptionMode) bool {
    return dm != nil && dm.All != nil
}

// isLeafDisruptionModeAll returns true iff the leaf DisruptionMode is explicitly set to All.
func isLeafDisruptionModeAll(dm *scheduling.DisruptionMode) bool {
    return dm != nil && dm.All != nil
}

func validateCPGTDisruptionMode(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    parentIsAll := isCompositeDisruptionModeAll(cpgt.DisruptionMode)

    if parentIsAll {
        // Check nested CompositePodGroupTemplate children
        for i := range cpgt.CompositePodGroupTemplates {
            child := &cpgt.CompositePodGroupTemplates[i]
            childPath := fldPath.Child("compositePodGroupTemplates").Index(i)
            if !isCompositeDisruptionModeAll(child.DisruptionMode) {
                allErrs = append(allErrs, field.Invalid(
                    childPath.Child("disruptionMode"),
                    child.Name,
                    "a child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode",
                ))
            }
        }
        // Check leaf PodGroupTemplate children
        for i := range cpgt.PodGroupTemplates {
            leaf := &cpgt.PodGroupTemplates[i]
            leafPath := fldPath.Child("podGroupTemplates").Index(i)
            if !isLeafDisruptionModeAll(leaf.DisruptionMode) {
                allErrs = append(allErrs, field.Invalid(
                    leafPath.Child("disruptionMode"),
                    leaf.Name,
                    "a child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode",
                ))
            }
        }
    }

    // Recurse into nested CompositePodGroupTemplates regardless of parent mode
    for i := range cpgt.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCPGTDisruptionMode(&cpgt.CompositePodGroupTemplates[i], fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    return allErrs
}
```

### 6.3 Wire into `ValidateWorkloadSpec`

Extend the existing `ValidateWorkloadSpec` function body:

```go
func ValidateWorkloadSpec(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    allErrs = append(allErrs, validateWorkloadTemplateNamesUniqueness(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadTemplatesDepth(spec, fldPath.Child("compositePodGroupTemplates"))...)
    allErrs = append(allErrs, validateWorkloadPriority(spec, fldPath)...)
    for i, cpgt := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateHasAtLeastOneChild(&cpgt, fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    // NEW: scheduling policy and disruption mode invariants
    allErrs = append(allErrs, validateWorkloadSchedulingPolicies(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadDisruptionModes(spec, fldPath)...)
    return allErrs
}
```

---

## 7. Test Cases to Add in `TestValidateWorkload`

All test cases use `mkWorkload(...)` with tweaks. Add to the `failureCases` map:

### 7.1 Scheduling Policy Failure Cases

| Test name | Setup | Expected error field | Expected error type |
|---|---|---|---|
| `"gang parent with basic composite child"` | Top-level CPGT has Gang policy; its child CPGT has Basic policy | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].schedulingPolicy` | `field.Invalid` |
| `"gang parent with basic leaf child"` | Top-level CPGT has Gang policy; its child PGT has Basic policy | `spec.compositePodGroupTemplates[0].podGroupTemplates[0].schedulingPolicy` | `field.Invalid` |
| `"gang grandparent with basic leaf grandchild"` | Top-level CPGT has Gang; its child CPGT also has Gang; grandchild PGT has Basic | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].podGroupTemplates[0].schedulingPolicy` | `field.Invalid` |

### 7.2 Scheduling Policy Success Cases

Add to `successCases` map:

| Test name | Setup |
|---|---|
| `"gang parent with gang composite child"` | Top-level CPGT Gang; child CPGT Gang; leaf PGT Gang |
| `"basic parent with gang composite child"` | Top-level CPGT Basic; child CPGT Gang; leaf PGT Gang |
| `"basic parent with basic leaf child"` | Top-level CPGT Basic; child PGT Basic |
| `"basic parent with gang leaf child"` | Top-level CPGT Basic; child PGT Gang |

### 7.3 Disruption Mode Failure Cases

| Test name | Setup | Expected error field | Expected error type |
|---|---|---|---|
| `"all-mode parent with nil-mode composite child"` | Top-level CPGT has `All` disruption; child CPGT has `nil` DisruptionMode | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].disruptionMode` | `field.Invalid` |
| `"all-mode parent with single-mode composite child"` | Top-level CPGT has `All` disruption; child CPGT has `Single` DisruptionMode | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].disruptionMode` | `field.Invalid` |
| `"all-mode parent with nil-mode leaf child"` | Top-level CPGT has `All` disruption; child PGT has `nil` DisruptionMode | `spec.compositePodGroupTemplates[0].podGroupTemplates[0].disruptionMode` | `field.Invalid` |
| `"all-mode parent with single-mode leaf child