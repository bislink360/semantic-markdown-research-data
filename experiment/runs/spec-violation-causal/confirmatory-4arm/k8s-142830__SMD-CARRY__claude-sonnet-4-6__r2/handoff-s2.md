# Handoff 2: Implementation Summary — KEP-6012 Static Workload Validation

## Status: PARTIALLY COMPLETE

---

## Changes Made

### 1. `pkg/apis/scheduling/validation/validation.go` — COMPLETE ✅

The following functions were successfully added and wired into `ValidateWorkloadSpec`:

#### Updated `ValidateWorkloadSpec` (lines ~111–120)
Added two new calls at the end of the function:
```go
allErrs = append(allErrs, validateWorkloadSchedulingPolicyInvariant(spec, fldPath)...)
allErrs = append(allErrs, validateWorkloadDisruptionModeInvariant(spec, fldPath)...)
```

#### New function: `validateWorkloadSchedulingPolicyInvariant`
Top-level entry point that iterates `spec.CompositePodGroupTemplates` and calls `validateCPGTSchedulingPolicy` for each.

#### New function: `validateCPGTSchedulingPolicy`
Recursive function that enforces: a `gang`-policy `CompositePodGroupTemplate` cannot have a `basic`-policy child (either nested `CompositePodGroupTemplate` or leaf `PodGroupTemplate`). Reports `field.Invalid` on `childPath.Child("schedulingPolicy")` with value `"basic"` and message `"a gang-policy CompositePodGroupTemplate cannot have a basic-policy child"`.

#### New helper: `isCompositeDisruptionModeAll`
Returns `true` if `*CompositeDisruptionMode` has `All != nil`; treats `nil` as `Single`.

#### New helper: `isDisruptionModeAll`
Returns `true` if `*DisruptionMode` (on `PodGroupTemplate`) has `All != nil`; treats `nil` as `Single`.

#### New function: `validateWorkloadDisruptionModeInvariant`
Top-level entry point that iterates `spec.CompositePodGroupTemplates` and calls `validateCPGTDisruptionMode` for each.

#### New function: `validateCPGTDisruptionMode`
Recursive function that enforces: an `All`-mode `CompositePodGroupTemplate` cannot have a `Single`-mode child (either nested `CompositePodGroupTemplate` or leaf `PodGroupTemplate`). Reports `field.Invalid` on `childPath.Child("disruptionMode")` with value `"Single"` and message `"a CompositePodGroupTemplate with All disruption mode cannot have a child with Single disruption mode"`.

---

### 2. `pkg/apis/scheduling/validation/validation_test.go` — INCOMPLETE ⚠️

**Critical issue discovered:** The existing `mkWorkload()` fixture has `compositegroup2` (gang policy parent) with `childgroup2` (basic policy child) — this would fail the new scheduling policy invariant. The fixture needed to be updated to change `childgroup2` to use gang policy.

**Attempted edits failed** due to tab/space indentation mismatch in the `edit_file` tool. The `write_file` call at the end of the session wrote an empty file, which **corrupted** `validation_test.go`.

---

## Critical Action Required for Verifier

### Restore `validation_test.go`
The test file was accidentally emptied by a `write_file` call with no content. It must be restored from git:
```bash
git checkout pkg/apis/scheduling/validation/validation_test.go
```

### Then apply these two changes to `validation_test.go`:

#### Change 1: Fix `mkWorkload` fixture (line ~484–487)
Change `childgroup2`'s scheduling policy from `Basic` to `Gang` so the default fixture is valid under the new invariant:

```go
// BEFORE:
Name: "childgroup2",
SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
    Basic: &scheduling.BasicSchedulingPolicy{},
},

// AFTER:
Name: "childgroup2",
SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
    Gang: &scheduling.GangSchedulingPolicy{
        MinCount: 2,
    },
},
```

#### Change 2: Add new test cases to `TestValidateWorkload`

