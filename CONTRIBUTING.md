# Contributing to `patlux/pi`

This repository is a performance-focused fork of [earendil-works/pi](https://github.com/earendil-works/pi).

## Scope

- **In scope here:** performance optimizations, memory reductions, benchmark workloads, and fixes for fork-specific regressions.
- **Out of scope here:** new agent features, providers, or behavioral changes. Please open those upstream in [earendil-works/pi](https://github.com/earendil-works/pi) (read upstream's contribution guide first) or build a Pi extension.

## Requirements for performance PRs

1. **Exact behavioral equivalence:** Output must stay identical to upstream Pi. Include or extend a SHA-256 equivalence check in [`bench/`](bench/README.md) when optimizing a benchmarked path.
2. **Measured impact:** Include before/after numbers from `node bench/compare.mjs` (specifying OS, CPU, and Node/Bun version).
3. **All checks green:**

```bash
npm ci --ignore-scripts
npm run build
npm run check
./test.sh
```

4. **Upstream-friendly diffs:** Keep changes modular and minimal so upstream `earendil-works/pi` can cherry-pick or adopt them cleanly.
