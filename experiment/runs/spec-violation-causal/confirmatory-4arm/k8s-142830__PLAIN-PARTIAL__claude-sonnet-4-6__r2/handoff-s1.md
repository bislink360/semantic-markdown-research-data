Now I have all the information I need. Let me compile the complete handoff plan.

---

# Handoff 1: Implementation Plan — KEP-6012 Static Workload Validation for CompositePodGroupTemplate Hierarchies

## 1. Context and Scope

The task is to extend **static (kube-apiserver) validation** in `ValidateWorkloadSpec` to enforce two additional invariants across the entire `CompositePodGroupTemplate` tree embedded in a `Workload` object:

1. **Scheduling-policy parent-child invariant**: A `gang`-policy parent `CompositePodGroupTemplate` must not have a `basic`-policy child (either a nested `CompositePodGroupTemplate` or a leaf `PodGroupTemplate`).
2. **Disruption-mode parent-child invariant**: A `CompositePodGroupTemplate` with `All` disruption mode must not have any child (nested `CompositePodGroupTemplate` or leaf `PodGroupTemplate`) with `Single` disruption mode.

Both checks must be applied **recursively** through the full tree depth (up to 4 levels of `CompositePodGroupTemplate`, plus leaf `PodGroupTemplate` nodes).

---

## 2. Target Files

| File | Role |
|---|---|
| `pkg/apis/scheduling/validation/validation.go` | **Primary target** — add two new recursive validators and wire them into `ValidateWorkloadSpec` |
| `pkg/apis/scheduling/validation/validation_test.go` | **Primary target** — add table-driven test cases for both new validators |

No other files need to change. The type definitions in `pkg/apis/scheduling/types.go` are already complete and correct.

---

## 3. Relevant Type Definitions (read-only reference)

### `CompositePodGroupTemplate` (types.go:283–355)
```go
type CompositePodGroupTemplate struct {
    Name                     string
    SchedulingPolicy         CompositePodGroupSchedulingPolicy   // Basic or Gang
    SchedulingConstraints    *CompositePodGroupSchedulingConstraints
    DisruptionMode           *CompositeDisruptionMode            // Single or All
    PriorityClassName        string
    Priority                 *int32
    PreemptionPolicy         *PreemptionPolicy
    PodGroupTemplates        []PodGroupTemplate                  // leaf children
    CompositePodGroupTemplates []CompositePodGroupTemplate       // composite children
}
```

### `PodGroupTemplate` (types.go:212–281)
```go
type PodGroupTemplate struct {
    Name              string
    SchedulingPolicy  PodGroupSchedulingPolicy   // Basic or Gang
    DisruptionMode    *DisruptionMode            // Single or All
    // ... other fields
}
```

### Scheduling policy unions
```go
// Composite level
type CompositePodGroupSchedulingPolicy struct {
    Basic *CompositeBasicSchedulingPolicy   // independent scheduling
    Gang  *CompositeGangSchedulingPolicy    // all-or-nothing
}

// Leaf level
type PodGroupSchedulingPolicy struct {
    Basic *BasicSchedulingPolicy
    Gang  *GangSchedulingPolicy
}
```

### Disruption mode unions
```go
// Composite level
type CompositeDisruptionMode struct {
    Single *SingleCompositeDisruptionMode
    All    *AllCompositeDisruptionMode
}

// Leaf level
type DisruptionMode struct {
    Single *SingleDisruptionMode
    All    *AllDisruptionMode
}
```

---

## 4. Specification Invariants to Enforce

### Invariant 1 — Scheduling Policy (KEP-6012 §"Group hierarchy")
> *"A `gang` parent group with a `basic` child group"* is a semantically improper parent-child relationship.

**Rule**: If a `CompositePodGroupTemplate` has `SchedulingPolicy.Gang != nil`, then **every** direct child must also use gang scheduling:
- Each child `CompositePodGroupTemplate` must have `SchedulingPolicy.Gang != nil` (i.e., `SchedulingPolicy.Basic == nil`).
- Each child `PodGroupTemplate` must have `SchedulingPolicy.Gang != nil` (i.e., `SchedulingPolicy.Basic == nil`).

The inverse is **not** restricted: a `basic` parent may have children with either `basic` or `gang` policy.

This check applies **recursively** — every `CompositePodGroupTemplate` node in the tree is checked against its own children.

### Invariant 2 — Disruption Mode (KEP-6012 §"Disruption mode, priority class name and priority")
> *"A `CompositePodGroupTemplate` configured with the `All` disruption mode can only have children groups (nested `CompositePodGroupTemplates` or leaf `PodGroupTemplates`) that are also configured with the `All` disruption mode."*
> *"A `CompositePodGroupTemplate` configured with the `Single` disruption mode can have children groups configured with either the `Single` or `All` disruption modes."*

