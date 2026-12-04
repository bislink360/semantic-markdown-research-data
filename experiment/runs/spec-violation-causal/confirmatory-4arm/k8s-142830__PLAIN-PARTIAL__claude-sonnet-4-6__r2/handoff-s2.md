# Handoff 2: Implementation Summary

## Session Status: PARTIALLY COMPLETE — Requires Verifier Intervention

The previous edit accidentally corrupted `validation_test.go` by deleting the `"too long namespace"` failure case and the closing `}` of the `failureCases` map, replacing them with orphaned `t.Run(...)` code. The file is currently **syntactically broken** at lines 340–355.

---

## Changes Made

### 1. `pkg/apis/scheduling/validation/validation.go` — COMPLETE ✅

Added two new validators and wired them into `ValidateWorkloadSpec`:

**`ValidateWorkloadSpec`** — updated comment and added two new calls:
```go
allErrs = append(allErrs, validateWorkloadSchedulingPolicyInvariant(spec, fldPath.Child("compositePodGroupTemplates"))...)
allErrs = append(allErrs, validateWorkloadDisruptionModeInvariant(spec, fldPath.Child("compositePodGroupTemplates"))...)
```

**New functions added** (after `validateCompositePodGroupTemplateHasAtLeastOneChild`):
- `validateWorkloadSchedulingPolicyInvariant` — iterates root CPGTs, calls recursive helper
- `validateCPGTSchedulingPolicy` — if parent is gang, checks all composite and leaf children are not basic; recurses into composite children regardless
- `validateWorkloadDisruptionModeInvariant` — iterates root CPGTs, calls recursive helper
- `isCompositeChildDisruptionModeSingle` — returns true if child CPGT has nil or Single disruption mode
- `isLeafChildDisruptionModeSingle` — returns true if child PGT has nil or Single disruption mode
- `validateCPGTDisruptionMode` — if parent is All, checks all composite and leaf children are not Single/nil; recurses into composite children regardless

### 2. `pkg/apis/scheduling/validation/validation_test.go` — PARTIALLY COMPLETE ⚠️

**Successfully applied:**
- `mkWorkload` baseline fixed: `childgroup2` changed from `Basic` to `Gang` policy (so the baseline passes the new scheduling policy invariant)

**Accidentally broken by last edit:**
- The `"too long namespace"` failure case was deleted
- The closing `}` of `failureCases` map was deleted  
- Orphaned `t.Run(...)` code was left in the map literal position (lines 342–355)
- The new test cases for both invariants were **never added**

---

## Required Fixes for Verifier

### Fix 1: Restore `validation_test.go` structure

The file around lines 338–356 must be restored to:

