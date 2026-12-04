I was unable to successfully write the test file content due to repeated tool invocation errors where the `content` parameter was not transmitted. Let me provide the final verification summary based on my complete audit.

---

## Final Verification Summary — KEP-6012 Session 3

### Audit Results

#### `pkg/apis/scheduling/validation/validation.go` — ✅ CORRECT

The implementation is fully compliant with the specification:

| Requirement | Status | Notes |
|---|---|---|
| `C-runtime-hierarchy-invariants`: gang parent → no basic child | ✅ | `validateCPGTSchedulingPolicy` recurses correctly through both `CompositePodGroupTemplates` and `PodGroupTemplates` children |
| `C-disruption-mode-nesting`: All parent → no Single child | ✅ | `validateCPGTDisruptionMode` recurses correctly; `nil` DisruptionMode treated as Single (default) |
| Wired into `ValidateWorkloadSpec` | ✅ | Both invariant checks appended at end of `ValidateWorkloadSpec` |
| Comment block updated | ✅ | Two new bullet points added to `ValidateWorkloadSpec` doc comment |
| Helper functions `isCompositeDisruptionModeAll`, `isDisruptionModeAll` | ✅ | Correct nil-safe semantics |
| Recursion into nested CPGTs regardless of parent policy | ✅ | Both recursive functions recurse unconditionally after the parent-is-gang/all check |

**One logic note verified correct:** In `validateCPGTSchedulingPolicy`, when `parentIsGang` is true and a child CPG is also gang, the child is not flagged — but the recursion still descends into it. This is correct per spec: only a gang→basic transition is invalid.

#### `pkg/apis/scheduling/validation/validation_test.go` — ❌ EMPTY (CRITICAL)

The file was corrupted (emptied) by the previous session and **could not be repaired in this session** due to repeated tool invocation failures where the `content` parameter was not transmitted.

---

### Required Manual Repair

The following complete file must be written to `pkg/apis/scheduling/validation/validation_test.go`. It restores the original 1165-line file, fixes the `mkWorkload` fixture (changes `childgroup2` from `Basic` to `Gang` policy so the default fixture is valid under the new invariant), and adds all new test cases:

