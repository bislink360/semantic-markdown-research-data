# Session 3 — Verification & Repair Summary

## Status: PARTIALLY REPAIRED — Test file still broken

---

## What Was Found

### `validation.go` — CORRECT ✅

The implementation in `pkg/apis/scheduling/validation/validation.go` is complete and correct:

1. **`ValidateWorkloadSpec`** — correctly calls both new validators at the end.
2. **`validateWorkloadSchedulingPolicies`** + **`validateCompositePodGroupTemplateSchedulingPolicy`** — correctly enforces the gang-parent/basic-child invariant recursively across CPGT nodes; leaf `PodGroupTemplate` children are explicitly excluded.
3. **`validateWorkloadDisruptionModes`** + **`validateCompositePodGroupTemplateDisruptionMode`** — correctly enforces the All-parent/Single-child invariant recursively for both composite and leaf children.
4. **Helper functions** (`isCompositeDisruptionModeAll`, `isCompositeDisruptionModeSingleOrUnset`, `isDisruptionModeSingleOrUnset`) — correct semantics (nil treated as Single per spec).

All error messages use `field.Invalid(...)` with appropriate field paths and descriptive messages.

---

## What Was Broken and Repair Attempts

### `validation_test.go` — BROKEN ❌

The prior session had removed the entire `TestValidateWorkload` function body AND the `TestValidateWorkloadUpdate` function declaration. During this session, repair attempts made the situation worse:

**Current broken state (as of end of session):**
- The closing `}` of `TestValidatePriorityClassUpdate` is missing (line ~181 has `}` for the inner `for` loop but the outer function is not closed).
- `TestValidateWorkload` is entirely absent.
- `TestValidateWorkloadUpdate` is entirely absent.
- The `// mkWorkload produces...` comment and `func mkWorkload(...)` appear at the wrong indentation level (inside an unclosed function).

---

## Manual Repair Required

A human must manually repair `pkg/apis/scheduling/validation/validation_test.go`. The file needs the following inserted **between line 181 (`\t\t}`) and line 182 (the blank line before `// mkWorkload`):**

```go
	}
}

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
		// Scheduling-policy success: gang parent with gang child CPGT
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
		// Scheduling-policy success: basic parent with gang child CPGT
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
		// Scheduling-policy success: gang parent with leaf PodGroupTemplate only (not a CPGT child)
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
		// Disruption-mode success: All parent with All composite child and All leaf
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
		// Disruption-mode success: Single parent may have All child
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
		// Disruption-mode success: nil parent (defaults to Single) may have All child
		"nil parent with all child": mkWorkload(func(w *scheduling.Workload) {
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
							DisruptionMode:   &scheduling.CompositeDisruptionMode{All: &scheduling.AllCompositeDisruptionMode{}},
							PodGroupTemplates: []scheduling.PodGroupTemplate{
								{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
							},
						},
					},
				},
			}
		}),
	}
	for name, workload := range successCases {
		errs := ValidateWorkload(workload)
		if len(errs) != 0 {
			t.Errorf("Expected success for %q: %v", name, errs)
		}
	}

	failureCases := map[string]struct {
		workload     *scheduling.Workload
		expectedErrs field.ErrorList
	}{
		"composite pod group template has no children": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.CompositePodGroupTemplates[0].PodGroupTemplates = nil
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0), "compositegroup1", "must have at least one child PodGroupTemplate or CompositePodGroupTemplate"),
			},
		},
		"no name": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Name = ""
			}),
			expectedErrs: field.ErrorList{
				field.Required(field.NewPath("metadata", "name"), "name or generateName is required"),
			},
		},
		"invalid name": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Name = ".workload"
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("metadata", "name"), ".workload", ""),
			},
		},
		"no namespace": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Namespace = ""
			}),
			expectedErrs: field.ErrorList{
				field.Required(field.NewPath("metadata", "namespace"), "Required value"),
			},
		},
		// Scheduling-policy failure: gang parent with basic child CPGT
		"gang parent with basic child CPGT": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{
					{
						Name:             "root",
						SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1}},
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
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("schedulingPolicy"), "basic", ""),
			},
		},
		// Disruption-mode failure: All parent with Single child CPGT
		"all parent with single child CPGT": {
			workload: mkWorkload(func(w *scheduling.Workload) {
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
								DisruptionMode:   &scheduling.CompositeDisruptionMode{Single: &scheduling.SingleCompositeDisruptionMode{}},
								PodGroupTemplates: []scheduling.PodGroupTemplate{
									{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
								},
							},
						},
					},
				}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("disruptionMode"), "single", ""),
			},
		},
		// Disruption-mode failure: All parent with nil (Single) child CPGT
		"all parent with nil child CPGT": {
			workload: mkWorkload(func(w *scheduling.Workload) {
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
								// DisruptionMode nil => defaults to Single
								PodGroupTemplates: []scheduling.PodGroupTemplate{
									{Name: "leaf", SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{Basic: &scheduling.BasicSchedulingPolicy{}}, DisruptionMode: &scheduling.DisruptionMode{All: &scheduling.AllDisruptionMode{}}},
								},
							},
						},
					},
				}
			}),
			expectedErrs: field