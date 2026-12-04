# Experiment: Causal Specification Violations Across Multi-Session Maintenance (`spec-violation-causal`)

Implementation of the protocol in [`docs/studies/spec-violation-causal-study.smd`](../../../docs/studies/spec-violation-causal-study.smd).

## Components

| File | Purpose |
| --- | --- |
| `provenance.mjs` | Mediated document reader for all four arms (`FULL-DOC`, `PLAIN-PARTIAL`, `PLAIN-PARTIAL+RULES`, `SMD-CARRY`) plus `NO-DOC` gate, logging exact returned source line spans to `provenance.jsonl` |
| `classify-violation.mjs` | Deterministic causal attribution engine (`PASS`, `M1_UNSEEN`, `M2_READ_AND_DROPPED`, `M3A_HANDOFF_DROP`, `M3B_VERIFY_REGRESSION`, `M4_IMPLEMENTATION_DEFECT`) and family-clustered paired bootstrap + exact McNemar statistics |
| `replay-gate.mjs` | Single-case Stage 2 `fail-before / pass-after` verifier |
| `batch-replay.mjs` | Docker-isolated batch Stage 2 verifier (`--network=none`, 2 repeats; Kubernetes in-tree `vendor/` with commit-matched `.go-version` images, Keycloak Linux-ext4 tarball extraction + named `/m2` cache volume) |
| `validate-case.mjs` | Stage 3–4 case integrity, structural-separation, Apache-2.0 rights, and double-mapper Cohen's kappa / span-Jaccard validator |
| `self-test.mjs` | Offline verification suite (`node --test experiment/tests/spec-violation-causal/self-test.mjs`). Calls no model APIs |

## Pinning Semantic Markdown (`SMD_CLI`)

Per `CLAUDE.md`, never modify or check out commits in `../semantic-markdown`. Extract a pinned commit's bundled CLI with `git archive` and point `SMD_CLI` at it:

```bash
git -C ../semantic-markdown archive <commit> skills | tar -x -C <scratch>/smd-<commit7>
SMD_CLI=<scratch>/smd-<commit7>/skills/semantic-markdown-reader/scripts/smd.cjs
```

## Offline verification (zero API calls)

```bash
node --test experiment/tests/spec-violation-causal/self-test.mjs
```
