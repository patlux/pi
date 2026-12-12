# Reproducible Performance & Equivalence Validation Suite

This directory contains a self-contained, deterministic benchmark and regression-gate harness that validates `patlux/pi` against its upstream `earendil-works/pi` base release using purely synthetic fixtures (zero private session data).

Every workload computes a **SHA-256 equivalence hash (`eqHash`)** over the full observable output (active session context, cumulative token/cost totals, sampled cold entries, pre-compaction branch recovery, `/resume` metadata, every rendered terminal byte, skill/theme discovery, and highlighted code output). Validation fails immediately if upstream and fork differ by even a single bit.

## Quick start (one-command validation)

```bash
# Deterministic structural, memory, lazy-module, and SHA-256 equivalence gate (~20-40 s, used in CI)
npm run bench:ci

# Fast local developer check (structural + relative speedup gates, ~30 s)
npm run bench:quick

# Full release validation (500 MB / 120 MB / 60 sessions, 3 interleaved runs: Node + Bun JS + Bun libpi_fast)
npm run bench:full

# Full validation including optional native C99 build and real-PTY standalone binary benchmark
node bench/validate.mjs --profile full --build-native --pty

# Standalone binary real-PTY benchmark on its own (downloads & SHA-256 verifies upstream release binary)
npm run bench:pty
```

`bench/validate.mjs` automatically creates and caches a clean detached upstream baseline worktree under `$TMPDIR/pi-bench-cache/upstream-v<version>` (resolved via `fs.realpathSync` outside the repo root so symlinked temp dirs never break TypeScript module identity and Biome/git tools never see nested configs), builds it once, and reuses it across runs. Pass `--baseline <dir>`, `--baseline-ref <ref>`, or `--cache-dir <dir>` to override.

## Workloads (B1–B16)

| ID | Workload | What it measures |
| --- | --- | --- |
| **B1** | Giant compacted session open (`498.4 MB`, 24,018 entries) | `SessionManager.open()`, active context, usage totals, peak/post-GC RAM, cold rehydration, branch-back, `nativeActive` |
| **B2** | `/resume` directory scan (`60` sessions, `177.1 MB`) | `SessionManager.list()` throughput, metadata parity, `nativeActive` |
| **B3** | Long-chat TUI differential rendering | `TuiMainScreen` with ~10k scrollback lines across 60 streaming frames |
| **B4** | Streaming multi-section Markdown | `AssistantMessageComponent` streaming 12 sections (code, tables, lists, links) over 120 deltas |
| **B5** | TUI text & ANSI hot paths | `visibleWidth`, `truncateToWidth`, `sliceByColumn`, `wrapTextWithAnsi` (truecolor, OSC-8, tabs, umlauts, Greek/Cyrillic, emoji, CJK, malformed escapes) |
| **B6** | `/tree` selector on 24k entries | `SessionManager.getTree()` + `TreeSelectorComponent` open + 20 navigation steps |
| **B7** | 25k-entry active turn loop | 100 turns of `detectCacheMiss` + `appendMessage` + `buildSessionProjection` + `FooterComponent.render()` + 500 idle renders |
| **B8** | Cold startup + on-demand highlight grammars | `DefaultResourceLoader` cold start + `loadAllHighlightLanguages()` + eager (`typescript`) & deferred (`yaml`) highlight |
| **B9** | Cold `cli.js --version` & `dist/bundle/cli.js --version` | Subprocess cold startup latency for both unbundled and Nix/release bundled CLI entrypoints |
| **B10** | Streaming partial JSON repair | `parseStreamingJson()` over 2,000 growing truncated tool-call payloads |
| **B11** | Streaming syntax highlighting | Incremental `highlight()` over 200 growing snapshots of a 400-line TypeScript file |
| **B12** | Fuzzy search & edit diff | `fuzzyFilter()` over 5,000 paths × 20 queries + `generateDiffString()` over 25 × 400-line diffs |
| **B13** | Uncompacted active session (`120 MB`, 0 compactions) | Older-active entry dehydration (`dehydrateOlderActiveEntries`), persisted `ToolExecutionComponent` binding, post-GC heap, lossless rehydration |
| **B14** | Idle memory reclamation & bounded `pngCache` | `releaseIdleCaches()`, `dehydrateOlderActiveEntries(32)`, off-screen `evictRenderCache()`, 16-entry/16 MiB `pngCache` eviction, bit-exact re-render |
| **B15** | 50k-line TUI render & V8 allocation churn | `loader` / `editor` / `stream` scenarios on 50k lines: clean `ms/frame` + V8 `HeapProfiler.startSampling` `KiB/frame` (proves double-buffered frame reuse) |
| **B16** | Realistic startup (100 skills + 3 themes) + lazy-load guard | Fast frontmatter, 4 KiB head-only skill reads, zero-dep theme validator, Mermaid fast-exit, and `module.registerHooks` check that `yaml`, `semver`, `diff`, `ajv`, `undici`, `typebox`, `lovely-mermaid`, and deferred `highlight.js` grammars stay unloaded |