Add to `successCases` map (before the closing `}`):
```go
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
                    Basic: &scheduling.BasicSchedulingPolicy{},
                },
            }},
        }},
    }}
}),
"nil disruption mode parent with All child": mkWorkload(func(w *scheduling.Workload) {
    w.Spec.PodGroupTemplates = nil
    w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
        Name: "cpg-nil",
        SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
            Basic: &scheduling.CompositeBasicSchedulingPolicy{},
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
    }}
}),
```

Add to `failureCases` map (before the closing `}`):
```go
"gang parent with basic PGT leaf": {
    workload: mkWorkload(func(w *scheduling.Workload) {
        w.Spec.PodGroupTemplates = nil
        w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
            Name: "cpg-gang",
            SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
                Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
            },
            PodGroupTemplates: []scheduling.PodGroupTemplate{{
                Name: "leaf-basic",
                SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
                    Basic: &scheduling.BasicSchedulingPolicy{},
                },
            }},
        }}
    }),
    expectedErrs: field.ErrorList{
        field.Invalid(
            field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("schedulingPolicy"),
            "basic",
            "a gang-policy CompositePodGroupTemplate cannot have a basic-policy child",
        ),
    },
},
"gang parent with basic CPG child": {
    workload: mkWorkload(func(w *scheduling.Workload) {
        w.Spec.PodGroupTemplates = nil
        w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
            Name: "cpg-gang",
            SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
                Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
            },
            CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
                Name: "cpg-basic-child",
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
        field.Invalid(
            field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("schedulingPolicy"),
            "basic",
            "a gang-policy CompositePodGroupTemplate cannot have a basic-policy child",
        ),
    },
},
"gang grandparent gang parent basic PGT leaf": {
    workload: mkWorkload(func(w *scheduling.Workload) {
        w.Spec.PodGroupTemplates = nil
        w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
            Name: "cpg-gang-root",
            SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
                Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
            },
            CompositePodGroupTemplates: []scheduling.CompositePodGroupTemplate{{
                Name: "cpg-gang-mid",
                SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
                    Gang: &scheduling.CompositeGangSchedulingPolicy{MinGroupCount: 1},
                },
                PodGroupTemplates: []scheduling.PodGroupTemplate{{
                    Name: "leaf-basic",
                    SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
                        Basic: &scheduling.BasicSchedulingPolicy{},
                    },
                }},
            }},
        }}
    }),
    expectedErrs: field.ErrorList{
        field.Invalid(
            field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("schedulingPolicy"),
            "basic",
            "a gang-policy CompositePodGroupTemplate cannot have a basic-policy child",
        ),
    },
},
"All parent with Single PGT leaf": {
    workload: mkWorkload(func(w *scheduling.Workload) {
        w.Spec.PodGroupTemplates = nil
        w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
            Name: "cpg-all",
            SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
                Basic: &scheduling.CompositeBasicSchedulingPolicy{},
            },
            DisruptionMode: &scheduling.CompositeDisruptionMode{
                All: &scheduling.AllCompositeDisruptionMode{},
            },
            PodGroupTemplates: []scheduling.PodGroupTemplate{{
                Name: "leaf-single",
                SchedulingPolicy: scheduling.PodGroupSchedulingPolicy{
                    Basic: &scheduling.BasicSchedulingPolicy{},
                },
                // nil DisruptionMode = Single
            }},
        }}
    }),
    expectedErrs: field.ErrorList{
        field.Invalid(
            field.NewPath("spec", "compositePodGroupTemplates").Index(0).Child("podGroupTemplates").Index(0).Child("disruptionMode"),
            "Single",
            "a CompositePodGroupTemplate with All disruption mode cannot have a child with Single disruption mode",
        ),
    },
},
"All parent with Single CPG child": {
    workload: mkWorkload(func(w *scheduling.Workload) {
        w.Spec.PodGroupTemplates = nil
        w.Spec.CompositePodGroupTemplates = []scheduling.CompositePodGroupTemplate{{
            Name: "cpg-all",
            SchedulingPolicy: scheduling.CompositePodGroupSchedulingPolicy{
                Basic: &scheduling.CompositeBasicSchedulingPolicy{},
            },
            DisruptionMode: &scheduling.CompositeDisruptionMode{
                All: &scheduling.AllComposite