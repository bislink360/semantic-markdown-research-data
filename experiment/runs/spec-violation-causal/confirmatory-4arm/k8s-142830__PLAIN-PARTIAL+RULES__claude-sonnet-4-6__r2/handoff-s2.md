# Handoff 2 — Implementation Summary

## Status: PARTIALLY COMPLETE — Test file requires manual completion

---

## Changes Made

### 1. `pkg/apis/scheduling/validation/validation.go` — COMPLETE

All required implementation changes were successfully applied:

#### 1a. `ValidateWorkloadSpec` extended (lines ~111–120)
Added two new calls at the end of the function body:
```go
// Enforce scheduling-policy and disruption-mode parent-child invariants.
allErrs = append(allErrs, validateWorkloadSchedulingPolicies(spec, fldPath)...)
allErrs = append(allErrs, validateWorkloadDisruptionModes(spec, fldPath)...)
```
The function comment was also updated to document the two new invariants.

#### 1b. Six new functions added (before `validateWorkloadTemplateNamesUniqueness`)

**Scheduling-policy invariant:**
- `validateWorkloadSchedulingPolicies(spec, fldPath)` — iterates top-level CPGTs and dispatches to the recursive checker.
- `validateCompositePodGroupTemplateSchedulingPolicy(cpgt, fldPath)` — recursively checks that a gang-policy CPGT does not have a basic-policy CPGT child at any depth. Leaf `PodGroupTemplate` children are explicitly excluded from this check.

**Disruption-mode invariant:**
- `validateWorkloadDisruptionModes(spec, fldPath)` — iterates top-level CPGTs and dispatches to the recursive checker.
- `isCompositeDisruptionModeAll(dm)` — helper: returns true iff `dm != nil && dm.All != nil`.
- `isCompositeDisruptionModeSingleOrUnset(dm)` — helper: returns true iff `dm == nil || dm.Single != nil` (nil treated as Single per spec).
- `isDisruptionModeSingleOrUnset(dm)` — helper for leaf `PodGroupTemplate`: returns true iff `dm == nil || dm.Single != nil`.
- `validateCompositePodGroupTemplateDisruptionMode(cpgt, fldPath)` — recursively checks that an All-mode CPGT does not have a Single-mode (or nil/unset) child CPGT or leaf PGT at any depth.

All error messages use `field.Invalid(...)` with descriptive messages matching the spec invariants.

---

### 2. `pkg/apis/scheduling/validation/validation_test.go` — INCOMPLETE

The test file was in an inconsistent state during editing (the `successCases` map declaration had been removed from `TestValidateWorkload` by a prior partial edit). The session budget ran out before the complete replacement could be applied.

#### What the Verifier must do to complete the test file:

Replace the `TestValidateWorkload` function body with the following complete version:

```go
func TestValidateWorkload(t *testing.T) {
	successCases := map[string]*scheduling.Workload{
		"basic and gang policies": mkWorkload(),
		"no controllerRef": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.ControllerRef = nil
		}),
		"no pod group scheduling constraints": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates[1].SchedulingConstraints = nil
		}),
		"no composite pod group scheduling constraints": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.CompositePodGroupTemplates[1].SchedulingConstraints = nil
		}),
		// Scheduling-policy success cases
		"gang parent with gang child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
							},
						},
					},
				},
			}
		}),
		"basic parent with gang child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
							},
						},
					},
				},
			}
		}),
		"basic parent with basic child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
							},
						},
					},
				},
			}
		}),
		"gang parent with leaf PodGroupTemplate only": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
					PodGroupTemplates: []scheduling.PodGroupTemplate{
						{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
					},
				},
			}
		}),
		"gang grandparent gang parent gang leaf CPGT": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "gp",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "p",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
							CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
								{
									Name:             "c",
									SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
									PodGroupTemplates: []scheduling.PodGroupTemplate{
										{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
									},
								},
							},
						},
					},
				},
			}
		}),
		// Disruption-mode success cases
		"all parent with all composite child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.AllCompositeDisruptionMode{}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
							DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.AllCompositeDisruptionMode{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
							},
						},
					},
				},
			}
		}),
		"all parent with all leaf child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.AllCompositeDisruptionMode{}},
					PodGroupTemplates: []scheduling.PodGroupTemplate{
						{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
					},
				},
			}
		}),
		"single parent with all composite child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					DisruptionMode:   &scheduling.CompositeDisruptionMode{Single: &scheduling.SingleCompositeDisruptionMode{}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
							DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.AllCompositeDisruptionMode{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
							},
						},
					},
				},
			}
		}),
		"single parent with single composite child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					DisruptionMode:   &scheduling.CompositeDisruptionMode{Single: &scheduling.SingleCompositeDisruptionMode{}},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
							DisruptionMode:   &scheduling.CompositeDisruptionMode{Single: &scheduling.SingleCompositeDisruptionMode{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
							},
						},
					},
				},
			}
		}),
		"nil parent with single child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					// DisruptionMode nil => defaults to Single
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
							DisruptionMode:   &scheduling.CompositeDisruptionMode{Single: &scheduling.SingleCompositeDisruptionMode{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}},
							},
						},
					},
				},
			}
		}),
		"nil parent with all child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					// DisruptionMode nil => defaults to Single, may have All child
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{
						{
							Name:             "child",
							SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
							DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.AllCompositeDisruptionMode{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
							},
						},
					},
				},
			}
		}),
		"all grandparent all parent all leaf": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
				{
					Name:             "gp",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Basic: &scheduling.CompositeBasicSchedulingPolicy{}},
					DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.