## Two-tier validation gates (`bench/budgets.json` + `bench/gates.mjs`)

1. **Tier A — Deterministic structural & memory gates (`--check-tier structural`, runs in CI):**
   Zero wall-clock flakiness. Verifies 100% SHA-256 `eqHash` parity, `coldEntries` and JS heap bounds (B1, B13), `pngCache` bounding and post-idle heap release (B14), V8 sampling `allocatedKiBPerFrame` reduction (B15), exact skill/theme loading and `0` forbidden eager modules (B16), and `nativeActive === true` when `--require-native` is passed.
2. **Tier B — Relative speedup, regression & upstream-catch-up gates (`--check-tier all`, runs locally in `quick`/`full`):**
   Checks runtime-specific minimum ratios against upstream (`node`, `bun`, `bun-native`) and compares against the saved release snapshot (`bench/baselines/v<version>.json` via `--against`):
   - `PASS`: optimization works as expected.
   - `UPSTREAM_CAUGHT_UP`: fork stayed within snapshot tolerance, while upstream became substantially faster — signals an optimization candidate for retirement in [`FORK.md`](../FORK.md) without falsely failing the run.
   - `WARN_NOISY`: mild timing dip while host load or run-to-run spread exceeded noise thresholds (`bench/budgets.json`).
   - `FAIL`: fork regressed against the snapshot, fell below required speedup on a quiet host, or was slower than upstream.

## Real-PTY standalone binary benchmark (`bench/pty-bench.mjs`)

Drives compiled standalone `pi` binaries inside an isolated `86×22` PTY (`bench/pty-probe.py`, `MIMALLOC_PURGE_DELAY=0`, offline dummy model config) and samples kernel physical memory every 20 ms (`proc_pid_rusage` `ri_phys_footprint` / `ri_lifetime_max_phys_footprint` on macOS, `/proc/<pid>/status` `VmRSS` / `VmHWM` on Linux):

```bash
node bench/pty-bench.mjs \
  --download-upstream v1.10.0 \
  --build-candidate \
  --runs 3 \
  --session-mb 500 \
  --resume-sessions 60
```

You can also pass explicit binary paths via `--baseline-bin <path>` and `--candidate-bin <path>`.

## Manual head-to-head comparison & native scanner build

Optional C99/pthreads native scanner (for uncompiled Bun source runs):

```bash
mkdir -p packages/coding-agent/native/prebuilds
# macOS:
cc -O3 -std=c99 -Wall -Wextra -Werror -shared -fPIC \
  packages/coding-agent/native/pi_fast.c \
  -o packages/coding-agent/native/prebuilds/libpi_fast.dylib -lpthread
# Linux:
cc -O3 -std=c99 -Wall -Wextra -Werror -shared -fPIC \
  packages/coding-agent/native/pi_fast.c \
  -o packages/coding-agent/native/prebuilds/libpi_fast.so -lpthread
```

Direct `bench/compare.mjs` usage:

```bash
# Node.js 22+ with all gates against the saved v1.10.0 snapshot
node bench/compare.mjs \
  --baseline /path/to/upstream-v1.10.0 \
  --candidate . \
  --runs 3 \
  --check-tier all \
  --against bench/baselines/v1.10.0.json

# Bun + optional libpi_fast (fails if native scanner falls back to JS)
bun bench/compare.mjs \
  --baseline /path/to/upstream-v1.10.0 \
  --candidate . \
  --mimalloc-purge-zero \
  --require-native \
  --check-tier all \
  --runs 3
```
