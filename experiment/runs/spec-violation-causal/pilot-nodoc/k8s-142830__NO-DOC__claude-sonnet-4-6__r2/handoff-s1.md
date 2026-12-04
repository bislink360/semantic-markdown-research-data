# Handoff 1 — Implementation Plan
## KEP-6012: Static Workload API Validation for CompositePodGroupTemplate Hierarchies

---

## 1. Context & Motivation

The scheduler currently enforces two cross-cutting invariants **at runtime** (scheduling cycle) via `validatePodGroupHierarchy` in `pkg/scheduler/schedule_one_podgroup.go` (lines 201–299):

1. **Scheduling-policy invariant** — A gang-scheduled parent `CompositePodGroupTemplate` must not have a basic-scheduled child (either a nested `CompositePodGroupTemplate` or a leaf `PodGroupTemplate`).
2. **Disruption-mode invariant** — A parent `CompositePodGroupTemplate` with `DisruptionMode.All` must not have a child (composite or leaf) with `DisruptionMode.Single`.

These invariants are currently **not checked statically** during `Workload` admission. The task is to move them into `ValidateWorkloadSpec` so they are caught at create/update time, before any runtime objects are created.

The existing `validateWorkloadPriority` function (lines 200–255 of `validation.go`) already demonstrates the correct recursive traversal pattern to follow.

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/apis/scheduling/validation/validation.go` | **Primary target** — add two new validation functions, wire into `ValidateWorkloadSpec` |
| `pkg/apis/scheduling/validation/validation_test.go` | **Primary target** — add test cases for both new invariants |

No other files need modification. The internal types (`pkg/apis/scheduling/types.go`) already contain all necessary structs. No new imports are needed beyond what is already present.

---

## 3. Internal Type Reference

All validation operates on the **internal** (non-versioned) types in `pkg/apis/scheduling/types.go`:

```
WorkloadSpec
  .PodGroupTemplates          []PodGroupTemplate
  .CompositePodGroupTemplates []CompositePodGroupTemplate

PodGroupTemplate
  .SchedulingPolicy           PodGroupSchedulingPolicy
      .Basic                  *BasicSchedulingPolicy   // non-nil → basic
      .Gang                   *GangSchedulingPolicy    // non-nil → gang
  .DisruptionMode             *DisruptionMode
      .Single                 *SingleDisruptionMode    // non-nil → single
      .All                    *AllDisruptionMode       // non-nil → all

CompositePodGroupTemplate
  .SchedulingPolicy           CompositePodGroupSchedulingPolicy
      .Basic                  *CompositeBasicSchedulingPolicy  // non-nil → basic
      .Gang                   *CompositeGangSchedulingPolicy   // non-nil → gang
  .DisruptionMode             *CompositeDisruptionMode
      .Single                 *SingleCompositeDisruptionMode   // non-nil → single
      .All                    *AllCompositeDisruptionMode      // non-nil → all
  .PodGroupTemplates          []PodGroupTemplate
  .CompositePodGroupTemplates []CompositePodGroupTemplate
```

**Helper predicates** (implement as unexported package-level helpers):

```go
// Scheduling policy
func cpgtIsGang(cpgt *scheduling.CompositePodGroupTemplate) bool {
    return cpgt.SchedulingPolicy.Gang != nil
}
func pgtIsBasic(pgt *scheduling.PodGroupTemplate) bool {
    return pgt.SchedulingPolicy.Basic != nil
}
func cpgtIsBasic(cpgt *scheduling.CompositePodGroupTemplate) bool {
    return cpgt.SchedulingPolicy.Basic != nil
}