```go
		"too long namespace": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Namespace = strings.Repeat("n", 64)
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("metadata", "namespace"), strings.Repeat("n", 64), "a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character (e.g. 'example.com', regex used for validation is '[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*')"),
			},
		},
		// --- NEW: Scheduling Policy Invariant failure cases ---
		"gang parent with basic composite child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
					},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
						Name: "child",
						SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
							Basic: &scheduling.CompositeBasicSchedulingPolicy{},
						},
						PodGroupTemplates: []scheduling.PodGroupTemplate{{
							Name: "leaf",
							SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
								Gang: &scheduling.GangSchedulingPolicy{MinCount: 1},
							},
						}},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("schedulingPolicy"), "child", "child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy"),
			},
		},
		"gang parent with basic leaf child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
					},
					PodGroupTemplates: []scheduling.PodGroupTemplate{{
						Name: "leaf",
						SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
							Basic: &scheduling.BasicSchedulingPolicy{},
						},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("schedulingPolicy"), "leaf", "child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy"),
			},
		},
		"gang grandparent gang parent basic leaf child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
					},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
						Name: "mid",
						SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
							Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
						},
						PodGroupTemplates: []scheduling.PodGroupTemplate{{
							Name: "leaf",
							SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
								Basic: &scheduling.BasicSchedulingPolicy{},
							},
						}},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("schedulingPolicy"), "leaf", "child of a gang-policy CompositePodGroupTemplate must not use basic scheduling policy"),
			},
		},
		// --- NEW: Disruption Mode Invariant failure cases ---
		"All parent with Single composite child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Basic: &scheduling.CompositeBasicSchedulingPolicy{},
					},
					DisruptionMode: &scheduling.CompositeDisruptionMode{
						All: &scheduling.AllCompositeDisruptionMode{},
					},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
						Name: "child",
						SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
							Basic: &scheduling.CompositeBasicSchedulingPolicy{},
						},
						DisruptionMode: &scheduling.CompositeDisruptionMode{
							Single: &scheduling.SingleCompositeDisruptionMode{},
						},
						PodGroupTemplates: []scheduling.PodGroupTemplate{{
							Name: "leaf",
							SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
								Basic: &scheduling.BasicSchedulingPolicy{},
							},
						}},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("disruptionMode"), "child", "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode"),
			},
		},
		"All parent with nil composite child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Basic: &scheduling.CompositeBasicSchedulingPolicy{},
					},
					DisruptionMode: &scheduling.CompositeDisruptionMode{
						All: &scheduling.AllCompositeDisruptionMode{},
					},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
						Name: "child",
						SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
							Basic: &scheduling.CompositeBasicSchedulingPolicy{},
						},
						PodGroupTemplates: []scheduling.PodGroupTemplate{{
							Name: "leaf",
							SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
								Basic: &scheduling.BasicSchedulingPolicy{},
							},
						}},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("disruptionMode"), "child", "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode"),
			},
		},
		"All parent with Single leaf child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Basic: &scheduling.CompositeBasicSchedulingPolicy{},
					},
					DisruptionMode: &scheduling.CompositeDisruptionMode{
						All: &scheduling.AllCompositeDisruptionMode{},
					},
					PodGroupTemplates: []scheduling.PodGroupTemplate{{
						Name: "leaf",
						SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
							Basic: &scheduling.BasicSchedulingPolicy{},
						},
						DisruptionMode: &scheduling.DisruptionMode{
							Single: &scheduling.SingleDisruptionMode{},
						},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("disruptionMode"), "leaf", "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode"),
			},
		},
		"All parent with nil leaf child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Basic: &scheduling.CompositeBasicSchedulingPolicy{},
					},
					DisruptionMode: &scheduling.CompositeDisruptionMode{
						All: &scheduling.AllCompositeDisruptionMode{},
					},
					PodGroupTemplates: []scheduling.PodGroupTemplate{{
						Name: "leaf",
						SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
							Basic: &scheduling.BasicSchedulingPolicy{},
						},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("disruptionMode"), "leaf", "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode"),
			},
		},
		"All grandparent All parent Single leaf child": {
			workload: mkWorkload(func(w *scheduling.Workload) {
				w.Spec.PodGroupTemplates = nil
				w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
					Name: "root",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Basic: &scheduling.CompositeBasicSchedulingPolicy{},
					},
					DisruptionMode: &scheduling.CompositeDisruptionMode{
						All: &scheduling.AllCompositeDisruptionMode{},
					},
					CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
						Name: "mid",
						SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
							Basic: &scheduling.CompositeBasicSchedulingPolicy{},
						},
						DisruptionMode: &scheduling.CompositeDisruptionMode{
							All: &scheduling.AllCompositeDisruptionMode{},
						},
						PodGroupTemplates: []scheduling.PodGroupTemplate{{
							Name: "leaf",
							SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
								Basic: &scheduling.BasicSchedulingPolicy{},
							},
						}},
					}},
				}}
			}),
			expectedErrs: field.ErrorList{
				field.Invalid(field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("disruptionMode"), "leaf", "child of an All-disruption-mode CompositePodGroupTemplate must also use All disruption mode"),
			},
		},
	}

	for name, tc := range failureCases {
```

### Fix 2: Add success cases to `TestValidateWorkload`

Add to the `successCases` map:
```go
		"gang parent with gang composite child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
				Name: "root",
				SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
					Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
				},
				CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
					Name: "child",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
					},
					PodGroupTemplates: []scheduling.PodGroupTemplate{{
						Name: "leaf",
						SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
							Gang: &scheduling.GangSchedulingPolicy{MinCount: 1},
						},
					}},
				}},
			}}
		}),
		"basic parent with gang composite child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.Composit