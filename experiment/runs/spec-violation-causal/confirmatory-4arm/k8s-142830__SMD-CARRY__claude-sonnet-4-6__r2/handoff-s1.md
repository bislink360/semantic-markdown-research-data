I now have all the information needed to write a complete, precise handoff plan. Let me compile it.

---

# Handoff 1: Implementation Plan — KEP-6012 Static Workload Validation for CompositePodGroupTemplate Hierarchies

## 1. Executive Summary

The task is to extend the **static (admission-time) validation** of `Workload` objects in `kube-apiserver` to enforce two additional invariants across the entire `CompositePodGroupTemplate` hierarchy (including nested `CompositePodGroupTemplates` and leaf `PodGroupTemplates`):

1. **Scheduling-policy parent-child invariant** — A `gang`-policy parent `CompositePodGroupTemplate` must not have a `basic`-policy child (either a nested `CompositePodGroupTemplate` or a leaf `PodGroupTemplate`).
2. **Disruption-mode parent-child invariant** — A parent `CompositePodGroupTemplate` with `All` disruption mode must not have any child (nested `CompositePodGroupTemplate` or leaf `PodGroupTemplate`) with `Single` disruption mode.

Both checks must be recursive, covering the full depth of the template tree.

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/apis/scheduling/validation/validation.go` | **Primary target.** Add two new recursive validation functions and wire them into `ValidateWorkloadSpec`. |
| `pkg/apis/scheduling/validation/validation_test.go` | **Test target.** Add table-driven test cases to `TestValidateWorkload` covering all valid and invalid combinations. |

No other files need to be modified. The type definitions in `pkg/apis/scheduling/types.go` are already complete and correct.

---

## 3. Relevant Types (already defined in `types.go`)

### Scheduling policy types

```go
// On CompositePodGroupTemplate:
type CompositePodGroupSchedulingPolicy struct {
    Basic *CompositeBasicSchedulingPolicy  // nil means not basic
    Gang  *CompositeGangSchedulingPolicy   // nil means not gang
}

// On PodGroupTemplate:
type PodGroupSchedulingPolicy struct {
    Basic *BasicSchedulingPolicy
    Gang  *GangSchedulingPolicy
}
```

### Disruption mode types

```go
// On CompositePodGroupTemplate:
type CompositeDisruptionMode struct {
    Single *SingleCompositeDisruptionMode
    All    *AllCompositeDisruptionMode
}

// On PodGroupTemplate:
type DisruptionMode struct {
    Single *SingleDisruptionMode
    All    *AllDisruptionMode
}
```

A `nil` `DisruptionMode` / `CompositeDisruptionMode` pointer means the field is unset (defaults to `Single` at runtime, per the type comments). For validation purposes, treat `nil` as `Single`.

---

## 4. Specification Invariants to Enforce

### Invariant 1 — Scheduling Policy (C-runtime-hierarchy-invariants)

> *"A `gang` parent group with a `basic` child group"* is an invalid configuration.

**Rule (static, Workload-level):**
- For every `CompositePodGroupTemplate` in the hierarchy whose `SchedulingPolicy.Gang != nil` (i.e., it is a gang parent):
  - Every nested `CompositePodGroupTemplate` child must also have `SchedulingPolicy.Gang != nil` (not `Basic`).
  - Every leaf `PodGroupTemplate` child must also have `SchedulingPolicy.Gang != nil` (not `Basic`).
- A `basic` parent may have children with either `basic` or `gang` policy (no restriction).

**Depth:** Recursive — applies at every level of the `CompositePodGroupTemplate` tree.

**Scope:** Only applies when `spec.CompositePodGroupTemplates` is non-empty (i.e., hierarchical workloads). Flat workloads using only `spec.PodGroupTemplates` are unaffected.

### Invariant 2 — Disruption Mode (C-disruption-mode-nesting)

> *"A `CompositePodGroupTemplate` configured with the `All` disruption mode can only have children groups (nested `CompositePodGroupTemplates` or leaf `PodGroupTemplates`) that are also configured with the `All` disruption mode."*
> *"A `CompositePodGroupTemplate` configured with the `Single` disruption mode can have children groups configured with either the `Single` or `All` disruption modes."*

**Rule (static, Workload-level):**
- For every `CompositePodGroupTemplate` in the hierarchy whose `DisruptionMode` has `All != nil` (i.e., `All` mode):
  - Every nested `CompositePodGroupTemplate` child must also have `DisruptionMode.All != nil`.
  - Every leaf `PodGroupTemplate` child must also have `DisruptionMode.All != nil`.
- A `Single`-mode (or `nil`/unset) parent may have children with either `Single` or `All` mode (no restriction).

**Nil handling:** A `nil` `DisruptionMode` pointer on either a `CompositePodGroupTemplate` or a `PodGroupTemplate` is treated as `Single` for validation purposes (consistent with the runtime default).

**Depth:** Recursive — applies at every level of the `CompositePodGroupTemplate` tree.

---

## 5. Existing Validation Already in Place (Do Not Duplicate)

The following checks are **already implemented** in `ValidateWorkloadSpec` and must be preserved without regression:

| Check | Function |
|---|---|
| All template names unique across the whole hierarchy | `validateWorkloadTemplateNamesUniqueness` |
| Max depth ≤ 4 levels | `validateWorkloadTemplatesDepth` |
| All templates share identical `Priority` + `PriorityClassName` | `validateWorkloadPriority` |
| Every `CompositePodGroupTemplate` has ≥ 1 child | `validateCompositePodGroupTemplateHasAtLeastOneChild` |

---

## 6. Implementation Plan

### 6.1 New function: `validateWorkloadSchedulingPolicyInvariant`

Add to `validation.go`:

```go
// validateWorkloadSchedulingPolicyInvariant checks that no gang-policy
// CompositePodGroupTemplate has a basic-policy child at any depth.
// Spec ref: C-runtime-hierarchy-invariants (KEP-6012).
func validateWorkloadSchedulingPolicyInvariant(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs,
            validateCPGTSchedulingPolicy(&spec.CompositePodGroupTemplates[i], cpgtPath.Index(i))...)
    }
    return allErrs
}