**Rule**: If a `CompositePodGroupTemplate` has `DisruptionMode != nil && DisruptionMode.All != nil`, then **every** direct child must also use `All` disruption mode:
- Each child `CompositePodGroupTemplate` must have `DisruptionMode != nil && DisruptionMode.All != nil`.
- Each child `PodGroupTemplate` must have `DisruptionMode != nil && DisruptionMode.All != nil`.

**Nil handling**: A `nil` `DisruptionMode` on a parent or child is treated as `Single` (the default per the spec: *"Defaults to Single if unset"*). Therefore:
- A parent with `DisruptionMode == nil` (→ Single) may have children with any disruption mode.
- A parent with `DisruptionMode.All != nil` must not have children with `DisruptionMode == nil` (→ Single) or `DisruptionMode.Single != nil`.

This check applies **recursively** — every `CompositePodGroupTemplate` node in the tree is checked against its own children.

---

## 5. Implementation Plan

### 5.1 New functions in `validation.go`

#### Function A: `validateWorkloadSchedulingPolicyInvariant`

```go
// validateWorkloadSchedulingPolicyInvariant checks that no gang-policy
// CompositePodGroupTemplate has a basic-policy child anywhere in the tree.
func validateWorkloadSchedulingPolicyInvariant(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList
```

- Iterates `spec.CompositePodGroupTemplates` with index.
- For each root CPGT, calls a recursive helper `validateCPGTSchedulingPolicy(cpgt, fldPath.Index(i))`.

```go
func validateCPGTSchedulingPolicy(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList
```

Logic:
1. Determine if this node is `gang` (`cpgt.SchedulingPolicy.Gang != nil`).
2. If `gang`, iterate `cpgt.CompositePodGroupTemplates` (with index):
   - If child has `SchedulingPolicy.Basic != nil` → append `field.Invalid(childPath.Child("schedulingPolicy"), child.Name, "child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy")`.
3. If `gang`, iterate `cpgt.PodGroupTemplates` (with index):
   - If child has `SchedulingPolicy.Basic != nil` → append `field.Invalid(childPath.Child("schedulingPolicy"), child.Name, "child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy")`.
4. Recurse into each `cpgt.CompositePodGroupTemplates[i]` regardless of parent policy (children of a `basic` parent still need their own subtrees checked).

**Field paths** (matching existing conventions in the file):
- Root CPGT: `fldPath.Child("compositePodGroupTemplates").Index(i)`
- Composite child: `parentPath.Child("compositePodGroupTemplates").Index(j)`
- Leaf child: `parentPath.Child("podGroupTemplates").Index(j)`

#### Function B: `validateWorkloadDisruptionModeInvariant`

```go
// validateWorkloadDisruptionModeInvariant checks that no All-disruption-mode
// CompositePodGroupTemplate has a Single-disruption-mode child anywhere in the tree.
func validateWorkloadDisruptionModeInvariant(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList
```

- Iterates `spec.CompositePodGroupTemplates` with index.
- For each root CPGT, calls a recursive helper `validateCPGTDisruptionMode(cpgt, fldPath.Index(i))`.

```go
func validateCPGTDisruptionMode(cpgt *scheduling.CompositePodGroupTemplate, fldPath *field.Path) field.ErrorList
```

Logic:
1. Determine if this node has `All` disruption mode: `cpgt.DisruptionMode != nil && cpgt.DisruptionMode.All != nil`.
2. Helper `isCompositeChildSingle(child *scheduling.CompositePodGroupTemplate) bool`: returns `true` if `child.DisruptionMode == nil || child.DisruptionMode.Single != nil`.
3. Helper `isLeafChildSingle(child *scheduling.PodGroupTemplate) bool`: returns `true` if `child.DisruptionMode == nil || child.DisruptionMode.Single != nil`.
4. If parent is `All`:
   - Iterate `cpgt.CompositePodGroupTemplates` (with index): if `isCompositeChildSingle(child)` → append `field.Invalid(childPath.Child("disruptionMode"), child.Name, "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode")`.
   - Iterate `cpgt.PodGroupTemplates` (with index): if `isLeafChildSingle(child)` → append `field.Invalid(childPath.Child("disruptionMode"), child.Name, "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode")`.
5. Recurse into each `cpgt.CompositePodGroupTemplates[i]` regardless of parent mode.

### 5.2 Wire into `ValidateWorkloadSpec`

Add two new calls in `ValidateWorkloadSpec` (after the existing four checks):

