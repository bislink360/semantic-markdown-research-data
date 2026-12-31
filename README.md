# Semantic Markdown Research Replication Package

This repository holds the public, self-contained replication harnesses, pinned open-source artifacts, and immutable run logs for two Semantic Markdown (`.smd`) studies:

1. **Semantic Markdown Graph Layer (`v9.0.0`, commit `58301864`) — Property, Trade-Off, Robustness & Real-Corpus Evaluation (`P1`–`P6`):** Offline evaluation of pre-index audience non-interference, cross-file `APPLIES_TO` rule carry, two-pass rule-first token budgeting, incremental-versus-clean Top-$M$ parity, edit-aware cosine weight shrinkage, best-first SQLite WAL traversal scaling (`100` to `10,000` sections and `97` Kubernetes Enhancement Proposals, including a same-version `M = 24` versus `no cap` comparison), feedback noise degradation (`0%`–`40%` flipped signals), `cap-at-base` agent-signal gating and session `revert`, 180-day exposure versus wall-clock decay, fair pre-blanked + preamble-prepended `SQLite FTS5 BM25` comparison on real authored documentation links, and raw Markdown file-reading policies (`ownFile`, `followLinks`, `wholeTree`) versus `smd graph query --context` (`P6`).
2. **Multi-Session Specification-Violation Causal Benchmark (`v6.0.0`, Kubernetes KEPs):** Three-session provenance harness, `M1`–`M4` causal failure attribution classifier, screened Kubernetes Enhancement Proposal (KEP) cases, and raw confirmatory episode logs (preserved from release `v1.0.1`).

Everything reported across both studies can be verified offline without external npm packages, background database servers, or model API keys.

---

## 1. Quick Offline Verification: Semantic Markdown Graph (`v9.0.0`, Suites `P1`–`P6`)

Requires **Node.js 22.5 or later** (uses built-in `node:sqlite` and `node:test`; zero `npm install` steps).

```bash
node --test experiment/tests/adaptive-semantic-graph/self-test.mjs
```

This runs all 6 offline verification tests (`P1`–`P6`) against the bundled `v9.0.0` (`58301864`) single-file CLI/MCP artifact (`experiment/tests/adaptive-semantic-graph/vendor/v9.0.0/smd.cjs`, SHA-256 `7545f8d957c50b06dca0410b933de88b2d9381c959b435dec348ad707fc86e80`):

- **Suite `P1` (`runSuiteP1NonInterferenceAndRuleCarry`):** Verifies `0/5` files re-indexed and byte-identical SQLite/CLI/MCP digests on same-line `:::human` and `{agent=skip}` mutations (`+3` line-span shift only with identical node hashes and edges on multi-line human edits), decay-immune cross-file `APPLIES_TO` rule carry at `topK = 1`, and two-pass rule-first cross-file budgeting at `200` tokens.
- **Suite `P2` (`runSuiteP2ParityAndHubTradeoff` & `runCapAblationOnKeps`):** Verifies `100%` node, bounded Top-$M$ edge, and incremental-versus-`--force` learned-column parity with edit-aware cosine weight shrinkage, best-first 2-hop traversal latency scaling (`13.63 ms` 2-hop `p95` at `10,000` sections; `15.87 ms` vs. `94.20 ms` 2-hop `p95` and `100.6 MB` vs. `752.8 MB` DB with `M = 24` vs. `no cap` on `97` Kubernetes KEPs), and Top-$M$ (`M` in `{8, 24, 64, 10000}`) hub-density trade-offs.
- **Suite `P3` (`runSuiteP3FeedbackRobustnessAndProvenance`):** Evaluates 12-cluster × 5-seed SQLite feedback noise degradation (`0%`–`40%` flipped signals), true implicit-only `ignore_streak` decay, default `cap-at-base` protection against unverified `--source agent` inflation, and deterministic `smd graph replay` and `smd graph revert`.
- **Suite `P4` (`runSuiteP4ExposureVsTimeDecayAndSensitivity`):** Compares 60-session (`180`-day) SQLite exposure-driven decay against exponential wall-clock decay ($t_{1/2} \in \{14, 30, 60\}$ days) and checks `smd.config.json` `graph_meta` sensitivity and mismatch guards.
- **Suite `P5` (`runSuiteP5FairBm25RealRetrieval`):** Compares `smd graph` (`v9.0.0`) against a fair pre-blanked + preamble-prepended `SQLite FTS5 BM25` baseline across `76` held-out real cross-file link queries and `24` transitive 2-hop chains in the 34-file `v9.0.0` documentation corpus.
- **Suite `P6` (`runSuiteP6ReadingPolicies` & `runReverseRuleIllustration`):** Compares raw Markdown reading policies (`ownFile`, `followLinks`, `wholeTree`) against `smd graph query --context` (MCP default, CLI default, and `8k`/`32k`/`128k` token budgets) across all `76` cross-file link queries on the `v9.0.0` documentation corpus, plus the four-file `example/` reverse-rule workspace behind Listing 1.

