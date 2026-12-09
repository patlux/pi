# Reproducible Performance & Equivalence Benchmarks

This directory contains a self-contained, deterministic benchmark harness that compares upstream `earendil-works/pi` against this fork (`patlux/pi`) using purely synthetic fixtures (zero private session data).

Every workload computes a **SHA-256 equivalence hash (`eqHash`)** over the full observable output (active session context, cumulative token/cost totals, sampled cold entries, pre-compaction branch recovery, `/resume` metadata, every rendered terminal byte, and highlighted code output). `bench/compare.mjs` fails immediately if upstream and fork differ by even a single bit.

## Workloads

| ID | Workload | What it measures |
| --- | --- | --- |
| **B1** | Giant session open (`498.4 MB`, 24,018 entries) | `SessionManager.open()`, active context build, full usage scan, peak & post-GC memory, transparent cold rehydration + branch-back |
| **B2** | `/resume` directory scan (`60` sessions, `177.1 MB`) | `SessionManager.list()` throughput and exact metadata parity |
| **B3** | Long-chat TUI differential rendering | `TuiMainScreen` with ~10k scrollback lines across 60 streaming frames |
| **B4** | Streaming multi-section Markdown | `AssistantMessageComponent` streaming 12 sections (code, tables, lists, links) over 120 deltas |
| **B5** | TUI text & ANSI hot paths | `visibleWidth`, `truncateToWidth`, `sliceByColumn`, `wrapTextWithAnsi` (truecolor, OSC-8, tabs, umlauts, emoji, CJK) |
| **B6** | `/tree` selector on 24k entries | `SessionManager.getTree()` + `TreeSelectorComponent` open + 20 navigation steps |
| **B7** | 25k-entry active turn loop | 100 turns of `detectCacheMiss` + `appendMessage` + `buildSessionProjection` + `FooterComponent.render()` + 500 idle footer renders |
| **B8** | Cold startup + on-demand highlight grammars | `DefaultResourceLoader` cold start + `loadAllHighlightLanguages()` (enabling all 191 `highlight.js` grammars on demand) + highlighting eager (`typescript`) and deferred (`yaml`) code |
| **B9** | Cold `cli.js --version` fast-path | Subprocess cold startup latency for `cli.js --version` fast-path (median of 5 spawns; full startup in B8) |
| **B10** | Streaming partial JSON repair | `parseStreamingJson()` over 2,000 growing truncated tool-call payloads |
| **B11** | Streaming syntax highlighting | Incremental `highlight()` over 200 growing snapshots of a 400-line TypeScript file |
| **B12** | Fuzzy search & edit diff | `fuzzyFilter()` over 5,000 file paths × 20 queries + `generateDiffString()` over 25 × 400-line diffs |

## Running the comparison

1. Build both checkouts: the upstream release this fork is based on (see [`FORK.md`](../FORK.md), currently `v1.9.0`) and this fork.

   ```bash
   # In a separate checkout of upstream earendil-works/pi at that release tag:
   npm ci --ignore-scripts && npm run build

   # In this fork checkout:
   npm ci --ignore-scripts && npm run build
   ```

   `npm run build` fetches the live provider catalogs. To build both checkouts from the same model data, whatever the day, use the catalog revision pinned in `nix/model-catalog.json` instead:

   ```bash
   # In this fork checkout; the first command hydrates the upstream checkout.
   node scripts/hydrate-pinned-model-catalog.mjs /path/to/upstream-pi
   node scripts/hydrate-pinned-model-catalog.mjs
   # Then in each checkout:
   npm run build:offline
   ```

   Optional (for Bun runtime native C99/pthreads session scanning):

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

   Without the shared library (or under Node.js, Windows, compiled standalone binaries, or `PI_DISABLE_NATIVE_FAST=1`), Pi transparently uses the 100%-equivalent pure JavaScript implementation.

2. Run the head-to-head comparison under Node.js (default) or Bun:

   ```bash
   # Node.js 22+
   node bench/compare.mjs --baseline /path/to/upstream-pi --candidate . --runs 3

   # Bun (with optional MIMALLOC_PURGE_DELAY=0 and libpi_fast if built)
   bun bench/compare.mjs --baseline /path/to/upstream-pi --candidate . --runtime bun --mimalloc-purge-zero --runs 3
   ```

Fixtures are generated deterministically into `.bench-fixtures/` (gitignored) and reused across runs. Pass `--session-mb 250` for a smaller/faster fixture, `--workload <id>` to run specific workloads, or `--json` for machine-readable output.