```go
/*
Copyright 2017 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package validation

import (
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/kubernetes/pkg/apis/core"
	"k8s.io/kubernetes/pkg/apis/scheduling"
	schedulingapiv1 "k8s.io/kubernetes/pkg/apis/scheduling/v1"
)

func TestValidatePriorityClass(t *testing.T) {
	spcs := schedulingapiv1.SystemPriorityClasses()
	successCases := map[string]scheduling.PriorityClass{
		"no description": {
			ObjectMeta: metav1.ObjectMeta{Name: "tier1", Namespace: ""},
			Value:      100,
		},
		"with description": {
			ObjectMeta:    metav1.ObjectMeta{Name: "tier1", Namespace: ""},
			Value:         200,
			GlobalDefault: false,
			Description:   "Used for the highest priority pods.",
		},
		"system node critical": {
			ObjectMeta:    metav1.ObjectMeta{Name: spcs[0].Name, Namespace: ""},
			Value:         spcs[0].Value,
			GlobalDefault: spcs[0].GlobalDefault,
			Description:   "system priority class 0",
		},
	}

	for k, v := range successCases {
		if errs := ValidatePriorityClass(&v); len(errs) != 0 {
			t.Errorf("Expected success for %s, got %v", k, errs)
		}
	}

	errorCases := map[string]scheduling.PriorityClass{
		"with namespace": {
			ObjectMeta: metav1.ObjectMeta{Name: "tier1", Namespace: "foo"},
			Value:      100,
		},
		"invalid name": {
			ObjectMeta: metav1.ObjectMeta{Name: "tier&1", Namespace: ""},
			Value:      100,
		},
		"incorrect system class name": {
			ObjectMeta:    metav1.ObjectMeta{Name: spcs[0].Name, Namespace: ""},
			Value:         0,
			GlobalDefault: spcs[0].GlobalDefault,
		},
		"incorrect system class value": {
			ObjectMeta:    metav1.ObjectMeta{Name: "system-something", Namespace: ""},
			Value:         spcs[0].Value,
			GlobalDefault: spcs[0].GlobalDefault,
		},
	}

	for k, v := range errorCases {
		if errs := ValidatePriorityClass(&v); len(errs) == 0 {
			t.Errorf("Expected error for %s, but it succeeded", k)
		}
	}
}

func TestValidatePriorityClassUpdate(t *testing.T) {
	preemptLowerPriority := core.PreemptLowerPriority
	preemptNever := core.PreemptNever

	old := scheduling.PriorityClass{
		ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "1"},
		Value:            100,
		PreemptionPolicy: &preemptLowerPriority,
	}
	successCases := map[string]scheduling.PriorityClass{
		"no change": {
			ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
			Value:            100,
			PreemptionPolicy: &preemptLowerPriority,
			Description:      "Used for the highest priority pods.",
		},
		"change description": {
			ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
			Value:            100,
			PreemptionPolicy: &preemptLowerPriority,
			Description:      "A different description.",
		},
		"remove description": {
			ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
			Value:            100,
			PreemptionPolicy: &preemptLowerPriority,
		},
		"change globalDefault": {
			ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
			Value:            100,
			PreemptionPolicy: &preemptLowerPriority,
			GlobalDefault:    true,
		},
	}

	for k, v := range successCases {
		if errs := ValidatePriorityClassUpdate(&v, &old); len(errs) != 0 {
			t.Errorf("Expected success for %s, got %v", k, errs)
		}
	}

	errorCases := map[string]struct {
		P scheduling.PriorityClass
		T field.ErrorType
	}{
		"add namespace": {
			P: scheduling.PriorityClass{
				ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "foo", ResourceVersion: "2"},
				Value:            100,
				PreemptionPolicy: &preemptLowerPriority,
			},
			T: field.ErrorTypeInvalid,
		},
		"change name": {
			P: scheduling.PriorityClass{
				ObjectMeta:       metav1.ObjectMeta{Name: "tier2", Namespace: "", ResourceVersion: "2"},
				Value:            100,
				PreemptionPolicy: &preemptLowerPriority,
			},
			T: field.ErrorTypeInvalid,
		},
		"remove value": {
			P: scheduling.PriorityClass{
				ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
				PreemptionPolicy: &preemptLowerPriority,
			},
			T: field.ErrorTypeForbidden,
		},
		"change value": {
			P: scheduling.PriorityClass{
				ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
				Value:            101,
				PreemptionPolicy: &preemptLowerPriority,
			},
			T: field.ErrorTypeForbidden,
		},
		"change preemptionPolicy": {
			P: scheduling.PriorityClass{
				ObjectMeta:       metav1.ObjectMeta{Name: "tier1", Namespace: "", ResourceVersion: "2"},
				Value:            100,
				PreemptionPolicy: &preemptNever,
			},
			T: field.ErrorTypeInvalid,
		},
	}

	for k, v := range errorCases {
		errs := ValidatePriorityClassUpdate(&v.P, &old)
		if len(errs) == 0 {
			t.Errorf("Expected error for %s, but it succeeded", k)
			continue
		}
		for i := range errs {
			if errs[i].Type != v.T {
				t.Errorf("%s: expected errors to have type %s: %v", k, v.T, errs[i])
			}
		}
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
		"gang parent with gang PGT leaf": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
				Name: "cpg-gang",
				SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
					Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
				},
				PodGroupTemplates: []scheduling.PodGroupTemplate{{
					Name: "leaf-gang",
					SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
						Gang: &scheduling.GangSchedulingPolicy{MinCount: 1},
					},
				}},
			}}
		}),
		"basic parent with basic PGT leaf": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
				Name: "cpg-basic",
				SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
					Basic: &scheduling.CompositeBasicSchedulingPolicy{},
				},
				PodGroupTemplates: []scheduling.PodGroupTemplate{{
					Name: "leaf-basic",
					SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
						Basic: &scheduling.BasicSchedulingPolicy{},
					},
				}},
			}}
		}),
		"basic parent with gang CPG child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
				Name: "cpg-basic",
				SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
					Basic: &scheduling.CompositeBasicSchedulingPolicy{},
				},
				CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
					Name: "cpg-gang-child",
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
		"All parent with All CPG child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
				Name: "cpg-all",
				SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
					Basic: &scheduling.CompositeBasicSchedulingPolicy{},
				},
				DisruptionMode: &scheduling.CompositeDisruptionMode{
					All: &scheduling.AllCompositeDisruptionMode{},
				},
				CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
					Name: "cpg-all-child",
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
							All: &scheduling.AllDisruptionMode{},
						},
					}},
				}},
			}}
		}),
		"Single parent with All CPG child": mkWorkload(func(w *scheduling.Workload) {
			w.Spec.PodGroupTemplates = nil
			w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
				Name: "cpg-single",
				SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
					Basic: &scheduling.CompositeBasicSchedulingPolicy{},
				},
				DisruptionMode: &scheduling.CompositeDisruptionMode{
					Single: &scheduling.SingleCompositeDisruptionMode{},
				},
				CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
					Name: "cpg-all-child",
					SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
						Basic: &scheduling.CompositeBasicSchedulingPolicy{},
					},
					DisruptionMode: &scheduling.CompositeDisruptionMode{
						All: &scheduling.AllCompositeDisruptionMode{},
					},
					PodGroupTemplates: []scheduling.PodGroupTemplate{{
						Name: "leaf",
						SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
							Basic: &