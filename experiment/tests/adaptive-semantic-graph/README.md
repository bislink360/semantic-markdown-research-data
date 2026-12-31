# Experiment: Property, Trade-Off, and Real-Corpus Evaluation of the Semantic Markdown Graph Layer (`adaptive-semantic-graph`)

Implementation of the offline software verification and systems benchmark protocol in [`docs/studies/adaptive-semantic-graph-software-study.smd`](../../../docs/studies/adaptive-semantic-graph-software-study.smd), supporting the Elsevier *Science of Computer Programming* (**Original Software Publications**) submission in `publication/paper-scp-osp/`.

## Components

| File | Purpose |
| --- | --- |
| `benchmarks.mjs` | Archive-pinned `v9.0.0` (`58301864`) CLI/MCP/SQLite harness implementing five offline suites (`P1` audience non-interference, cross-file `applies-to` rule carry, and rule-first budgeting; `P2` incremental vs. clean-crawl & `--force` parity, edit-aware weight shrinkage, synthetic `100`–`10,000` section scaling, 97 Kubernetes KEPs, and Top-$M$ hub-density trade-off sweep; `P3` feedback noise sweep `0%`–`40%`, true implicit-only `ignore_streak`, `cap-at-base` vs. ungated agent self-reinforcement, and `replay`/`revert`; `P4` 180-day exposure vs. exponential wall-clock decay and `smd.config.json` parameter sensitivity; `P5` fair blanked + preamble-prepended `SQLite FTS5 BM25` comparison on real authored cross-file links in `v9.0.0:docs/`) |
| `run-benchmarks.mjs` | Complete `P1`–`P5` runner writing immutable `manifest.json` and `results-summary.json` under `experiment/runs/adaptive-semantic-graph/` |
| `reading-policies.mjs` | Suite `P6`: what an agent receives from reading raw Markdown (own file, own file plus linked files, whole tree) against `smd graph query --context` on the `v9.0.0` docs corpus (76 queries, 8 graph settings, tokens, linked targets delivered, hidden lines exposed), the one-case rule illustration on `example/`, and the inferred-link cap on and off on the 97-KEP corpus in the same version |
| `run-reading-policies.mjs` | Runner for `P6` and the cap comparison, writing `manifest.json` and `results-summary.json` under `experiment/runs/adaptive-semantic-graph/` |
| `self-test.mjs` | Fast offline property and regression self-test suite (`node --test experiment/tests/adaptive-semantic-graph/self-test.mjs`, 6/6 tests, zero API calls, zero strawman assertions) |
| `example/` | The four-file workspace (`gateway.smd`, `service.smd`, `policy.smd`, `billing.smd`) behind Listing 1 of the paper. Run `smd graph init --dir .` in a copy of it, then the commands shown in the listing, to reproduce the output on `v9.0.0`. Not part of Zenodo `v1.2.0`. |

## Pinning Semantic Markdown (`SMD_CLI`)

Per `CLAUDE.md`, never modify or check out commits in `../semantic-markdown`. `resolvePinnedSmdCli()` and `resolvePinnedProductDocs()` extract `v9.0.0` (`58301864`) automatically via `git archive` into a temporary directory (or fall back to `vendor/v9.0.0/` in the standalone replication archive).

## Offline verification and full benchmark execution (zero API calls)

```bash
node --test experiment/tests/adaptive-semantic-graph/self-test.mjs
node experiment/tests/adaptive-semantic-graph/run-benchmarks.mjs --ref v9.0.0
node experiment/tests/adaptive-semantic-graph/run-reading-policies.mjs --ref v9.0.0
```
