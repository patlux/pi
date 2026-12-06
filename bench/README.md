# Reproducible Performance & Equivalence Benchmarks

This directory contains a self-contained, deterministic benchmark harness that compares upstream `earendil-works/pi` against this fork (`patlux/pi`) using purely synthetic fixtures (zero private session data).

Every workload computes a **SHA-256 equivalence hash (`eqHash`)** over the full observable output (active session context, cumulative token/cost totals, sampled cold entries, pre-compaction branch recovery, `/resume` metadata, every rendered terminal byte, and highlighted code output). `bench/compare.mjs` fails immediately if upstream and fork differ by even a single bit.

## Workloads

| ID | Workload | What it measures |
| --- | --- | --- |
| **B1** | Giant session open (`500 MB`, ~25k entries) | `SessionManager.open()`, active context build, full usage scan, peak & post-GC memory, transparent cold rehydration + branch-back |
| **B2** | `/resume` directory scan (`60` sessions, ~350 MB) | `SessionManager.list()` throughput and exact metadata parity |
| **B3** | Long-chat TUI differential rendering | `TuiMainScreen` with ~10k scrollback lines across 60 streaming frames |
| **B4** | Streaming multi-section Markdown | `AssistantMessageComponent` streaming 12 sections (code, tables, lists, links) over 120 deltas |
| **B5** | TUI text & ANSI hot paths | `visibleWidth`, `truncateToWidth`, `sliceByColumn`, `wrapTextWithAnsi` (truecolor, OSC-8, tabs, umlauts, emoji, CJK) |
| **B6** | `/tree` selector on 25k entries | `SessionManager.getTree()` + `TreeSelectorComponent` open + 20 navigation steps |
| **B7** | 25k-entry active turn loop | 100 turns of `detectCacheMiss` + `appendMessage` + `buildSessionProjection` + `FooterComponent.render()` + 500 idle footer renders |
| **B8** | Cold startup + `loadAllHighlightLanguages()` | `DefaultResourceLoader` cold start + loading all 191 `highlight.js` languages + highlighting eager (`typescript`) and deferred (`yaml`) code |

## Running the comparison

1. Build both checkouts (upstream `v1.8.0` and this fork):

   ```bash
   # In a separate checkout of upstream earendil-works/pi v1.8.0:
   npm ci --ignore-scripts && npm run build

   # In this fork checkout:
   npm ci --ignore-scripts && npm run build
   ```

2. Run the head-to-head comparison under Node.js (default) or Bun:

   ```bash
   # Node.js 22+
   node bench/compare.mjs --baseline /path/to/upstream-pi --candidate . --runs 3

   # Bun (with optional MIMALLOC_PURGE_DELAY=0)
   node bench/compare.mjs --baseline /path/to/upstream-pi --candidate . --runtime bun --mimalloc-purge-zero --runs 3
   ```

Fixtures are generated deterministically into `.bench-fixtures/` (gitignored) and reused across runs. Pass `--session-mb 250` for a smaller/faster fixture or `--json` for machine-readable output.
