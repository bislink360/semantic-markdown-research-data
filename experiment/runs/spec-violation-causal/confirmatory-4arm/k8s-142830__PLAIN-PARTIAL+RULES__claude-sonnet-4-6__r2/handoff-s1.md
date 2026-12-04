# Handoff 1 — Implementation Plan: KEP-6012 Static Workload Validation for CompositePodGroupTemplate Hierarchies

## 1. Context & Scope

This task extends the **static (admission-time) validation** of `Workload` objects in `kube-apiserver` to enforce two new recursive invariants across the entire `CompositePodGroupTemplate` hierarchy:

1. **Scheduling-policy parent-child invariant** — a `Gang`-policy parent may not have a `Basic`-policy child at any level.
2. **Disruption-mode parent-child invariant** — a parent with `All` disruption mode may not have any child (composite or leaf) with `Single` disruption mode at any level.

Both invariants must be checked recursively through every `CompositePodGroupTemplate` node and down to every leaf `PodGroupTemplate`.

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/apis/scheduling/validation/validation.go` | **Primary change** — add two new validator functions and wire them into `ValidateWorkloadSpec` |
| `pkg/apis/scheduling/validation/validation_test.go` | **Primary change** — add table-driven test cases for both invariants |

No other files require modification. The internal types (`CompositePodGroupTemplate`, `PodGroupTemplate`, `CompositeDisruptionMode`, `DisruptionMode`, `CompositePodGroupSchedulingPolicy`) are already fully defined in `pkg/apis/scheduling/types.go` and need no changes.

---

## 3. Exact Specification Invariants to Enforce

### 3.1 Scheduling-Policy Invariant (KEP spec §"Group hierarchy")

> *"A `gang` parent group with a `basic` child group"* is an invalid parent-child relationship.

Precise rules:
- A `CompositePodGroupTemplate` whose `SchedulingPolicy.Gang != nil` (gang parent) **must not** have any direct or indirect child `CompositePodGroupTemplate` whose `SchedulingPolicy.Basic != nil` (basic child).
- A `CompositePodGroupTemplate` whose `SchedulingPolicy.Basic != nil` (basic parent) **may** have children with either `Basic` or `Gang` policy — no restriction.
- Leaf `PodGroupTemplate` nodes carry a `PodGroupSchedulingPolicy` (not `CompositePodGroupSchedulingPolicy`). The spec invariant is stated only for composite-to-composite parent-child relationships; leaf `PodGroupTemplate` children are **not** subject to this check (they always have their own `PodGroupSchedulingPolicy` which is independent).
- The check is **recursive**: it must traverse the full subtree, not just direct children.

### 3.2 Disruption-Mode Invariant (KEP spec §"Disruption mode, priority class name and priority")

> *"A `CompositePodGroupTemplate` configured with the `All` disruption mode can only have children groups (nested `CompositePodGroupTemplates` or leaf `PodGroupTemplates`) that are also configured with the `All` disruption mode."*
> *"A `CompositePodGroupTemplate` configured with the `Single` disruption mode can have children groups configured with either the `Single` or `All` disruption modes."*

Precise rules:
- A `CompositePodGroupTemplate` with `DisruptionMode.All != nil` (All-mode parent) **must not** have any direct child `CompositePodGroupTemplate` with `DisruptionMode.Single != nil`, nor any direct child `PodGroupTemplate` with `DisruptionMode.Single != nil`.
- A `CompositePodGroupTemplate` with `DisruptionMode.Single != nil` (Single-mode parent) **may** have children with either `Single` or `All` disruption mode — no restriction.
- A `CompositePodGroupTemplate` with `DisruptionMode == nil` (unset, defaults to `Single`) is treated as `Single` for the purpose of this check — it **may** have children with either mode.
- A child `CompositePodGroupTemplate` with `DisruptionMode == nil` is treated as `Single` — it is **forbidden** under an `All`-mode parent.
- A child `PodGroupTemplate` with `DisruptionMode == nil` is treated as `Single` — it is **forbidden** under an `All`-mode parent.
- The check is **recursive**: if a child is itself an `All`-mode `CompositePodGroupTemplate`, its own children must also satisfy the invariant (which they will, since they must all be `All`-mode, and the recursion will verify their children too).

### 3.3 Invariants Already Enforced (Do Not Duplicate)

The following checks already exist in `ValidateWorkloadSpec` and must be preserved without modification:
- Template name uniqueness across the entire hierarchy (`validateWorkloadTemplateNamesUniqueness`)
- Maximum hierarchy depth of 4 (`validateWorkloadTemplatesDepth`)
- Uniform priority/priorityClassName across all templates (`validateWorkloadPriority`)
- Each `CompositePodGroupTemplate` has at least one child (`validateCompositePodGroupTemplateHasAtLeastOneChild`)

---

## 4. Implementation Details

### 4.1 New Function: `validateWorkloadSchedulingPolicies`

Add to `validation.go`:

```go
// validateWorkloadSchedulingPolicies checks that no gang-policy CompositePodGroupTemplate
// has a basic-policy CompositePodGroupTemplate child anywhere in its subtree.
func validateWorkloadSchedulingPolicies(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateSchedulingPolicy(
            &spec.CompositePodGroupTemplates[i],
            cpgtPath.Index(i),
        )...)
    }
    return allErrs
}

