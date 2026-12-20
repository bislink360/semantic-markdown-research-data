# Semantic Markdown Research Replication Package

This repository holds the public, self-contained replication harnesses, pinned open-source artifacts, and immutable run logs for two Semantic Markdown (`.smd`) studies:

1. **Adaptive Semantic Markdown Graph Layer (`v8.0.0`, commit `cecb01f`) — Software Verification & Scaling Benchmarks (`B1`–`B5`):** Deterministic offline verification of pre-index audience blanking, cross-file contract projection, incremental `WriteCoordinator` topology parity, bounded session outcome feedback, SQLite WAL recursive CTE scaling (`100` to `10,000` sections / `741,610` edges), real open-source documentation indexing, and head-to-head comparison against section-chunked `SQLite FTS5 BM25`.
2. **Multi-Session Specification-Violation Causal Benchmark (`v6.0.0`, Kubernetes KEPs):** Three-session provenance harness, `M1`–`M4` causal failure attribution classifier, screened Kubernetes Enhancement Proposal (KEP) cases, and raw confirmatory episode logs (preserved from release `v1.0.1`).

Everything reported across both studies can be verified offline without external packages, background database servers, or model API keys.

---

## 1. Quick Offline Verification: Adaptive Semantic Markdown Graph (`v8.0.0`, Suites `B1`–`B5`)

Requires **Node.js 22.5 or later** (uses built-in `node:sqlite` and `node:test`; zero `npm install` steps).

```bash
node --test experiment/tests/adaptive-semantic-graph/self-test.mjs
```

This runs all 6 offline verification tests against the bundled `v8.0.0` (`cecb01f`) single-file CLI/MCP artifact (`experiment/tests/adaptive-semantic-graph/vendor/v8.0.0/smd.cjs`, SHA-256 `c4cdcaaeb128cd0cec601626c4a6563f10f32d91b645c36577cd53c844365104`):

- **Suite `B1` (`runSuiteB1AudienceContract`):** Verifies `0/12` (`0.0%`) restricted human-only canary leaks across 7 SQLite, CLI, and MCP interfaces, blocks outbound links inside human-only blocks, and verifies `8/8` (`100.0%`) cross-file document-scoped safeguard retention under `--context` (plus budget-omission receipts).
- **Suite `B2` (`runSuiteB2IncrementalParity`):** Verifies parent `H2` hash isolation under nested `H3` edits, `100.0%` node (`15/15`) and edge (`33/33`) parity against a clean full crawl, and `100.0%` (`4/4`) learned-weight migration across anchor renames and atomic `--force` shadow-table swaps.
- **Suite `B3` (`runSuiteB3StigmergicConvergence`):** Verifies multi-session `Recall@2` and `NDCG@4` convergence (`0.00 -> 1.00` by session 4 under validation-gated feedback; `0.5109` under implicit 3-session `ignore_streak` decay alone) with `0.0000` weight drift on an unqueried evergreen control cluster.
- **Suite `B4` (`runSuiteB4CteScaling`):** Measures SQLite WAL bootstrap, single-file incremental sync (`25.9x` speedup at `10,000` sections), and 1-hop/2-hop cycle-safe recursive CTE latency (`100` to `10,000` sections, `741,610` edges).
- **Suite `B5` (`runSuiteB5RealCorporaAndBm25Baseline`):** Evaluates real open-source repositories (`32`-file Semantic Markdown `v8.0.0` documentation tree and upstream Apache-2.0 Kubernetes KEPs) and compares `smd graph query --context` directly against section-chunked `SQLite FTS5 BM25` (`0.0%` vs. `58.3%` canary leaks; `100.0%` vs. `0.0%` cross-file safeguard carry; 2-hop disjoint-vocabulary dependency discovery).