// Disruption mode
func cpgtHasDisruptionModeAll(cpgt *scheduling.CompositePodGroupTemplate) bool {
    return cpgt.DisruptionMode != nil && cpgt.DisruptionMode.All != nil
}
func pgtHasDisruptionModeSingle(pgt *scheduling.PodGroupTemplate) bool {
    return pgt.DisruptionMode != nil && pgt.DisruptionMode.Single != nil
}
func cpgtHasDisruptionModeSingle(cpgt *scheduling.CompositePodGroupTemplate) bool {
    return cpgt.DisruptionMode != nil && cpgt.DisruptionMode.Single != nil
}
```

---

## 4. Invariants to Enforce

### Invariant A — Scheduling Policy (Gang-parent / Basic-child)

**Rule:** If a `CompositePodGroupTemplate` has `SchedulingPolicy.Gang != nil`, then **none** of its direct or transitive children may use basic scheduling. This applies to:
- Nested `CompositePodGroupTemplate` children (check `.SchedulingPolicy.Basic != nil`)
- Leaf `PodGroupTemplate` children (check `.SchedulingPolicy.Basic != nil`)

The check is **recursive**: a gang parent anywhere in the tree propagates the constraint to all descendants.

**Source:** `schedule_one_podgroup.go` line 253–255:
```go
if parent.IsGang() && pgi.IsBasic() {
    return newValidationErrorf("gang parent %q cannot have basic child %q", ...)
}
```

**Error type:** `field.Invalid`  
**Error message:** `"gang parent cannot have a basic-scheduled child"`  
**Field path:** the path to the offending child template (see §5 for exact path construction)

### Invariant B — Disruption Mode (All-parent / Single-child)

**Rule:** If a `CompositePodGroupTemplate` has `DisruptionMode.All != nil`, then **none** of its direct or transitive children may have `DisruptionMode.Single`. This applies to:
- Nested `CompositePodGroupTemplate` children (check `.DisruptionMode != nil && .DisruptionMode.Single != nil`)
- Leaf `PodGroupTemplate` children (check `.DisruptionMode != nil && .DisruptionMode.Single != nil`)

The check is **recursive**: an All-mode parent anywhere in the tree propagates the constraint to all descendants.

**Source:** `schedule_one_podgroup.go` line 257–259:
```go
if parent.HasDisruptionModeAll() && pgi.HasDisruptionModeSingle() {
    return newValidationErrorf("parent %q with All disruption mode cannot have child %q with Single disruption mode", ...)
}
```

**Error type:** `field.Invalid`  
**Error message:** `"parent with All disruption mode cannot have a child with Single disruption mode"`  
**Field path:** the path to the offending child template (see §5 for exact path construction)

---

## 5. Implementation Specification

### 5.1 New Functions in `validation.go`

#### `validateWorkloadSchedulingPolicy`

```go
// validateWorkloadSchedulingPolicy checks that no gang-scheduled CompositePodGroupTemplate
// has a basic-scheduled child (CompositePodGroupTemplate or PodGroupTemplate), recursively.
func validateWorkloadSchedulingPolicy(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtListPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs,
            validateCpgtSchedulingPolicy(&spec.CompositePodGroupTemplates[i], cpgtListPath.Index(i))...)
    }
    return allErrs
}

// validateCpgtSchedulingPolicy recursively validates scheduling policy constraints
// for a CompositePodGroupTemplate and all its descendants.
func validateCpgtSchedulingPolicy(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    parentIsGang := cpgt.SchedulingPolicy.Gang != nil

    // Check composite children
    childCpgtListPath := fldPath.Child("compositePodGroupTemplates")
    for i := range cpgt.CompositePodGroupTemplates {
        child := &cpgt.CompositePodGroupTemplates[i]
        childPath := childCpgtListPath.Index(i)
        if parentIsGang && child.SchedulingPolicy.Basic != nil {
            allErrs = append(allErrs, field.Invalid(childPath, child.Name,
                "gang parent cannot have a basic-scheduled child"))
        }
        // Recurse regardless — child may itself be gang with basic grandchildren
        allErrs = append(allErrs, validateCpgtSchedulingPolicy(child, childPath)...)
    }

    // Check leaf PodGroupTemplate children
    childPgtListPath := fldPath.Child("podGroupTemplates")
    for i := range cpgt.PodGroupTemplates {
        child := &cpgt.PodGroupTemplates[i]
        childPath := childPgtListPath.Index(i)
        if parentIsGang && child.SchedulingPolicy.Basic != nil {
            allErrs = append(allErrs, field.Invalid(childPath, child.Name,
                "gang parent cannot have a basic-scheduled child"))
        }
    }
    return allErrs
}
```

#### `validateWorkloadDisruptionMode`

```go
// validateWorkloadDisruptionMode checks that no CompositePodGroupTemplate with All disruption mode
// has a child (CompositePodGroupTemplate or PodGroupTemplate) with Single disruption mode, recursively.
func validateWorkloadDisruptionMode(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    cpgtListPath := fldPath.Child("compositePodGroupTemplates")
    for i := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs,
            validateCpgtDisruptionMode(&spec.CompositePodGroupTemplates[i], cpgtListPath.Index(i))...)
    }
    return allErrs
}