// validateCompositePodGroupTemplateSchedulingPolicy recursively validates that
// a gang-policy parent does not contain a basic-policy child at any depth.
func validateCompositePodGroupTemplateSchedulingPolicy(
    cpgt *scheduling.CompositePodGroupTemplate,
    fldPath *field.Path,
) field.ErrorList {
    var allErrs field.ErrorList
    parentIsGang := cpgt.SchedulingPolicy.Gang != nil

    childCPGTPath := fldPath.Child("compositePodGroupTemplates")
    for i := range cpgt.CompositePodGroupTemplates {
        child := &cpgt.CompositePodGroupTemplates[i]
        if parentIsGang && child.SchedulingPolicy.Basic != nil {
            allErrs = append(allErrs, field.Invalid(
                childCPGTPath.Index(i).Child("schedulingPolicy"),
                "basic",
                "a gang-policy CompositePodGroupTemplate cannot have a basic-policy child CompositePodGroupTemplate",
            ))
        }
        // Recurse regardless of error — collect all violations.
        allErrs = append(allErrs, validateCompositePodGroupTemplateSchedulingPolicy(child, childCPGTPath.Index(i))...)
    }
    // Leaf PodGroupTemplates are not subject to this check.
    return allErrs
}
```

### 4.2 New Function: `validateWorkloadDisruptionModes`

Add to `validation.go`:

```go
// validateWorkloadDisruptionModes checks that no All-mode CompositePodGroupTemplate
// has a Single-mode (or unset/nil) child at any depth, for both composite and leaf children.
func validateWorkloadDisruptionModes(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateDisruptionMode(
            &spec.CompositePodGroupTemplates[i],
            cpgtPath.Index(i),
        )...)
    }
    return allErrs
}

// isCompositeDisruptionModeAll returns true if the CompositeDisruptionMode is explicitly All.
func isCompositeDisruptionModeAll(dm *scheduling.CompositeDisruptionMode) bool {
    return dm != nil && dm.All != nil
}

// isCompositeDisruptionModeSingleOrUnset returns true if the CompositeDisruptionMode is
// Single or nil (unset defaults to Single).
func isCompositeDisruptionModeSingleOrUnset(dm *scheduling.CompositeDisruptionMode) bool {
    return dm == nil || dm.Single != nil
}

// isDisruptionModeSingleOrUnset returns true if the leaf PodGroupTemplate DisruptionMode
// is Single or nil (unset defaults to Single).
func isDisruptionModeSingleOrUnset(dm *scheduling.DisruptionMode) bool {
    return dm == nil || dm.Single != nil
}

