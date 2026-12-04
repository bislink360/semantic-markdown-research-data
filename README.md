# Replication package: causal attribution of specification violations by coding agents

This repository holds the data, harness code and raw run logs for the paper:

> Why Coding Agents Violate Software Specifications Across Multi-Session Maintenance: Causal Attribution of Omission, Exposure-Use Gaps, and Handoff Erosion. Submitted to the *Journal of Systems and Software*.

Everything the paper reports can be recomputed from the files here without calling a model.

## Check the reported numbers

You need Node.js 20 or later. No packages have to be installed and no API key is used.

```bash
node --test experiment/tests/spec-violation-causal/self-test.mjs
node experiment/tests/spec-violation-causal/analyze-episodes.mjs \
  --runs experiment/runs/spec-violation-causal/confirmatory-4arm \
  --out verify-analysis --seed 20261129
```

The first command runs the harness's offline test suite (8 tests). The second recomputes the pass rates, mechanism counts, paired contrasts, bootstrap intervals and the LaTeX tables from the 56 confirmatory episodes. Its `results-summary.json` should match `experiment/runs/spec-violation-causal/confirmatory-4arm-analysis/results-summary.json` apart from the `generatedAt` timestamp.

## What is here

| Path | Contents |
| --- | --- |
| `experiment/tests/spec-violation-causal/` | The three-session evaluation harness, the document readers for each arm with provenance logging, the M1–M4 classifier, the statistical analysis, the Docker replay gate and the offline test suite |
| `experiment/runs/spec-violation-causal/confirmatory-4arm/` | The 56 confirmatory episodes: 7 families × 4 reading policies × 2 repeats on `claude-sonnet-4-6` |
| `experiment/runs/spec-violation-causal/confirmatory-4arm-analysis/` | Analysis output (`results-summary.json`, `tables.tex`) and the Gate D audit: the 11 blinded review packets, the blinded audit sheet, the unblinded report and the key that maps each packet to its episode (`gate-d-key-PRIVATE.json`, kept private until the audit was finished) |
| `experiment/runs/spec-violation-causal/pilot-nodoc/`, `pilot-nodoc-batch2/` | The `NO-DOC` contamination screen: 20 completed episodes over 10 families |
| `data/spec-violation-corpus/cases/` | One folder per candidate case (100 cases) |
| `data/spec-violation-corpus/mine/`, `schema/` | The mining and screening scripts and the case manifest schema |
| `handoffs/mapper2-k8s-18/` | The 18-case packet prepared for a second, independent obligation mapper, with the first mapper's decisions removed |
| `docs/studies/spec-violation-causal-study.smd` | The study protocol |
| `figures/` | PGFPlots sources of the paper's four figures. The plotted values are entered in these files and match `results-summary.json` and the tables in the paper |

Each episode folder holds `episode-result.json` (token usage and test outcomes), `provenance.jsonl` (every document read, with the source line spans returned), the three session transcripts, the two handoffs, the patches after Session 2 and Session 3, and the Session 3 final report.

## Cases

Ten cases are complete. They carry the pinned specification (`public/spec.md`), its Semantic Markdown conversion (`public/spec.smd`), the derived rules and span files, the obligation mapping and the replay record:

`k8s-105908`, `k8s-108400`, `k8s-132339`, `k8s-132927`, `k8s-133276`, `k8s-142789`, `k8s-142830`, `k8s-142837`, `k8s-143537`, `k8s-143882`

Nine of these passed the `NO-DOC` screen. `k8s-132927` was solvable without the specification and was excluded from scoring; it is kept so that the screen can be checked.

The other 90 cases are candidates that were excluded or never mapped. For these only `case.json` and the first mapper's record are included. `case.json` gives the repository, the pull request, the pinned commit SHAs and the path of the specification, which is enough to rebuild the case from the public upstream repositories. The upstream text itself is not redistributed for these cases.

## Notes on the run folders

- `pilot-nodoc/` contains two folders for `k8s-108400` that hold only a `provenance.jsonl`. Those two runs stopped on a local infrastructure error (`spawnSync git ENOBUFS`) before any model call. The case was rerun in `pilot-nodoc-batch2/`, and those two reruns are the ones counted. That gives 14 completed episodes in the first batch and 6 in the second.
- The hidden tests are the upstream unit test files named in each case's `evaluator/pr-files.json` and `evaluator/stage2-replay.json`. The harness takes them from a checkout of `kubernetes/kubernetes` at the pinned merged commit.
- Running new episodes needs Docker, a checkout of `kubernetes/kubernetes`, the Semantic Markdown CLI at v6.0.0 (<https://github.com/bislink360/semantic-markdown>) and a model API key. `experiment/tests/spec-violation-causal/README.md` describes the setup. Some paths in that file and in `data/spec-violation-corpus/README.md` refer to files of the private working repository that are not part of this package (for example the raw screening output under `screen/`).
- `data/spec-violation-corpus/README.md` describes the corpus as it stood after automated screening on 2026-11-29. The final state is the one described in this file and in the paper.
- The second mapper's results were not available when the paper was submitted. `handoffs/mapper2-k8s-18/` is the packet as exported; the `mapping-mapper2.json` files in it are blank forms.

## Licenses

The harness code, scripts, case manifests, mappings and run logs are released under the Apache License 2.0 (see `LICENSE`).

The specification files under `data/spec-violation-corpus/cases/*/public/` and `handoffs/mapper2-k8s-18/*/public/`, and the Kubernetes source and test excerpts that appear in the case files, transcripts and patches, come from `kubernetes/enhancements` and `kubernetes/kubernetes`. They are copyright The Kubernetes Authors and are licensed under the Apache License 2.0. See `THIRD-PARTY-NOTICES.txt`.

## Citing

Each release is archived on Zenodo. Cite the version you used:

- Version 1.0.1: <https://doi.org/10.5281/zenodo.24818476>
- All versions (always resolves to the latest): <https://doi.org/10.5281/zenodo.24818475>

`CITATION.cff` has the same details in machine-readable form.