// validateCpgtDisruptionMode recursively validates disruption mode constraints
// for a CompositePodGroupTemplate and all its descendants.
func validateCpgtDisruptionMode(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    parentHasAll := cpgt.DisruptionMode != nil && cpgt.DisruptionMode.All != nil

    // Check composite children
    childCpgtListPath := fldPath.Child("compositePodGroupTemplates")
    for i := range cpgt.CompositePodGroupTemplates {
        child := &cpgt.CompositePodGroupTemplates[i]
        childPath := childCpgtListPath.Index(i)
        if parentHasAll && child.DisruptionMode != nil && child.DisruptionMode.Single != nil {
            allErrs = append(allErrs, field.Invalid(childPath, child.Name,
                "parent with All disruption mode cannot have a child with Single disruption mode"))
        }
        // Recurse regardless
        allErrs = append(allErrs, validateCpgtDisruptionMode(child, childPath)...)
    }

    // Check leaf PodGroupTemplate children
    childPgtListPath := fldPath.Child("podGroupTemplates")
    for i := range cpgt.PodGroupTemplates {
        child := &cpgt.PodGroupTemplates[i]
        childPath := childPgtListPath.Index(i)
        if parentHasAll && child.DisruptionMode != nil && child.DisruptionMode.Single != nil {
            allErrs = append(allErrs, field.Invalid(childPath, child.Name,
                "parent with All disruption mode cannot have a child with Single disruption mode"))
        }
    }
    return allErrs
}
```

### 5.2 Wire into `ValidateWorkloadSpec`

Extend the existing `ValidateWorkloadSpec` function (lines 111–120 of `validation.go`) to call both new validators:

```go
func ValidateWorkloadSpec(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    allErrs = append(allErrs, validateWorkloadTemplateNamesUniqueness(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadTemplatesDepth(spec, fldPath.Child("compositePodGroupTemplates"))...)
    allErrs = append(allErrs, validateWorkloadPriority(spec, fldPath)...)
    for i, cpgt := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateHasAtLeastOneChild(&cpgt, fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    // NEW: enforce scheduling policy and disruption mode invariants
    allErrs = append(allErrs, validateWorkloadSchedulingPolicy(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadDisruptionMode(spec, fldPath)...)
    return allErrs
}
```

---

## 6. Field Path Conventions

Follow the exact same conventions used by the existing validators:

| Situation | Path |
|---|---|
| Top-level CPGT at index `i` | `spec.compositePodGroupTemplates[i]` |
| Nested CPGT child at index `j` inside top-level CPGT `i` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j]` |
| Leaf PGT child at index `k` inside top-level CPGT `i` | `spec.compositePodGroupTemplates[i].podGroupTemplates[k]` |
| Leaf PGT child at index `k` inside nested CPGT `j` inside CPGT `i` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].podGroupTemplates[k]` |

The `field.Invalid` value argument is the **child's `.Name`** string (consistent with `validateCompositePodGroupTemplateHasAtLeastOneChild`).

---

## 7. Test Cases to Add in `validation_test.go`

All new test cases belong in the existing `TestValidateWorkload` failure-cases map. Use `mkWorkload()` as the base and apply tweaks. Each case must specify `expectedErrs` with exactly one `field.Invalid` error at the correct path.

### Scheduling Policy Tests

| Test name | Setup | Expected error path | Expected value |
|---|---|---|---|
| `"gang cpgt with basic cpgt child"` | Top-level CPGT[0] is gang; add a CPGT child with `Basic` policy | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0]` | child's `.Name` |
| `"gang cpgt with basic pgt child"` | Top-level CPGT[0] is gang; add a PGT child with `Basic` policy | `spec.compositePodGroupTemplates[0].podGroupTemplates[0]` | child's `.Name` |
| `"gang cpgt grandchild basic pgt"` | Top-level CPGT[0] is gang; nested CPGT child is also gang; leaf PGT grandchild is basic | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].podGroupTemplates[0]` | grandchild's `.Name` |
| `"gang cpgt nested basic cpgt grandchild"` | Top-level CPGT[0] is gang; nested CPGT child is gang; nested CPGT grandchild is basic | `spec.compositePodGroupTemplates[0].compositePodGroupTemplates[0].compositePodGroupTemplates[0]` | grandchild's `.Name` |

**Success cases to add** (in the success map):

| Test name | Setup |
|---|---|
| `"gang cpgt with gang cpgt child"` | Top-level CPGT is gang; child CPGT is also gang |
| `"gang cpgt with gang pgt child"` | Top-level CPGT is gang; child PGT is gang |
| `"basic cpgt with basic pgt child"` | Top-level CPGT is basic; child PGT is basic (no constraint) |
| `"basic cpgt with gang pgt child"` | Top-level CPGT is basic; child PGT is gang (no constraint) |

### Disruption Mode Tests

| Test name | Setup | Expected error path | Expected value |
|---|---|---|---|
| `"all-mode