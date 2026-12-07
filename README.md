# Pi (Performance Fork)

> **Community fork of [earendil-works/pi](https://github.com/earendil-works/pi) based on `v1.8.0`.**
> Focused strictly on lower memory usage and faster long-chat performance, with 100% behavioral compatibility for existing `~/.pi` sessions, settings, and extensions.

All optimizations are verified with cryptographic SHA-256 output equivalence checks against upstream `v1.8.0` across 12 workloads and the full upstream test suites (`packages/tui`, `packages/ai`, `packages/coding-agent`, and `test:scripts`). Every patch is kept clean and isolated so upstream can adopt any part of it directly.

## Before / After (1.0x Real-Time PTY Captures)

Both GIFs below are rendered side by side from real 1.0x PTY captures (similar to `asciinema`/`agg`, with no simulated typing or artificial delays). Each pane runs the actual `darwin-arm64` standalone binary on identical synthetic fixtures, and the memory bar and sparkline plot live macOS kernel physical memory footprint (`proc_pid_rusage` `ri_phys_footprint` / `ri_lifetime_max_phys_footprint`) sampled every 20 ms.

### Opening a 498.4 MB session (24,018 entries) + `/tree`

`pi --session giant-session-500mb.jsonl`: TUI ready in **0.32 s** vs. 0.42 s (**1.3x faster**), peak memory **73 MB** vs. 1,099 MB (**15.2x lower**), steady-state memory **65 MB** vs. 583 MB (**9.0x lower**).

![Before and after opening a 498.4 MB Pi session and /tree side by side](docs/media/before-after-session-open.gif)

### Scanning 61 sessions (675.5 MB) in `/resume`

`pi --resume --session-dir ./sessions-61` (60 synthetic sessions totaling 177.1 MB plus the 498.4 MB session): full list ready in **0.27 s** vs. 0.54 s (**2.0x faster**), peak memory **45 MB** vs. 152 MB (**3.3x lower**), steady-state memory **37 MB** vs. 41 MB.

![Before and after scanning 61 sessions totaling 675.5 MB in Pi /resume side by side](docs/media/before-after-resume.gif)

## Test System & Configuration

Primary recordings and benchmark tables below were measured on the same machine and isolated offline configuration:

| Parameter | Value |
| --- | --- |
| Machine / CPU | Apple M4 Max (16 cores: 12 performance + 4 efficiency, `arm64`) |
| Memory | 128 GB unified memory |
| OS | macOS 27.0.1 (`darwin-arm64`) |
| Standalone binaries | Upstream `earendil-works/pi` `v1.8.0` GitHub Release `darwin-arm64` binary (SHA-256 verified) vs. `patlux/pi` `darwin-arm64` standalone binary built from `main` via `./scripts/build-binaries.sh` (self-contained, pure JS) |
| Script runtimes | Node.js `v22.22.0` (pure JS); Bun `1.4.5` with `MIMALLOC_PURGE_DELAY=0` and optional native C99/pthreads `libpi_fast.dylib` |
| Synthetic fixtures | Generated via `node bench/generate-fixtures.mjs --session-mb 500 --resume-sessions 60` (498.4 MB / 24,018-entry compacted session; 60-session / 177.1 MB `/resume` directory; 61-session / 675.5 MB recording directory adds the 498.4 MB session; zero private data) |
| Recording setup | `86×22` PTY (`TERM=xterm-256color`, `COLORTERM=truecolor`), isolated `PI_CODING_AGENT_DIR` with offline dummy model config, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `MIMALLOC_PURGE_DELAY=0`, warmed binary and OS page cache before capture, rendered at 20 fps (1.0x real time) |
| Benchmark harness | [`bench/compare.mjs`](bench/README.md), median of 3 interleaved runs per workload with SHA-256 equivalence verification |

## Benchmarks (Upstream `v1.8.0` vs. `patlux/pi`)

Measured on the system above using [`bench/compare.mjs`](bench/README.md) (median of 3 interleaved runs per workload; 498.4 MB compacted session with 24,018 entries and 60-session `/resume` directory totaling 177.1 MB):

### Node.js `v22.22.0` (100% Pure JavaScript)

| Workload | Metric | Upstream `v1.8.0` | Fork (`patlux/pi`) | Gain | SHA-256 Eq |
| --- | --- | ---: | ---: | ---: | :---: |
| **B1** Open 498.4 MB session (24,018 entries) | Open time | 436.0 ms | **121.6 ms** | **3.6x faster** | `01e4e298402325ef` |
| **B1** Open 498.4 MB session | Peak memory | 657 MB | **70 MB** | **9.4x lower** | `01e4e298402325ef` |
| **B1** Open 498.4 MB session | JS heap (post-GC) | 508.8 MB | **20.6 MB** | **24.7x smaller** | `01e4e298402325ef` |
| **B2** `/resume` (60 sessions, 177.1 MB) | List time | 290.5 ms | **29.8 ms** | **9.7x faster** | `44fdf106a47dcbda` |
| **B3** TUI 10k-line chat × 60 streaming frames | Render time | 225.61 ms | **17.20 ms** | **13.1x faster** | `9bd115f6e9d340d6` |
| **B4** Streaming Markdown (12 sections × 120 deltas) | Render / CPU | 75.48 / 161.67 ms | **36.46 / 44.74 ms** | **2.1x / 3.6x** | `06c93bc413f5558c` |
| **B5** TUI ANSI, width, slice, and wrap hot paths | Loop time | 1,026.34 ms | **57.18 ms** | **17.9x faster** | `3a3956bac9f82127` |
| **B6** `/tree` open + 20 nav steps (24k entries) | Total time | 73.7 ms | **28.0 ms** | **2.6x faster** | `acc3411e6ebcb7c5` |
| **B7** 25k-entry turn loop (100 turns + 500 footers) | Total time | 352.68 ms | **7.05 ms** | **50.0x faster** | `2d0f435f57ff6ad9` |
| **B8** Cold startup + `loadAllHighlightLanguages()` | Startup / JS heap | 331.6 ms / 36.9 MB | **238.3 ms / 26.7 MB** | **-28.1% / -27.6%** | `cfda3dbb64cb71e6` |
| **B9** Cold `cli.js --version` | Median wall | 337.7 ms | **29.8 ms** | **11.3x faster** | `6754fcea32b88564` |
| **B10** `parseStreamingJson` (2,000 prefixes) | Total time | 205.66 ms | **38.19 ms** | **5.4x faster** | `dc4de6efd7559f59` |
| **B11** Streaming TS `highlight()` (200 snapshots) | Total time | 248.33 ms | **9.38 ms** | **26.5x faster** | `aa2f90472304bb4d` |
| **B12** `fuzzyFilter` (5k paths) + `generateDiffString` | Total time | 23.60 ms | **11.43 ms** | **2.1x faster** | `3d79989942b1656b` |

### Bun `1.4.5` (`MIMALLOC_PURGE_DELAY=0`) & Standalone Binary

Under the uncompiled Bun runtime, Pi automatically loads the optional C99/pthreads shared library (`libpi_fast.{dylib,so}`) when built from [`packages/coding-agent/native/pi_fast.c`](packages/coding-agent/native/pi_fast.c), falling back transparently to pure JS otherwise (`PI_DISABLE_NATIVE_FAST=1`: B1 **81.9 ms** / 52 MB peak, B2 **16.3 ms**). Compiled standalone binaries stay 100% self-contained without external shared libraries.

| Workload | Metric | Upstream `v1.8.0` | Fork (`patlux/pi`) | Gain | SHA-256 Eq |
| --- | --- | ---: | ---: | ---: | :---: |
| **B1** Open 498.4 MB session (Bun + `libpi_fast`) | Open time | 181.7 ms | **37.6 ms** | **4.8x faster (13.3 GB/s)** | `01e4e298402325ef` |
| **B1** Open 498.4 MB session (Bun + `libpi_fast`) | Peak / Post-GC RAM | 1,059 / 640 MB | **54 / 34 MB** | **19.6x / 18.8x lower** | `01e4e298402325ef` |
| **B1** Open 498.4 MB session (Bun + `libpi_fast`) | JS heap (post-GC) | 504.8 MB | **9.5 MB** | **53.1x smaller** | `01e4e298402325ef` |
| **B2** `/resume` (60 sessions, Bun + `libpi_fast`) | List time | 98.4 ms | **4.5 ms** | **21.9x faster** | `44fdf106a47dcbda` |
| **B3** TUI 10k-line chat × 60 frames (Bun) | Render time | 166.75 ms | **13.12 ms** | **12.7x faster** | `9bd115f6e9d340d6` |
| **B5** TUI ANSI/width/wrap hot paths (Bun) | Loop time | 311.94 ms | **48.98 ms** | **6.4x faster** | `3a3956bac9f82127` |
| **B7** 25k-entry turn loop (Bun) | Total time | 224.85 ms | **3.59 ms** | **62.6x faster** | `2d0f435f57ff6ad9` |
| **B8** Cold startup + `loadAllHighlightLanguages()` (Bun) | Startup / Footprint | 234.3 ms / 47 MB | **139.1 ms / 39 MB** | **-40.6% / -17.0%** | `cfda3dbb64cb71e6` |
| **B9** Cold `cli.js --version` (Bun) | Median wall | 213.5 ms | **12.1 ms** | **17.7x faster** | `6754fcea32b88564` |
| **B11** Streaming TS `highlight()` (200 snapshots, Bun) | Total time | 265.72 ms | **7.56 ms** | **35.2x faster** | `aa2f90472304bb4d` |
| Standalone binary PTY open (498.4 MB, median of 3) | Ready / Peak / Steady | 397 ms / 1,115 MB / 580 MB | **282 ms / 71.3 MB / 59.2 MB** | **1.4x / 15.6x / 9.8x** | verified |
| Standalone binary PTY `/resume` (61 sess., median of 3) | Ready / Peak / Steady | 503 ms / 152.3 MB / 50.7 MB | **266 ms / 44.9 MB / 35.8 MB** | **1.9x / 3.4x / -29%** | verified |

### Cross-Platform & Low-Memory Verification

Verified with identical SHA-256 hashes across macOS ARM64, Linux x86_64, and Linux ARM64 (Bun with `libpi_fast` shown; Node.js pure-JS passes identically on all machines):

| Hardware & OS | B1 Open 498 MB (Bun) | B2 `/resume` 60s (Bun) | B7 Turn Loop 25k (Bun) | B9 `--version` (Bun) | B11 Stream HL (Bun) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Apple M4 Max (16c, 128 GB, macOS arm64) | `181.7` → **37.6 ms** (4.8x) · 34 MB | `98.4` → **4.5 ms** (21.9x) | `224.9` → **3.59 ms** (62.6x) | `213.5` → **12.1 ms** (17.7x) | `265.7` → **7.56 ms** (35.2x) |
| Apple M2 Max (12c, 96 GB, macOS arm64) | `202.5` → **41.4 ms** (4.9x) · 31 MB | `120.4` → **6.1 ms** (19.7x) | `237.4` → **3.83 ms** (62.0x) | `158.2` → **9.38 ms** (16.9x) | `311.1` → **10.1 ms** (30.8x) |
| Apple M1 (8c, 16 GB, macOS arm64) | `241.6` → **54.0 ms** (4.5x) · 30 MB | `133.0` → **8.1 ms** (16.4x) | `303.7` → **4.36 ms** (69.7x) | `173.2` → **11.7 ms** (14.8x) | `344.5` → **9.65 ms** (35.7x) |
| AMD Ryzen 9 9955HX (16c, 31 GB, Linux x86_64) | `340.8` → **45.1 ms** (7.6x) · 62 MB | `214.6` → **10.0 ms** (21.5x) | `258.5` → **8.41 ms** (30.7x) | `195.4` → **4.64 ms** (42.1x) | `468.9` → **16.1 ms** (29.1x) |
| ARM Neoverse-N1 (2c, 12 GB, Linux aarch64) | `780.5` → **135.0 ms** (5.8x) · 104 MB | `331.4` → **22.5 ms** (14.7x) | `804.9` → **36.3 ms** (22.2x) | `480.2` → **23.3 ms** (20.6x) | `1,081` → **38.0 ms** (28.5x) |
| AMD EPYC 7551 (2c, 959 MB RAM, Linux x86_64)\* | `24.4 s` → **9.0 s** (2.7x) · 97 MB | `2,445` → **104.8 ms** (23.3x) | `3,015` → **152.5 ms** (19.8x) | `2,404` → **90.6 ms** (26.5x) | `3,899` → **188.4 ms** (20.7x) |

\* On the 959 MB RAM Linux VM under default Node.js heap settings, upstream `v1.8.0` crashes with `FATAL ERROR: JavaScript heap out of memory` at 470 MB while opening the 498.4 MB session, whereas `patlux/pi` completes cleanly at **84.4 MB** RSS (**20.7 MB** V8 heap).

Reproduce these numbers on your own machine with [`bench/compare.mjs`](bench/README.md).

## Installation

This fork is a drop-in replacement for upstream `pi`. It reads your existing `~/.pi` configuration, sessions, and extensions without migration.

### Standalone binary (macOS and Linux)

Downloads the release archive and verifies its `SHA256SUMS` entry before installing into `~/.local/bin/pi`:

```bash
curl -fsSL https://raw.githubusercontent.com/patlux/pi/main/scripts/install.sh | sh
```

Or download platform archives (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`, `windows-arm64`) directly from [GitHub Releases](https://github.com/patlux/pi/releases).

### Run or install with Nix

```bash
nix run github:patlux/pi/stable
```

Install into your Nix profile with `nix profile add github:patlux/pi/stable` (builds from source on `aarch64-darwin`, `x86_64-darwin`, `aarch64-linux`, and `x86_64-linux`).

### Build from source (Node.js >= 22.19)

```bash
git clone https://github.com/patlux/pi.git
cd pi
npm ci --ignore-scripts
npm run build
./pi-test.sh
```

## What is optimized

See [FORK.md](FORK.md) for the full technical breakdown and file-by-file inventory.

- Persisted pre-compaction payloads (base64 screenshots, large tool outputs, thinking blocks, custom entries, and old compaction summaries) stay on disk behind compact columnar typed-array stores (`CompactSpanStore` / `ColdRowStore`) and transparent flyweight lazy getters backed by exact UTF-8 byte spans. Active context stays in memory, and branching back or exporting rehydrates automatically without data loss.
- `SessionManager.list()` (`/resume`) scans session files with a per-worker reused 512 KiB `Buffer` scanner instead of decoding and JSON-parsing every historical tool payload, and fixes a `readline` line-splitting edge case on `U+2028`. Under Bun (non-binary), an optional C99/pthreads native scanner ([`pi_fast.c`](packages/coding-agent/native/pi_fast.c)) accelerates large session opens and batch `/resume` scans via `bun:ffi` with a 100%-identical pure-JS fallback.
- Unchanged scrollback lines cascade via `unchangedPrefixLines` metadata so `TuiMainScreen.doRender()` runs in O(viewport) with in-place `previousLines` updates and skips full-history Kitty scans. Streaming Markdown freezes completed top-level blocks and caches code lines via `WeakRef`; TUI width, truncation, wrapping, and `fuzzyFilter` use single-pass allocation-free fast paths.
- Streaming syntax highlighting uses incremental line checkpoints with cached theme formatters and zero-regex HTML rendering; `parseStreamingJson()` uses a zero-alloc state machine; `generateDiffString()` uses a fast Myers diff; `buildSessionProjection()`, `detectCacheMissReverse()`, `FooterComponent`, and `TreeSelectorComponent` avoid full-history walks.
- Startup fast-paths `--version` before importing the agent module graph, replaces `ajv` startup overhead with a zero-dependency theme validator, lazily wires Bun extension host modules via `Bun.plugin`, and loads all 191 `highlight.js` grammars, `lovely-mermaid`, `semver`, `export-html`, and `bug-report` on demand across Node, Bun, and standalone binaries.

## Permissions & containerization

Just like upstream Pi, this fork does not include a built-in permission system for restricting filesystem, process, network, or credential access. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) if you want container or micro-VM isolation.

## Upstream & License

Pi is created by Mario Zechner and maintained by [Earendil Works](https://github.com/earendil-works/pi) ([pi.dev](https://pi.dev)).

- Upstream documentation: [pi.dev/docs/latest](https://pi.dev/docs/latest)
- Upstream repository: [earendil-works/pi](https://github.com/earendil-works/pi)
- Fork differences and rebase workflow: [FORK.md](FORK.md)
- License: [MIT](LICENSE)