// validateCompositePodGroupTemplateDisruptionMode recursively validates that
// an All-mode parent does not contain a Single-mode (or unset) child at any depth.
func validateCompositePodGroupTemplateDisruptionMode(
    cpgt *scheduling.CompositePodGroupTemplate,
    fldPath *field.Path,
) field.ErrorList {
    var allErrs field.ErrorList
    parentIsAll := isCompositeDisruptionModeAll(cpgt.DisruptionMode)

    // Check composite children.
    childCPGTPath := fldPath.Child("compositePodGroupTemplates")
    for i := range cpgt.CompositePodGroupTemplates {
        child := &cpgt.CompositePodGroupTemplates[i]
        if parentIsAll && isCompositeDisruptionModeSingleOrUnset(child.DisruptionMode) {
            allErrs = append(allErrs, field.Invalid(
                childCPGTPath.Index(i).Child("disruptionMode"),
                "single",
                "a CompositePodGroupTemplate with 'All' disruption mode cannot have a child CompositePodGroupTemplate with 'Single' (or unset) disruption mode",
            ))
        }
        // Recurse regardless of error — collect all violations.
        allErrs = append(allErrs, validateCompositePodGroupTemplateDisruptionMode(child, childCPGTPath.Index(i))...)
    }

    // Check leaf PodGroupTemplate children.
    childPGTPath := fldPath.Child("podGroupTemplates")
    for i := range cpgt.PodGroupTemplates {
        leaf := &cpgt.PodGroupTemplates[i]
        if parentIsAll && isDisruptionModeSingleOrUnset(leaf.DisruptionMode) {
            allErrs = append(allErrs, field.Invalid(
                childPGTPath.Index(i).Child("disruptionMode"),
                "single",
                "a CompositePodGroupTemplate with 'All' disruption mode cannot have a child PodGroupTemplate with 'Single' (or unset) disruption mode",
            ))
        }
    }
    return allErrs
}
```

### 4.3 Wire Into `ValidateWorkloadSpec`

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
    // NEW: enforce scheduling-policy and disruption-mode parent-child invariants
    allErrs = append(allErrs, validateWorkloadSchedulingPolicies(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadDisruptionModes(spec, fldPath)...)
    return allErrs
}
```

---

## 5. Test Cases to Add in `validation_test.go`

All new cases belong inside `TestValidateWorkload` (failure cases map) and a new success-cases block. Use the existing `mkWorkload()` helper as the baseline.

### 5.1 Scheduling-Policy Tests

**Success cases** (add to `successCases` map):

| Name | Description |
|---|---|
| `"gang parent with gang child"` | Root CPGT is gang; child CPGT is gang — valid |
| `"basic parent with gang child"` | Root CPGT is basic; child CPGT is gang — valid |
| `"basic parent with basic child"` | Root CPGT is basic; child CPGT is basic — valid |
| `"gang parent with leaf PodGroupTemplate only"` | Gang CPGT has only PodGroupTemplate children — valid (leaf PGTs not subject to this check) |
| `"gang grandparent, gang parent, gang leaf CPGT"` | Three-level all-gang hierarchy — valid |

**Failure cases** (add to `failureCases` map):

| Name | Expected error field | Description |
|---|---|---|
| `"gang parent with basic child"` | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].schedulingPolicy` | Direct gang→basic violation |
| `"gang grandparent with basic grandchild"` | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].compositePodGroupTemplates[0].schedulingPolicy` | Indirect (depth-2) gang→basic violation |
| `"gang parent with basic child among siblings"` | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[1].schedulingPolicy` | Second sibling is basic under gang parent |
| `"multiple gang-basic violations"` | Two errors at different paths | Two separate gang→basic violations in same tree; both reported |

### 5.2 Disruption-Mode Tests

**Success cases** (add to `successCases` map):

| Name | Description |
|---|---|
| `"all parent with all composite child"` | CPGT All → child CPGT All — valid |
| `"all parent with all leaf child"` | CPGT All → child PGT All — valid |
| `"all parent with all composite and all leaf children"` | CPGT All → mixed all-composite + all-leaf — valid |
| `"single parent with all composite child"` | CPGT Single → child CPGT All — valid |
| `"single parent with single composite child"` | CPGT Single → child CPGT Single — valid |
| `"single parent with single leaf child"` | CPGT Single → child PGT Single — valid |
| `"nil parent with single child"` | CPGT nil (defaults Single) → child CPGT Single — valid |
| `"nil parent with all child"` | CPGT nil (defaults Single) → child CPGT All — valid |
| `"all grandparent, all parent, all leaf"` | Three-level all-All hierarchy — valid |
| `"all parent with nil-mode composite child is invalid"` | (this is a failure case — see below) | |

**Failure cases** (add to `failureCases` map):

| Name | Expected error field | Description |
|---|---|---|
| `"all parent with single composite child"` | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].disruptionMode` | Direct All→Single composite violation |
| `"all parent with nil composite child"` | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].disruptionMode` | Direct All→nil (defaults Single) composite violation |
| `"all parent with single leaf child"` | `spec.compositePodGroupTemplates[0].podGroupTemplates[0].disruptionMode` | Direct All→Single leaf violation |
| `"all parent with nil leaf child"` | `spec