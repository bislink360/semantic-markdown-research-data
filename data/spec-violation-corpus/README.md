# Specification Violation Causal Corpus (`spec-violation-corpus`)

Dataset and anti-leakage extraction pipeline for the JSS causal study protocol ([`docs/studies/spec-violation-causal-study.smd`](../../docs/studies/spec-violation-causal-study.smd)).

**Status:** Stage 1 automated anti-leakage screening complete (**167 independent families** in [`screen/family-frame.json`](screen/family-frame.json), seed `20261129`); Stage 2 Docker-isolated offline `fail-before / pass-after` replay verified on initial pilot batch (**13 of 15 passed, 86.7% yield**, `--network=none`, 2 clean repeats, recorded in [`screen/stage2-pilot-replay.json`](screen/stage2-pilot-replay.json)); **0 admitted** (awaiting Stage 3–6 human mapping, rights sign-off, blind R0 `.smd` conversion, and `NO-DOC` gate). No paid model calls have been made.

## Stage 1 & Stage 2 screening counts (2026-11-29)

| Metric | Kubernetes (`2022-01..2026-11`) | Keycloak (`2022-01..2026-11`, Routes A+B+C) | Total |
| --- | ---: | ---: | ---: |
| Raw PRs / issues scanned | 3,645 PRs | 636 prefiltered commits + 338 bug issues | — |
| Screened anti-leakage leads (pure unit tests) | 421 | 58 *(6 Arquillian-only excluded)* | 479 |
| **Independent document families (`family-frame.json`)** | **152** | **15** | **167** |
| Fresh `2025–2026` families | 95 | 15 | 110 |
| Zero post-`createdAt` KEP drift families | 135 | — | 135 |
| **Stage 2 pilot offline replay (`--network=none`, 2 repeats)** | **10 / 12 passed** *(1 failed, 1 flaky)* | **3 / 3 passed** | **13 / 15 passed (86.7%)** |
| **Stage 3–4 materialized pilot packets (`cases/pilot-index.json`)** | **10** | **3** | **13 (13/13 integrity passed)** |
| Stage 4–6 human-mapped / rights-cleared / admitted | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |

## Sources and license

| Repository | Specification source | License | Time window |
| --- | --- | --- | --- |
| `kubernetes/kubernetes` | `kubernetes/enhancements` KEP `README.md`, pinned strictly before `pr.createdAt` | Apache-2.0 | `2022-01` to `2026-11` (stratified `<=2024` vs. `2025–2026`) |
| `keycloak/keycloak` | In-tree AsciiDoc server guides and admin-guide chapters (with `include::` resolved) at squash parent | Apache-2.0 | `2022-01` to `2026-11` (Routes A, B, C) |

Only public metadata, immutable commit SHAs, rights ledgers, and verification scripts are committed until per-file Apache-2.0 / SPDX clearance is completed for each admitted case.

## Inverted admission funnel

Every candidate passes six ordered gates — automated replay runs *before* human mapping so no human time is wasted on unbuildable or flaky PRs:

1. **Frame & Anti-Leakage Screen (`mine/`):**
   - Specification pinned strictly **before `pr.createdAt`** (eliminating post-creation KEP edits made during review).
   - **Independent human approval on the final commit SHA** (resolving human `/lgtm` and `/approve` comment timestamps in Kubernetes Prow rather than trusting static labels).
   - **Selective-reading suitability:** `>= 1,500` words and `>= 6` substantive sections (with AsciiDoc `include::` resolved deterministically), matching `smd`'s 2,000-token outline threshold.
   - **Replayable PR scope:** `<= 15` changed files, no protobuf/deepcopy codegen storms, isolated offline unit tests (no cluster/e2e integration dependencies).
2. **Offline Executable Replay Gate:** Export history-free base and merged trees via `git archive`, compile offline, and verify deterministic `fail-before / pass-after` across two clean runs.
3. **Structural Separation Gate:** Automated check (`mine/lib.mjs:checkStructuralSeparation`) confirming that cross-section obligations span distinct top-level headings (never adjacent `<= 15` lines, never nested under one parent heading, never preamble/intro).
4. **Independent Double Human Mapping & Rights Ledger:** Two people independently map atomic obligations to sufficient source spans, verify `requestedChange` leaks no tested pre-existing constraint, and complete per-file SPDX clearance.
5. **Blind Matched `.smd` Conversion (R0):** Convert the pinned pre-change document once with `semantic-markdown-writer` v6.0.0 without seeing patches, tests, or keys; preserve pre-review and post-human-review `.smd` files separately.
6. **No-Document Contamination Gate (`NO-DOC`):** Exclude any obligation the primary model passes without access to the document.

## Layout

| Path | Contents |
| --- | --- |
| `README.md` | This dataset guide (source, license, inverted funnel, layout) |
| `schema/case.schema.json` | JSON Schema for admitted case manifests, rights ledgers, and atomic obligations |
| `mine/lib.mjs` | Shared git/GitHub helpers, AsciiDoc include resolver, heading-hierarchy analyzer, structural-separation validator, and Prow human-review verifier |
| `mine/k8s-mine.mjs` | Kubernetes KEP-linked PR enumerator & anti-leakage screener (`2022-01..2026-11`) |
| `mine/keycloak-mine.mjs` | Keycloak unified screener (Routes A, B, and C) with AsciiDoc include resolution |
| `screen/` | Raw automated screening outputs (created when `mine/` scripts run) |
| `cases/<case-id>/` | Per-case frozen provenance, raw source, `.smd` (pre/post review), runner-visible prompt, and evaluator-only obligation keys + hidden tests (created on admission) |