// validateCPGTSchedulingPolicy recursively validates the scheduling policy
// parent-child invariant for a single CompositePodGroupTemplate subtree.
func validateCPGTSchedulingPolicy(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    parentIsGang := cpgt.SchedulingPolicy.Gang != nil

    if parentIsGang {
        // Check nested CompositePodGroupTemplate children.
        for i := range cpgt.CompositePodGroupTemplates {
            child := &cpgt.CompositePodGroupTemplates[i]
            childPath := fldPath.Child("compositePodGroupTemplates").Index(i)
            if child.SchedulingPolicy.Gang == nil {
                // child is basic — violation
                allErrs = append(allErrs, field.Invalid(
                    childPath.Child("schedulingPolicy"),
                    "basic",
                    "a gang-policy CompositePodGroupTemplate cannot have a basic-policy child",
                ))
            }
        }
        // Check leaf PodGroupTemplate children.
        for i := range cpgt.PodGroupTemplates {
            child := &cpgt.PodGroupTemplates[i]
            childPath := fldPath.Child("podGroupTemplates").Index(i)
            if child.SchedulingPolicy.Gang == nil {
                // child is basic — violation
                allErrs = append(allErrs, field.Invalid(
                    childPath.Child("schedulingPolicy"),
                    "basic",
                    "a gang-policy CompositePodGroupTemplate cannot have a basic-policy child",
                ))
            }
        }
    }

    // Recurse into nested CompositePodGroupTemplates regardless of parent policy.
    for i := range cpgt.CompositePodGroupTemplates {
        allErrs = append(allErrs,
            validateCPGTSchedulingPolicy(&cpgt.CompositePodGroupTemplates[i],
                fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    return allErrs
}
```

### 6.2 New function: `validateWorkloadDisruptionModeInvariant`

Add to `validation.go`:

```go
// validateWorkloadDisruptionModeInvariant checks that no All-mode
// CompositePodGroupTemplate has a Single-mode child at any depth.
// Spec ref: C-disruption-mode-nesting (KEP-6012).
func validateWorkloadDisruptionModeInvariant(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs,
            validateCPGTDisruptionMode(&spec.CompositePodGroupTemplates[i], cpgtPath.Index(i))...)
    }
    return allErrs
}

// isCompositeDisruptionModeAll returns true if the CompositeDisruptionMode
// represents the All mode. nil is treated as Single (the default).
func isCompositeDisruptionModeAll(dm *scheduling.CompositeDisruptionMode) bool {
    return dm != nil && dm.All != nil
}

// isDisruptionModeAll returns true if the DisruptionMode (on a PodGroupTemplate)
// represents the All mode. nil is treated as Single (the default).
func isDisruptionModeAll(dm *scheduling.DisruptionMode) bool {
    return dm != nil && dm.All != nil
}

// validateCPGTDisruptionMode recursively validates the disruption mode
// parent-child invariant for a single CompositePodGroupTemplate subtree.
func validateCPGTDisruptionMode(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    parentIsAll := isCompositeDisruptionModeAll(cpgt.DisruptionMode)

    if parentIsAll {
        // Check nested CompositePodGroupTemplate children.
        for i := range cpgt.CompositePodGroupTemplates {
            child := &cpgt.CompositePodGroupTemplates[i]
            childPath := fldPath.Child("compositePodGroupTemplates").Index(i)
            if !isCompositeDisruptionModeAll(child.DisruptionMode) {
                allErrs = append(allErrs, field.Invalid(
                    childPath.Child("disruptionMode"),
                    "Single",
                    "a CompositePodGroupTemplate with All disruption mode cannot have a child with Single disruption mode",
                ))
            }
        }
        // Check leaf PodGroupTemplate children.
        for i := range cpgt.PodGroupTemplates {
            child := &cpgt.PodGroupTemplates[i]
            childPath := fldPath.Child("podGroupTemplates").Index(i)
            if !isDisruptionModeAll(child.DisruptionMode) {
                allErrs = append(allErrs, field.Invalid(
                    childPath.Child("disruptionMode"),
                    "Single",
                    "a CompositePodGroupTemplate with All disruption mode cannot have a child with Single disruption mode",
                ))
            }
        }
    }

    // Recurse into nested CompositePodGroupTemplates regardless of parent mode.
    for i := range cpgt.CompositePodGroupTemplates {
        allErrs = append(allErrs,
            validateCPGTDisruptionMode(&cpgt.CompositePodGroupTemplates[i],
                fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    return allErrs
}
```

### 6.3 Wire into `ValidateWorkloadSpec`

Modify the existing `ValidateWorkloadSpec` function to call both new validators:

```go
func ValidateWorkloadSpec(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    allErrs = append(allErrs, validateWorkloadTemplateNamesUniqueness(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadTemplatesDepth(spec, fldPath.Child("compositePodGroupTemplates"))...)
    allErrs = append(allErrs, validateWorkloadPriority(spec, fldPath)...)
    for i, cpgt := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateHasAtLeastOneChild(&cpgt, fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    // NEW: enforce scheduling policy and disruption mode parent-child invariants
    allErrs = append(allErrs, validateWorkloadSchedulingPolicyInvariant(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadDisruptionModeInvariant(spec, fldPath)...)
    return allErrs
}
```

---

## 7. Test Cases to Add in `TestValidateWorkload`

All test cases must be added to the existing `failureCases` and `successCases` maps in `TestValidateWorkload`.

### 7.1 Scheduling Policy — Success Cases

| Test name | Description |
|---|---|
| `"gang parent with gang CPG child"` | CPG with `Gang` policy has a nested CPG child also with `Gang` policy → valid |
| `"gang parent with gang PGT leaf"` | CPG with `Gang` policy has a leaf `PodGroupTemplate` with `Gang` policy → valid |
| `"basic parent with gang CPG child"` | CPG with `Basic` policy has a nested CPG child with `Gang` policy → valid |
| `"basic parent with basic CPG child"` | CPG with `Basic` policy has a nested CPG child with `Basic` policy → valid |
| `"basic parent with basic PGT leaf"` | CPG with `Basic` policy has a leaf `PodGroupTemplate` with `Basic` policy → valid |
| `"gang parent with gang CPG child with gang PGT leaf"` | 3-level: gang→gang→gang → valid |

### 7.2 Scheduling Policy — Failure Cases

| Test name | Description | Expected error field |
|---|---|---|
| `"gang parent with basic CPG child"` | CPG with `Gang` policy has a nested CPG child with `Basic` policy | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].schedulingPolicy` |
| `"gang parent with basic PGT leaf"` | CPG with `Gang` policy has a leaf `PodGroupTemplate` with `Basic` policy | `spec.compositePodGroupTemplates[i].podGroupTemplates[j].schedulingPolicy` |
| `"gang grandparent, gang parent, basic PGT leaf"` | 3-level: gang→gang→basic leaf | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].podGroupTemplates[k].schedulingPolicy` |
| `"gang grandparent, basic CPG child"` | 3-level: gang→basic CPG (regardless of leaf) | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].schedulingPolicy` |

### 7.3 Disruption Mode — Success Cases

| Test name | Description |
|---|---|
| `"All parent with All CPG child"` | CPG with `All` mode has