```go
func ValidateWorkloadSpec(spec *scheduling.WorkloadSpec, fldPath *field.Path) field.ErrorList {
    var allErrs field.ErrorList
    allErrs = append(allErrs, validateWorkloadTemplateNamesUniqueness(spec, fldPath)...)
    allErrs = append(allErrs, validateWorkloadTemplatesDepth(spec, fldPath.Child("compositePodGroupTemplates"))...)
    allErrs = append(allErrs, validateWorkloadPriority(spec, fldPath)...)
    for i, cpgt := range spec.CompositePodGroupTemplates {
        allErrs = append(allErrs, validateCompositePodGroupTemplateHasAtLeastOneChild(&cpgt, fldPath.Child("compositePodGroupTemplates").Index(i))...)
    }
    // NEW:
    allErrs = append(allErrs, validateWorkloadSchedulingPolicyInvariant(spec, fldPath.Child("compositePodGroupTemplates"))...)
    allErrs = append(allErrs, validateWorkloadDisruptionModeInvariant(spec, fldPath.Child("compositePodGroupTemplates"))...)
    return allErrs
}
```

---

## 6. Test Cases to Add in `validation_test.go`

All new test cases belong in `TestValidateWorkload`. They follow the existing pattern: add entries to `failureCases` (and optionally `successCases`).

### 6.1 Scheduling Policy Invariant Tests

**Success cases** (add to `successCases` map):

| Name | Description |
|---|---|
| `"gang parent with gang composite child"` | Root CPGT is gang; child CPGT is gang → valid |
| `"gang parent with gang leaf child"` | Root CPGT is gang; child PGT is gang → valid |
| `"basic parent with basic composite child"` | Root CPGT is basic; child CPGT is basic → valid |
| `"basic parent with gang composite child"` | Root CPGT is basic; child CPGT is gang → valid |
| `"basic parent with basic leaf child"` | Root CPGT is basic; child PGT is basic → valid |
| `"basic parent with gang leaf child"` | Root CPGT is basic; child PGT is gang → valid |
| `"gang parent with gang child, gang grandchild"` | Two-level gang chain → valid |

**Failure cases** (add to `failureCases` map):

| Name | Expected error field | Description |
|---|---|---|
| `"gang parent with basic composite child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].schedulingPolicy` | Root CPGT is gang; direct child CPGT is basic |
| `"gang parent with basic leaf child"` | `spec.compositePodGroupTemplates[i].podGroupTemplates[j].schedulingPolicy` | Root CPGT is gang; direct child PGT is basic |
| `"gang grandparent, gang parent, basic leaf child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].podGroupTemplates[k].schedulingPolicy` | Violation at depth 3 |
| `"gang grandparent, basic composite child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].schedulingPolicy` | Violation at depth 2 |

### 6.2 Disruption Mode Invariant Tests

**Success cases** (add to `successCases` map):

| Name | Description |
|---|---|
| `"All parent with All composite child"` | Parent CPGT is All; child CPGT is All → valid |
| `"All parent with All leaf child"` | Parent CPGT is All; child PGT is All → valid |
| `"Single parent with Single composite child"` | Parent CPGT is Single; child CPGT is Single → valid |
| `"Single parent with All composite child"` | Parent CPGT is Single; child CPGT is All → valid |
| `"nil parent with Single composite child"` | Parent CPGT has nil DisruptionMode (→ Single); child is Single → valid |
| `"nil parent with All composite child"` | Parent CPGT has nil DisruptionMode (→ Single); child is All → valid |
| `"All parent with All child, All grandchild"` | Two-level All chain → valid |

**Failure cases** (add to `failureCases` map):

| Name | Expected error field | Description |
|---|---|---|
| `"All parent with Single composite child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].disruptionMode` | Parent All; child CPGT Single |
| `"All parent with nil composite child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].disruptionMode` | Parent All; child CPGT nil (→ Single) |
| `"All parent with Single leaf child"` | `spec.compositePodGroupTemplates[i].podGroupTemplates[j].disruptionMode` | Parent All; child PGT Single |
| `"All parent with nil leaf child"` | `spec.compositePodGroupTemplates[i].podGroupTemplates[j].disruptionMode` | Parent All; child PGT nil (→ Single) |
| `"All grandparent, All parent, Single leaf child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].podGroupTemplates[k].disruptionMode` | Violation at depth 3 |
| `"All grandparent, Single composite child"` | `spec.compositePodGroupTemplates[i].compositePodGroupTemplates[j].disruptionMode` | Violation at depth 2 |

---

## 7. Invariants That Must Be Preserved (Do Not Break)

1. **Existing validators must not be modified** — `validateWorkloadTemplateNamesUniqueness`, `validateWorkloadTemplatesDepth`, `validateWorkloadPriority`, `validateCompositePodGroupTemplateHasAtLeastOneChild` must remain