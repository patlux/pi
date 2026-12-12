# Pi (Performance Fork)

> **Community fork of [earendil-works/pi](https://github.com/earendil-works/pi) based on `v1.10.0`.**
> Focused strictly on lower memory usage and faster long-chat performance, with 100% behavioral compatibility for existing `~/.pi` sessions, settings, and extensions.

All optimizations are verified with cryptographic SHA-256 output equivalence checks against upstream `v1.10.0` across 12 workloads and with the upstream test suites (`packages/tui`, `packages/ai`, `packages/agent`, `packages/mcp`, `packages/coding-agent`, and `test:scripts`). Every patch is kept clean and isolated so upstream can adopt any part of it directly.

Jump to: [Before / After](#before--after-10x-real-time-pty-captures) · [Benchmarks](#benchmarks-upstream-vs-patluxpi) · [Installation & Updating](#installation--updating) · [What is optimized](#what-is-optimized)

## What you notice in daily use

- **Large or compacted sessions without RAM spikes:** Opening a 498.4 MB compacted session in the standalone binary drops from **1,115 MB peak / 580 MB steady** to **71 MB peak / 59 MB steady** (**15.6x / 9.8x lower**). On a 959 MB RAM Linux VM under default Node.js heap limits, upstream crashes with V8 OOM at 470 MB while this fork opens the same session cleanly at **84.4 MB RSS**.
- **Faster `/resume` and `/tree`:** Scanning 61 sessions (675.5 MB) in the standalone binary drops from **503 ms → 266 ms** (**1.9x faster**, 3.4x lower peak RAM); under Node.js/Nix, `/resume` is **6x–10x faster** and `/tree` open + navigation on 24,018 entries is **2.6x faster**.
- **Smooth streaming in long chats:** 10k-line TUI differential rendering drops from **3.8 ms → 0.29 ms/frame** (**13.1x faster**), active 25k-entry turn loops are **50x+ faster**, and incremental syntax highlighting is **26x–35x faster**.
- **Idle and never-compacted sessions give memory back:** A session that was never compacted keeps the large payloads (tool results, images, thinking blocks) of only its newest 64 entries in memory; older ones are read back from the session file on demand. A session left idle releases its image and cold-entry read caches after 15 seconds; after two minutes it also releases the payloads of all but the newest 32 entries and the render caches of off-screen messages, which rebuild on the next render.
- **Drop-in compatibility:** Reads your existing `~/.pi` sessions, settings, themes, and extensions without migration.

*Where gains come from:* The biggest memory reductions apply to long or compacted sessions containing screenshots and large tool outputs. TUI differential rendering, Markdown streaming, syntax highlighting, `/resume`, and startup improvements apply to everyday sessions as well.

*Which release the figures are from:* The figures in this list were measured with the `v1.8.0`-based fork against upstream `v1.8.0`. Upstream `v1.10.0` has since adopted parts of TUI scrollback reuse, Markdown inline lexing, and text-width fast paths; [Benchmarks](#benchmarks-upstream-vs-patluxpi) lists the fresh `v1.10.0` Node.js and Bun comparisons.

## Before / After (1.0x Real-Time PTY Captures)

Both GIFs below are rendered side by side from real 1.0x PTY captures (similar to `asciinema`/`agg`, with no simulated typing or artificial delays), recorded with the `v1.8.0`-based fork against upstream `v1.8.0`. Each pane runs the actual `darwin-arm64` standalone binary (self-contained pure JS — the same build installed by `install.sh`) on identical synthetic fixtures. The memory bar and sparkline plot live macOS kernel physical memory footprint (`proc_pid_rusage` `ri_phys_footprint` / `ri_lifetime_max_phys_footprint`) sampled every 20 ms.

### Opening a 498.4 MB session (24,018 entries) + `/tree`

`pi --session giant-session-500mb.jsonl`: TUI ready in **0.32 s** vs. 0.42 s (**1.3x faster**), peak memory **72.5 MB** vs. 1,099.3 MB (**15.2x lower**), steady-state memory **64.9 MB** vs. 583.2 MB (**9.0x lower**).

![Before and after opening a 498.4 MB Pi session and /tree side by side](docs/media/before-after-session-open.gif)

### Scanning 61 sessions (675.5 MB) in `/resume`

`pi --resume --session-dir ./sessions-61` (60 synthetic sessions totaling 177.1 MB plus the 498.4 MB session): full list ready in **0.27 s** vs. 0.54 s (**2.0x faster**), peak memory **45.4 MB** vs. 151.7 MB (**3.3x lower**), steady-state memory **36.5 MB** vs. 40.6 MB.

![Before and after scanning 61 sessions totaling 675.5 MB in Pi /resume side by side](docs/media/before-after-resume.gif)

*Note: Numbers above are from the single recorded run shown in each GIF (multipliers are computed from the unrounded pane headers). Repeated 3-run medians across Apple M4 Max, M2 Max, and M1 are listed in the Standalone Binary table below.*

## Test System & Configuration

Primary recordings and single-machine tables below were measured on the same machine and isolated offline configuration:

| Parameter | Value |
| --- | --- |
| Primary machine / CPU | Apple M4 Max (16 cores: 12 performance + 4 efficiency, `arm64`) |
| Memory / OS | 128 GB unified memory · macOS 27.0.1 (`darwin-arm64`) |
| Standalone binaries | Upstream `earendil-works/pi` `v1.8.0` GitHub Release `darwin-arm64` binary (SHA-256 verified) vs. `patlux/pi` `darwin-arm64` standalone binary built via `./scripts/build-binaries.sh` (self-contained, pure JS; GitHub Releases build with Bun `1.4.4`) |
| Script runtimes | Node.js `v22.22.0` (100% pure JS — matches Nix & source installs); Bun `1.4.5` with `MIMALLOC_PURGE_DELAY=0` (pure JS and optional C99/pthreads `libpi_fast.dylib`) |
| Synthetic fixtures | Generated via `node bench/generate-fixtures.mjs --session-mb 500 --resume-sessions 60` (498.4 MB / 24,018-entry compacted session; 60-session / 177.1 MB `/resume` directory; 61-session / 675.5 MB PTY recording directory adds the 498.4 MB session; zero private data) |
| Recording setup | `86×22` PTY (`TERM=xterm-256color`, `COLORTERM=truecolor`), isolated `PI_CODING_AGENT_DIR` with offline dummy model config, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `MIMALLOC_PURGE_DELAY=0`, warmed binary and OS page cache before capture, rendered at 20 fps (1.0x real time) |
| Benchmark harness | [`bench/compare.mjs`](bench/README.md), median of 3 interleaved runs per workload with bit-for-bit SHA-256 output equivalence verification |

## Benchmarks (Upstream vs. `patlux/pi`)

Results are grouped by **what ships out of the box** (Standalone Binary and Node.js / Nix) versus **optional source runs under uncompiled Bun**.

Which release each part compares:

- **Sections 2 and 4** (Node.js `v22.22.0` and uncompiled Bun `1.4.5` on Apple M4 Max) were re-measured for this release: the fork at `v1.10.0` against upstream `v1.10.0` on an idle machine.
- **Sections 1 and 3** (Standalone Binary and 6-machine cross-platform) and the recordings above were measured with the `v1.8.0`-based fork against upstream `v1.8.0` and have not been repeated for `v1.10.0`.
- Upstream `v1.10.0` adopted scrollback frame preparation (`#12991`), Markdown inline-token reuse (`#12982`), and standalone non-ASCII fast paths (`#12990`), which substantially lowered upstream's own B3, B4, and B5 baselines. Layering O(viewport) prefix reuse, double-buffered frame arrays, sealed-prefix Markdown lexing, and single-pass ANSI/width/wrap paths on top keeps the fork **2.1x** (B3), **1.5x / 2.7x** (B4), and **7.6x** (B5) faster under Node.js (**2.1x**, **2.0x / 1.7x**, and **3.8x** under Bun).

### 1. Standalone Binary — What `install.sh` & GitHub Releases ship (100% Pure JS)

Self-contained `darwin-arm64` compiled binaries with `MIMALLOC_PURGE_DELAY=0` (set automatically by `install.sh`), no external shared libraries, median of 3 PTY runs:

| Machine | Workload | Upstream `v1.8.0` (Ready / Peak / Steady) | Fork `patlux/pi` (Ready / Peak / Steady) | Gain (Ready / Peak / Steady) |
| --- | --- | ---: | ---: | ---: |
| Apple M4 Max | Open 498.4 MB session (24,018 entries) | 397.2 ms / 1,115.3 MB / 580.4 MB | **281.6 ms / 71.3 MB / 59.2 MB** | **1.4x / 15.6x / 9.8x** |
| Apple M4 Max | `/resume` (61 sessions, 675.5 MB) | 502.8 ms / 152.3 MB / 50.7 MB | **266.3 ms / 44.9 MB / 35.8 MB** | **1.9x / 3.4x / -29%** |
| Apple M2 Max | Open 498.4 MB session (24,018 entries) | 468.9 ms / 1,091.2 MB / 581.4 MB | **352.6 ms / 70.7 MB / 63.3 MB** | **1.3x / 15.4x / 9.2x** |
| Apple M2 Max | `/resume` (61 sessions, 675.5 MB) | 617.5 ms / 149.6 MB / 41.5 MB | **305.3 ms / 44.4 MB / 32.9 MB** | **2.0x / 3.4x / -21%** |
| Apple M1 | Open 498.4 MB session (24,018 entries) | 541.9 ms / 1,123.2 MB / 585.3 MB | **392.1 ms / 70.6 MB / 62.3 MB** | **1.4x / 15.9x / 9.4x** |
| Apple M1 | `/resume` (61 sessions, 675.5 MB) | 701.4 ms / 153.3 MB / 41.6 MB | **339.2 ms / 44.8 MB / 33.7 MB** | **2.1x / 3.4x / -19%** |

*Note: For compiled Bun binaries, `pi --version` is nearly unchanged (`151.1 → 145.8 ms` on M4 Max) because `bun build --compile` initializes the bundled module graph up front. The 11x–18x `--version` fast-path (B9 below) applies to Node.js/Nix and uncompiled Bun CLI invocations.*

### 2. Node.js `v22.22.0` — What Nix & Source Builds ship (100% Pure JS)

Measured on Apple M4 Max via [`bench/compare.mjs`](bench/README.md) across all 12 deterministic workloads, the fork at `v1.10.0` against upstream `v1.10.0` (median of 3 interleaved runs; identical SHA-256 output on every workload):

| Workload | Metric | Upstream `v1.10.0` | Fork (`patlux/pi`) | Gain | Equiv. |
| --- | --- | ---: | ---: | ---: | :---: |
| **B1** Open 498.4 MB session (24,018 entries) | Open time | 411.8 ms | **116.9 ms** | **3.5x faster** | ✓ exact |
| **B1** Open 498.4 MB session | Peak / Post-GC RAM | 657 / 617 MB | **69 / 68 MB** | **9.5x / 9.1x lower** | ✓ exact |
| **B1** Open 498.4 MB session | JS heap (post-GC) | 508.8 MB | **20.6 MB** | **24.7x smaller** | ✓ exact |
| **B2** `/resume` (60 sessions, 177.1 MB) | List time | 270.1 ms | **28.0 ms** | **9.6x faster** | ✓ exact |
| **B3** TUI 10k-line chat × 60 streaming frames | Render time | 33.10 ms | **16.05 ms** | **2.1x faster** | ✓ exact |
| **B4** Streaming Markdown (12 sections × 120 deltas) | Render / CPU | 51.50 / 112.02 ms | **34.22 / 41.35 ms** | **1.5x / 2.7x** | ✓ exact |
| **B5** TUI ANSI, width, slice, and wrap hot paths | Loop time | 429.86 ms | **56.50 ms** | **7.6x faster** | ✓ exact |
| **B6** `/tree` open + 20 nav steps (24,018 entries) | Total time | 68.8 ms | **32.8 ms** | **2.1x faster** | ✓ exact |
| **B7** 25k-entry turn loop (100 turns + 500 footers) | Total time | 377.20 ms | **7.88 ms** | **47.9x faster** | ✓ exact |
| **B8** Cold startup + on-demand highlight grammars¹ | Startup / JS heap | 354.3 ms / 36.9 MB | **257.6 ms / 26.9 MB** | **-27.3% / -27.1%** | ✓ exact |
| **B9** Cold `cli.js --version` fast-path² | Median wall | 363.1 ms | **31.1 ms** | **11.7x faster** | ✓ exact |
| **B10** `parseStreamingJson` (2,000 prefixes) | Total time | 237.84 ms | **41.80 ms** | **5.7x faster** | ✓ exact |
| **B11** Streaming TS `highlight()` (200 snapshots) | Total time | 283.61 ms | **17.22 ms** | **16.5x faster** | ✓ exact |
| **B12** `fuzzyFilter` (5k paths) + `generateDiffString` | Total time | 36.23 ms | **25.48 ms** | **1.4x faster** | ✓ exact |

¹ **B8** calls `DefaultResourceLoader.reload()` and `loadAllHighlightLanguages()`. Upstream eagerly loads all 191 `highlight.js` grammars into RAM at startup; this fork enables all 191 grammars for synchronous on-demand loading and verifies identical output for both an eager (`typescript`) and a deferred (`yaml`) grammar.
² **B9** measures the `--version` fast-path before importing the agent graph (the bundled Node CLI `dist/bundle/cli.js` takes the same fast path); full startup savings are shown in **B8** and the Standalone Binary table above.

### 3. Cross-Platform & Low-Memory Verification (Node.js Pure JS)

Verified with identical SHA-256 hashes across macOS ARM64, Linux x86_64, and Linux ARM64 using 100% pure JavaScript (matching Nix and source installations). Measured with the `v1.8.0`-based fork against upstream `v1.8.0`:

| Hardware & OS (Node.js) | B1 Open 498 MB | B1 Post-GC RAM\* | B2 `/resume` 60s | B3 TUI 10k | B7 Turn Loop 25k |
| --- | ---: | ---: | ---: | ---: | ---: |
| Apple M4 Max (16c, 128 GB, macOS arm64, v22.22) | `436.0` → **121.6 ms** (3.6x) | `618` → **68 MB** (9.1x) | `290.5` → **29.8 ms** (9.7x) | `225.6` → **17.2 ms** (13.1x) | `352.7` → **7.05 ms** (50.0x) |
| Apple M2 Max (12c, 96 GB, macOS arm64, v24.13) | `400.6` → **128.0 ms** (3.1x) | `633` → **70 MB** (9.0x) | `192.6` → **32.6 ms** (5.9x) | `260.0` → **15.7 ms** (16.6x) | `388.2` → **6.09 ms** (63.7x) |
| Apple M1 (8c, 16 GB, macOS arm64, v24.13) | `469.6` → **155.3 ms** (3.0x) | `633` → **69 MB** (9.2x) | `221.2` → **35.5 ms** (6.2x) | `303.4` → **17.7 ms** (17.1x) | `482.7` → **5.75 ms** (84.0x) |
| AMD Ryzen 9 9955HX (16c, 31 GB, Linux x64, v24.21) | `512.7` → **126.3 ms** (4.1x) | `611` → **107 MB** (5.7x) | `306.6` → **50.6 ms** (6.1x) | `220.3` → **19.4 ms** (11.3x) | `415.4` → **11.0 ms** (37.9x) |
| ARM Neoverse-N1 (2c, 12 GB, Linux arm64, v22.23) | `1,288` → **391.8 ms** (3.3x) | `591` → **99 MB** (6.0x) | `1,107` → **113.4 ms** (9.8x) | `678.7` → **67.1 ms** (10.1x) | `1,398` → **39.8 ms** (35.1x) |
| AMD EPYC 7551 (2c, 959 MB RAM, Linux x64, v22.23)† | `9.15` → **9.11 s** (I/O-bound) | `589` → **88 MB** (6.7x) | `4,768` → **629.9 ms** (7.6x) | `3,199` → **408.6 ms** (7.8x) | `6,207` → **146.7 ms** (42.3x) |

\* **Post-GC RAM metric:** macOS reports physical footprint (`footprint(1)` `phys_footprint`); Linux reports `/proc/<pid>/status` `VmRSS`.
† **Low-memory OOM test (959 MB RAM Linux VM):** Under default Node.js heap settings, upstream `v1.8.0` crashes with `FATAL ERROR: JavaScript heap out of memory` at 470 MB while opening the 498.4 MB session, whereas `patlux/pi` completes cleanly at **84.4 MB RSS** (**20.7 MB** V8 heap). The table row above ran with `NODE_OPTIONS=--max-old-space-size=1536` (backed by swap) so upstream could finish; B1 open time on that VM is disk-I/O-bound because the 498.4 MB file exceeds free page cache.

### 4. Uncompiled Bun Source Runs & Optional Native C99 Scanner (`libpi_fast`)

None of the standard installation methods (Standalone Binary, Nix, or Node.js source build) require Bun or a C compiler. If you run Pi directly from source under uncompiled Bun (`MIMALLOC_PURGE_DELAY=0`), you get the pure-JS Bun speeds below — and you can optionally compile [`packages/coding-agent/native/pi_fast.c`](packages/coding-agent/native/pi_fast.c) (build command in [`bench/README.md`](bench/README.md)) so `bun:ffi` accelerates large session opens and batch `/resume` scans (falling back transparently to pure JS otherwise).

Measured on Apple M4 Max with Bun `1.4.5` (`MIMALLOC_PURGE_DELAY=0`) across all 12 workloads, the fork at `v1.10.0` against upstream `v1.10.0` (median of 3 interleaved runs; identical SHA-256 output on every workload):

| Workload | Metric | Upstream `v1.10.0` | Fork (`patlux/pi`) | Gain | Equiv. |
| --- | --- | ---: | ---: | ---: | :---: |
| **B1** Open 498.4 MB (Bun pure JS, `PI_DISABLE_NATIVE_FAST=1`) | Open / Peak / Post-GC | 178.5 ms / 960 / 570 MB | **111.1 ms / 45 / 35 MB** | **1.6x / 21.3x / 16.3x** | ✓ exact |
| **B1** Open 498.4 MB (Bun + optional `libpi_fast`) | Open time | 178.8 ms | **38.3 ms** | **4.7x faster (13.0 GB/s)** | ✓ exact |
| **B1** Open 498.4 MB (Bun + optional `libpi_fast`) | Peak / Post-GC RAM | 964 / 570 MB | **49 / 28 MB** | **19.7x / 20.4x lower** | ✓ exact |
| **B1** Open 498.4 MB (Bun + optional `libpi_fast`) | JS heap (post-GC) | 504.8 MB | **9.4 MB** | **53.7x smaller** | ✓ exact |
| **B2** `/resume` 60 sessions (Bun pure JS) | List time | 120.9 ms | **18.9 ms** | **6.4x faster** | ✓ exact |
| **B2** `/resume` 60 sessions (Bun + optional `libpi_fast`) | List time | 125.2 ms | **5.3 ms** | **23.6x faster** | ✓ exact |
| **B3** TUI 10k-line chat × 60 frames | Render time | 48.41 ms | **23.06 ms** | **2.1x faster** | ✓ exact |
| **B4** Streaming Markdown (12 sections × 120 deltas) | Render / CPU | 40.15 / 46.45 ms | **20.37 / 26.88 ms** | **2.0x / 1.7x** | ✓ exact |
| **B5** TUI ANSI, width, slice, and wrap hot paths | Loop time | 468.32 ms | **122.36 ms** | **3.8x faster** | ✓ exact |
| **B6** `/tree` open + 20 nav steps (24,018 entries) | Total time | 39.6 ms | **22.3 ms** | **1.8x faster** | ✓ exact |
| **B7** 25k-entry turn loop (100 turns + 500 footers) | Total time | 579.66 ms | **4.61 ms** | **125.7x faster** | ✓ exact |
| **B8** Cold startup + on-demand highlight grammars | Startup / Footprint | 244.7 ms / 42 MB | **144.7 ms / 31 MB** | **-40.9% / -26.2%** | ✓ exact |
| **B9** Cold `cli.js --version` fast-path | Median wall | 232.6 ms | **11.8 ms** | **19.8x faster** | ✓ exact |
| **B10** `parseStreamingJson` (2,000 prefixes) | Total time | 358.89 ms | **32.82 ms** | **10.9x faster** | ✓ exact |
| **B11** Streaming TS `highlight()` (200 snapshots) | Total time | 541.04 ms | **14.10 ms** | **38.4x faster** | ✓ exact |
| **B12** `fuzzyFilter` (5k paths) + `generateDiffString` | Total time | 43.48 ms | **28.84 ms** | **1.5x faster** | ✓ exact |

<details>
<summary>Cross-platform Bun + optional <code>libpi_fast</code> results (6 machines, <code>v1.8.0</code>) &amp; SHA-256 equivalence hashes (<code>v1.10.0</code>)</summary>

#### Cross-Platform Bun + optional `libpi_fast` (`v1.8.0`)

| Hardware & OS (Bun) | B1 Open 498 MB | B1 Post-GC RAM\* | B2 `/resume` 60s | B7 Turn Loop 25k | B9 `--version` | B11 Stream HL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Apple M4 Max (16c, 128 GB, macOS arm64, 1.4.5) | `181.7` → **37.6 ms** (4.8x) | `640` → **34 MB** | `98.4` → **4.5 ms** (21.9x) | `224.9` → **3.59 ms** (62.6x) | `213.5` → **12.1 ms** (17.7x) | `265.7` → **7.56 ms** (35.2x) |
| Apple M2 Max (12c, 96 GB, macOS arm64, 1.4.5) | `202.5` → **41.4 ms** (4.9x) | `635` → **31 MB** | `120.4` → **6.1 ms** (19.7x) | `237.4` → **3.83 ms** (62.0x) | `158.2` → **9.38 ms** (16.9x) | `311.1` → **10.1 ms** (30.8x) |
| Apple M1 (8c, 16 GB, macOS arm64, 1.4.5) | `241.6` → **54.0 ms** (4.5x) | `643` → **30 MB** | `133.0` → **8.1 ms** (16.4x) | `303.7` → **4.36 ms** (69.7x) | `173.2` → **11.7 ms** (14.8x) | `344.5` → **9.65 ms** (35.7x) |
| AMD Ryzen 9 9955HX (16c, 31 GB, Linux x64, 1.4.2) | `340.8` → **45.1 ms** (7.6x) | `684` → **62 MB** | `214.6` → **10.0 ms** (21.5x) | `258.5` → **8.41 ms** (30.7x) | `195.4` → **4.64 ms** (42.1x) | `468.9` → **16.1 ms** (29.1x) |
| ARM Neoverse-N1 (2c, 12 GB, Linux arm64, 1.3.13) | `780.5` → **135.0 ms** (5.8x) | `1,066` → **104 MB** | `331.4` → **22.5 ms** (14.7x) | `804.9` → **36.3 ms** (22.2x) | `480.2` → **23.3 ms** (20.6x) | `1,081` → **38.0 ms** (28.5x) |
| AMD EPYC 7551 (2c, 959 MB RAM, Linux x64, 1.3.13) | `24.4` → **9.0 s** (2.7x, I/O-bound) | `485` → **97 MB** | `2,445` → **104.8 ms** (23.3x) | `3,015` → **152.5 ms** (19.8x) | `2,404` → **90.6 ms** (26.5x) | `3,899` → **188.4 ms** (20.7x) |

\* macOS: `phys_footprint`; Linux: post-`munmap()` `VmRSS` (while scanning, Linux `VmHWM` transiently includes the read-only file-backed `mmap()` page cache). On the 959 MB RAM VM, B1 open time is disk-I/O-bound because the 498.4 MB session exceeds free page cache.

#### Verified SHA-256 Equivalence Hashes (Upstream `v1.10.0` === `patlux/pi`)

Identical across Node.js `v22.22.0` and Bun `1.4.5` (both pure JS and with `libpi_fast`). They match the `v1.8.0`/`v1.9.0` hashes on B1–B8 and B10–B12, with B9 updated for `1.10.0`.

| Workload | SHA-256 prefix (16 hex) |
| --- | --- |
| **B1** Open 498.4 MB session + active context + totals + cold rehydration + branch-back | `01e4e298402325ef` |
| **B2** `/resume` directory scan (60 sessions, 177.1 MB) | `44fdf106a47dcbda` |
| **B3** TUI 10k-line chat × 60 streaming frames (all emitted terminal bytes) | `9bd115f6e9d340d6` |
| **B4** Streaming Markdown (12 sections × 120 deltas) | `06c93bc413f5558c` |
| **B5** TUI ANSI, width, slice, and wrap hot paths | `3a3956bac9f82127` |
| **B6** `/tree` open + 20 navigation steps (24,018 entries) | `acc3411e6ebcb7c5` |
| **B7** 25k-entry active turn loop (100 turns + 500 footers) | `2d0f435f57ff6ad9` |
| **B8** Cold startup + on-demand highlight grammars (`typescript` + `yaml`) | `cfda3dbb64cb71e6` |
| **B9** Cold `cli.js --version` output | `e91dee3b412922e5` |
| **B10** `parseStreamingJson` (2,000 truncated prefixes) | `dc4de6efd7559f59` |
| **B11** Streaming TypeScript `highlight()` (200 snapshots) | `aa2f90472304bb4d` |
| **B12** `fuzzyFilter` (5k paths) + `generateDiffString` (25 diffs) | `3d79989942b1656b` |

</details>

Reproduce these numbers on your own machine with [`bench/compare.mjs`](bench/README.md).

## Installation & Updating

This fork is a drop-in replacement for upstream `pi`. It reads your existing `~/.pi` configuration, sessions, and extensions without migration.

### Standalone binary (macOS and Linux)

Downloads the release archive, verifies its `SHA256SUMS` entry, and installs a wrapper into `~/.local/bin/pi` (setting `MIMALLOC_PURGE_DELAY=0`):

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

### Updating

- **Standalone binary:** Re-run the `install.sh` command above (or download the latest archive from [GitHub Releases](https://github.com/patlux/pi/releases/latest)).
- **Nix profile:** Run `nix profile upgrade pi` (tracks `github:patlux/pi/stable`).
- **Update notifications:** To stay 100% compatible with upstream, Pi's built-in startup version check still queries `pi.dev` for upstream releases. To stay on this fork when an upstream release appears, update via `install.sh` or Nix rather than running `pi update` (or set `PI_SKIP_VERSION_CHECK=1` to disable startup checks).

## What is optimized

See [FORK.md](FORK.md) for the full technical breakdown and file-by-file inventory.

- Persisted pre-compaction payloads (base64 screenshots, large tool outputs, thinking blocks, custom entries, and old compaction summaries) stay on disk behind compact columnar typed-array stores (`CompactSpanStore` / `ColdRowStore`) and transparent flyweight lazy getters backed by exact UTF-8 byte spans. Active context stays in memory, and branching back or exporting rehydrates automatically without data loss.
- `SessionManager.list()` (`/resume`) scans session files with a per-worker reused 512 KiB `Buffer` scanner instead of decoding and JSON-parsing every historical tool payload, and fixes a `readline` line-splitting edge case on `U+2028`. Under uncompiled Bun, an optional C99/pthreads native scanner ([`pi_fast.c`](packages/coding-agent/native/pi_fast.c)) accelerates large session opens and batch `/resume` scans via `bun:ffi` with a 100%-identical pure-JS fallback.
- Unchanged scrollback lines cascade via `unchangedPrefixLines` metadata on top of upstream's `prepareFrame()` so `TuiMainScreen.doRender()` runs in O(viewport), reuses double-buffered frame arrays instead of reallocating full-history arrays each frame, and skips full-history Kitty scans. Streaming Markdown layers sealed-prefix top-level freezing and `WeakRef` code-line caching onto upstream's inline-token reuse; TUI width, truncation, wrapping, and `fuzzyFilter` use single-pass allocation-free fast paths.
- Streaming syntax highlighting uses incremental line checkpoints with cached theme formatters and zero-regex HTML rendering; `parseStreamingJson()` uses a zero-alloc state machine; `generateDiffString()` uses a fast Myers diff; `buildSessionProjection()`, `detectCacheMissReverse()`, `FooterComponent`, and `TreeSelectorComponent` avoid full-history walks.
- Startup fast-paths `--version` before importing the agent module graph, replaces `ajv` startup overhead with a zero-dependency theme validator, lazily wires Bun extension host modules via `Bun.plugin`, and loads all 191 `highlight.js` grammars, `lovely-mermaid`, `semver`, `export-html`, and `bug-report` on demand across Node, Bun, and standalone binaries. Where single grammar files can be resolved, the grammars are enabled before the first render, so resuming a session renders the chat once instead of twice.
- A session that was never compacted keeps only the newest 64 entries of its active branch hydrated; older tool results, images, and thinking blocks become disk-backed lazy entries, and tool rows render from the persisted message instead of holding a copy.
- An idle session releases memory in two steps, 15 seconds and two minutes after startup, a session switch, or a finished run: first the image and cold-entry read caches, then older active entries and the render caches of off-screen chat components, which rebuild on their next render. A working indicator hidden behind a dialog stops its 80 ms timer until the editor returns.

## Permissions & containerization

Just like upstream Pi, this fork does not include a built-in permission system for restricting filesystem, process, network, or credential access. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) if you want container or micro-VM isolation.

## Upstream & License

Pi is created by Mario Zechner and maintained by [Earendil Works](https://github.com/earendil-works/pi) ([pi.dev](https://pi.dev)).

- Upstream documentation: [pi.dev/docs/latest](https://pi.dev/docs/latest)
- Upstream repository: [earendil-works/pi](https://github.com/earendil-works/pi)
- Fork differences and rebase workflow: [FORK.md](FORK.md)
- License: [MIT](LICENSE)

### Forks and the Google AI Ultra plan sign-in

pi's Google AI Ultra plan sign-in uses a Google OAuth client that Google approved for pi only (`PI_GOOGLE_AI_ULTRA_CLIENT` in [`packages/coding-agent/src/core/client-identity.ts`](packages/coding-agent/src/core/client-identity.ts)). Forks and other apps built on pi's packages must register their own Google OAuth client and replace pi's. `@earendil-works/pi-ai` ships no client; see "OAuth Providers" in [`packages/ai/README.md`](packages/ai/README.md#oauth-providers).