Recorded full-scale benchmark outputs:
- `experiment/runs/adaptive-semantic-graph/scp-osp-v8.0.0-cecb01f/results-summary.json` (`B1`–`B4`, up to `10,000` sections)
- `experiment/runs/adaptive-semantic-graph/scp-osp-b5-real-bm25-v2-v8.0.0-cecb01f/results-summary.json` (`B5`, real corpora & `SQLite FTS5 BM25` baseline; full 97-KEP reconstruction pointers are in `data/spec-violation-corpus/cases/*/case.json`)

---

## 2. Quick Offline Verification: Multi-Session Causal Attribution (`v6.0.0`)

```bash
node --test experiment/tests/spec-violation-causal/self-test.mjs
node experiment/tests/spec-violation-causal/analyze-episodes.mjs \
  --runs experiment/runs/spec-violation-causal/confirmatory-4arm \
  --out verify-analysis --seed 20261129
```

The first command runs the causal harness's offline test suite (8 tests). The second recomputes pass rates, `M1`–`M4` mechanism counts, paired contrasts, bootstrap intervals, and LaTeX tables from the 56 recorded episodes (`results-summary.json` matches `experiment/runs/spec-violation-causal/confirmatory-4arm-analysis/results-summary.json` apart from `generatedAt`).

---

## Repository Layout

| Path | Contents |
| --- | --- |
| `experiment/tests/adaptive-semantic-graph/` | `v8.0.0` graph verification & scaling harness (`B1`–`B5`), `SQLite FTS5 BM25` baseline, offline `self-test.mjs`, and pinned `vendor/v8.0.0/` snapshot |
| `experiment/runs/adaptive-semantic-graph/` | Immutable JSON manifests and `results-summary.json` outputs for `B1`–`B5` |
| `docs/studies/adaptive-semantic-graph-software-study.smd` | Protocol for the `v8.0.0` software verification and scaling study |
| `figures/scp-osp/` | Standalone TikZ and PGFPlots LaTeX sources (`Figure_1.tex`, `Figure_2.tex`) for the `v8.0.0` software paper |
| `experiment/tests/spec-violation-causal/` | Three-session provenance harness, `M1`–`M4` violation classifier, and statistical analyzer |
| `experiment/runs/spec-violation-causal/` | Recorded `NO-DOC` screen (20 episodes), 4-arm runs (56 episodes), and blinded Gate D audit records |
| `data/spec-violation-corpus/` | 10 rights-cleared Kubernetes KEP cases in full (`public/spec.md`, `public/spec.smd`) plus `case.json` reconstruction manifests for 90 additional candidates |
| `handoffs/mapper2-k8s-18/` | Blinded 18-case packet prepared for independent obligation mapping |
| `docs/studies/spec-violation-causal-study.smd` | Protocol for the `M1`–`M4` causal attribution study |
| `figures/` | PGFPlots sources for the causal study figures |

*(Note on full 97-KEP reconstruction for `B5`: per Apache-2.0 redistribution rules in `THIRD-PARTY-NOTICES.txt`, 10 Gate-B cleared KEP specifications include full `public/spec.md` text directly in this archive, which `self-test.mjs` indexes automatically offline; the remaining candidate manifests in `data/spec-violation-corpus/cases/*/case.json` record exact upstream `kubernetes/enhancements` commit SHAs and paths to materialize all 97 KEPs.)*

---

## Licenses

All harness code, protocols, scripts, manifests, and run logs are released under the **Apache License 2.0** (`LICENSE`). Upstream Kubernetes Enhancement Proposal specifications under `data/spec-violation-corpus/` are copyright The Kubernetes Authors under the Apache License 2.0 (`THIRD-PARTY-NOTICES.txt`).

## Citing

Each release is archived on Zenodo:

- Concept DOI (always resolves to the latest release): <https://doi.org/10.5281/zenodo.24818475>
- Version 1.1.0 (2026-12-20): <https://doi.org/10.5281/zenodo.25438176>
- Version 1.0.1 (2026-12-04): <https://doi.org/10.5281/zenodo.24818476>

Machine-readable citation metadata is provided in `CITATION.cff`.
