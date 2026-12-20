# Experiment: Deterministic Verification and Performance Evaluation of the Adaptive Semantic Markdown Graph Layer (`adaptive-semantic-graph`)

Implementation of the software verification and systems benchmark protocol in [`docs/studies/adaptive-semantic-graph-software-study.smd`](../../../docs/studies/adaptive-semantic-graph-software-study.smd), supporting the Elsevier *Science of Computer Programming* (**Original Software Publications**) submission in `publication/paper-scp-osp/`.

## Components

| File | Purpose |
| --- | --- |
| `benchmarks.mjs` | Archive-pinned `v8.0.0` CLI/MCP harness and five deterministic benchmark suites (`B1` transitive audience isolation & contract projection, `B2` incremental `WriteCoordinator` topology parity & weight continuity, `B3` bounded stigmergic reinforcement & `ignore_streak` convergence, `B4` SQLite WAL indexing & Recursive CTE latency scaling up to 10,000 sections, `B5` real open-source specification corpora & `SQLite FTS5 BM25` baseline comparison) |
| `run-benchmarks.mjs` | Full `B1`–`B4` benchmark runner writing immutable `manifest.json` and `results-summary.json` under `experiment/runs/adaptive-semantic-graph/` |
| `run-suite-b5.mjs` | Deterministic `B5` real-corpus (`v8.0.0` `docs/` + 97 Apache-2.0 Kubernetes KEPs) and `SQLite FTS5 BM25` baseline runner |
| `self-test.mjs` | Offline verification suite (`node --test experiment/tests/adaptive-semantic-graph/self-test.mjs`, 6/6 tests). Makes zero paid API or network calls |

## Pinning Semantic Markdown (`SMD_CLI`)

Per `CLAUDE.md`, never modify or check out commits in `../semantic-markdown`. `resolvePinnedSmdCli()` extracts `v8.0.0` (`cecb01f`) automatically via `git archive` into a temporary directory, or uses `SMD_CLI` if set explicitly.

## Offline verification and full benchmark execution (zero API calls)

```bash
node --test experiment/tests/adaptive-semantic-graph/self-test.mjs
node experiment/tests/adaptive-semantic-graph/run-benchmarks.mjs --ref v8.0.0 --label scp-osp-v8.0.0
```