Recorded full-scale benchmark outputs:
- `experiment/runs/adaptive-semantic-graph/scp-osp-v9.0.0-5830186-r2/results-summary.json` (`P1`–`P5`)
- `experiment/runs/adaptive-semantic-graph/scp-osp-v9.0.0-5830186-p6-reading-policies/results-summary.json` (same-version `M = 24` vs. `no cap` comparison on 97 KEPs)
- `experiment/runs/adaptive-semantic-graph/scp-osp-v9.0.0-5830186-p6-reading-policies-r2/results-summary.json` (`P6` raw-reading vs. MCP/CLI graph defaults and token budgets, plus `example/` illustration)

---

## 2. Quick Offline Verification: Multi-Session Causal Attribution (`v6.0.0`)

```bash
node --test experiment/tests/spec-violation-causal/self-test.mjs
node experiment/tests/spec-violation-causal/analyze-episodes.mjs \
  --runs experiment/runs/spec-violation-causal/confirmatory-4arm \
  --out verify-analysis --seed 20261129
```

---

## Repository Layout

| Path | Contents |
| --- | --- |
| `experiment/tests/adaptive-semantic-graph/` | `v9.0.0` graph evaluation harness (`P1`–`P6`), `example/` workspace for Listing 1, offline `self-test.mjs`, and pinned `vendor/v9.0.0/` snapshot |
| `experiment/runs/adaptive-semantic-graph/` | Immutable `manifest.json` and `results-summary.json` outputs for `v9.0.0` (`scp-osp-v9.0.0-5830186-r2`, `scp-osp-v9.0.0-5830186-p6-reading-policies`, `scp-osp-v9.0.0-5830186-p6-reading-policies-r2`) and historical `v8.0.0` baselines |
| `docs/studies/adaptive-semantic-graph-software-study.smd` | Protocol for the `v9.0.0` software property and scaling study |
| `figures/scp-osp/` | Standalone TikZ and PGFPlots LaTeX sources (`Figure_1.tex`, `Figure_2.tex`) for the `v9.0.0` software paper |
| `experiment/tests/spec-violation-causal/` | Three-session provenance harness, `M1`–`M4` violation classifier, and statistical analyzer |
| `experiment/runs/spec-violation-causal/` | Recorded `NO-DOC` screen (20 episodes), 4-arm runs (56 episodes), and blinded Gate D audit records |
| `data/spec-violation-corpus/` | 10 rights-cleared Kubernetes KEP cases in full (`public/spec.md`, `public/spec.smd`) plus `case.json` reconstruction manifests for 90 additional candidates |
| `handoffs/mapper2-k8s-18/` | Blinded 18-case packet prepared for independent obligation mapping |
| `docs/studies/spec-violation-causal-study.smd` | Protocol for the `M1`–`M4` causal attribution study |
| `figures/` | PGFPlots sources for the causal study figures |

*(Note on full 97-KEP reconstruction for `P2`: per Apache-2.0 redistribution rules in `THIRD-PARTY-NOTICES.txt`, 10 Gate-B cleared KEP specifications include full `public/spec.md` text directly in this archive, which `self-test.mjs` indexes automatically offline; the remaining candidate manifests in `data/spec-violation-corpus/cases/*/case.json` record exact upstream `kubernetes/enhancements` commit SHAs and paths to materialize all 97 KEPs.)*

---

## Licenses

All harness code, protocols, scripts, manifests, and run logs are released under the **Apache License 2.0** (`LICENSE`). Upstream Kubernetes Enhancement Proposal specifications under `data/spec-violation-corpus/` are copyright The Kubernetes Authors under the Apache License 2.0 (`THIRD-PARTY-NOTICES.txt`).

## Citing

Each release is archived on Zenodo:

- Concept DOI (always resolves to the latest release): <https://doi.org/10.5281/zenodo.24818475>
- Version 1.3.0 (2026-12-31): archived under concept DOI <https://doi.org/10.5281/zenodo.24818475>
- Version 1.2.0 (2026-12-22): <https://doi.org/10.5281/zenodo.25553957>
- Version 1.1.0 (2026-12-20): <https://doi.org/10.5281/zenodo.25438176>
- Version 1.0.1 (2026-12-04): <https://doi.org/10.5281/zenodo.24818476>

Machine-readable citation metadata is provided in `CITATION.cff`.
