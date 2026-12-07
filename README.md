# Pi (Performance Fork)

> **Community fork of [earendil-works/pi](https://github.com/earendil-works/pi) based on `v1.8.0`.**
> Focused strictly on lower memory usage and faster long-chat performance, with 100% behavioral compatibility for existing `~/.pi` sessions, settings, and extensions.

All optimizations are verified with cryptographic SHA-256 output equivalence checks against upstream `v1.8.0` and the full upstream test suites (`packages/tui`, `packages/coding-agent`, and `test:scripts`). Every patch is kept clean and isolated so upstream can adopt any part of it directly.

## Before / After (1.0x Real-Time PTY Captures)

Both GIFs below are rendered side by side from real 1.0x PTY captures (similar to `asciinema`/`agg`, with no simulated typing or artificial delays). Each pane runs the actual `darwin-arm64` standalone binary on identical synthetic fixtures, and the memory bar and sparkline plot live macOS kernel physical memory footprint (`proc_pid_rusage` `ri_phys_footprint` / `ri_lifetime_max_phys_footprint`) sampled every 20 ms.

### Opening a 498.4 MB session (24,018 entries) + `/tree`

`pi --session giant-session-500mb.jsonl`: TUI ready in **0.30 s** vs. 0.41 s (**1.4x faster**), peak memory **91 MB** vs. 1,091 MB (**12.0x lower**), steady-state memory **79 MB** vs. 581 MB (**7.3x lower**).

![Before and after opening a 498.4 MB Pi session and /tree side by side](docs/media/before-after-session-open.gif)

### Scanning 61 sessions (675.5 MB) in `/resume`

`pi --resume --session-dir ./sessions-61` (60 synthetic sessions totaling 177.1 MB plus the 498.4 MB session): full list ready in **0.27 s** vs. 0.52 s (**1.9x faster**), peak memory **71 MB** vs. 151 MB (**2.1x lower**), steady-state memory **38 MB** vs. 42 MB.

![Before and after scanning 61 sessions totaling 675.5 MB in Pi /resume side by side](docs/media/before-after-resume.gif)

## Test System & Configuration

All recordings and benchmark tables below were measured on the same machine and isolated offline configuration:

| Parameter | Value |
| --- | --- |
| Machine / CPU | Apple M4 Max (16 cores: 12 performance + 4 efficiency, `arm64`) |
| Memory | 128 GB unified memory |
| OS | macOS 27.0.1 (`26A434`, `darwin-arm64`) |
| Standalone binaries | Upstream `earendil-works/pi` `v1.8.0` GitHub Release `darwin-arm64` binary (SHA-256 verified) vs. `patlux/pi` `darwin-arm64` standalone binary built from `main` via `./scripts/build-binaries.sh` |
| Script runtimes | Node.js `v22.22.0`; Bun `1.4.5` with `MIMALLOC_PURGE_DELAY=0` |
| Synthetic fixtures | Generated via `node bench/generate-fixtures.mjs --session-mb 500 --resume-sessions 60` (498.4 MB / 24,018-entry compacted session; 60-session / 177.1 MB `/resume` directory; 61-session / 675.5 MB recording directory adds the 498.4 MB session; zero private data) |
| Recording setup | `86×22` PTY (`TERM=xterm-256color`, `COLORTERM=truecolor`), isolated `PI_CODING_AGENT_DIR` with offline dummy model config, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `MIMALLOC_PURGE_DELAY=0`, warmed binary and OS page cache before capture, rendered at 20 fps (1.0x real time) |
| Benchmark harness | [`bench/compare.mjs`](bench/README.md), median of 3 interleaved runs per workload with SHA-256 equivalence verification |

## Benchmarks (Upstream `v1.8.0` vs. `patlux/pi`)

Measured on the system above using [`bench/compare.mjs`](bench/README.md) (median of 3 interleaved runs per workload; 498.4 MB compacted session with 24,018 entries and 60-session `/resume` directory totaling 177.1 MB):

### Node.js `v22.22.0`

| Workload | Metric | Upstream `v1.8.0` | Fork (`patlux/pi`) | Gain | SHA-256 Eq |
| --- | --- | ---: | ---: | ---: | :---: |
| Open 498.4 MB session (24,018 entries) | Open time | 631.6 ms | **160.7 ms** | **3.9x faster** | `01e4e298402325ef` |
| Open 498.4 MB session | Peak memory | 653 MB | **76 MB** | **8.6x lower** | `01e4e298402325ef` |
| Open 498.4 MB session | JS heap (post-GC) | 508.8 MB | **24.7 MB** | **20.6x smaller** | `01e4e298402325ef` |
| `/resume` (60 sessions, 177.1 MB) | List time | 285.1 ms | **34.4 ms** | **8.3x faster** | `44fdf106a47dcbda` |
| TUI 10k-line chat x 60 streaming frames | Render time | 221.67 ms | **18.65 ms** | **11.9x faster** | `9bd115f6e9d340d6` |
| Streaming Markdown (12 sections x 120 deltas) | Render / CPU | 67.62 / 148.31 ms | **39.16 / 58.84 ms** | **1.7x / 2.5x** | `06c93bc413f5558c` |
| TUI ANSI, width, slice, and wrap hot paths | Loop time | 972.19 ms | **138.26 ms** | **7.0x faster** | `3a3956bac9f82127` |
| `/tree` open + 20 nav steps (24k entries) | Total time | 75.7 ms | **46.2 ms** | **1.6x faster** | `acc3411e6ebcb7c5` |
| 25k-entry turn loop (100 turns + 500 footers) | Total time | 363.39 ms | **47.10 ms** | **7.7x faster** | `2d0f435f57ff6ad9` |
| Cold startup + `loadAllHighlightLanguages()` | Startup / JS heap | 348.3 ms / 36.5 MB | **297.9 ms / 30.7 MB** | **-14.5% / -15.9%** | `cfda3dbb64cb71e6` |

### Bun `1.4.5` (`MIMALLOC_PURGE_DELAY=0`) & Standalone Binary

| Workload | Metric | Upstream `v1.8.0` | Fork (`patlux/pi`) | Gain | SHA-256 Eq |
| --- | --- | ---: | ---: | ---: | :---: |
| Open 498.4 MB session (Bun runtime) | Open time | 184.7 ms | **86.1 ms** | **2.1x faster (5.8 GB/s)** | `01e4e298402325ef` |
| Open 498.4 MB session (Bun runtime) | Peak memory | 1,005 MB | **52 MB** | **19.3x lower** | `01e4e298402325ef` |
| Open 498.4 MB session (Bun runtime) | Post-GC footprint | 633 MB | **40 MB** | **15.8x lower** | `01e4e298402325ef` |
| `/resume` (60 sessions, Bun runtime) | List time | 101.0 ms | **29.0 ms** | **3.5x faster** | `44fdf106a47dcbda` |
| TUI 10k-line chat x 60 frames (Bun runtime) | Render time | 172.37 ms | **18.31 ms** | **9.4x faster** | `9bd115f6e9d340d6` |
| Cold startup + `loadAllHighlightLanguages()` (Bun) | Startup / Footprint | 235.2 ms / 47 MB | **183.0 ms / 39 MB** | **-22.2% / -17.0%** | `cfda3dbb64cb71e6` |
| Standalone binary RPC open (498.4 MB session) | Ready / Peak RAM | 1,212.2 ms / 1,150.5 MB | **739.8 ms / 89.8 MB** | **1.6x / 12.8x lower** | verified |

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

- Persisted pre-compaction payloads (base64 screenshots, large tool outputs, thinking blocks, custom entries, and old compaction summaries) stay on disk behind transparent enumerable lazy getters backed by exact UTF-8 byte spans and a 4 MiB streaming scanner. Active context stays in memory, and branching back or exporting rehydrates automatically without data loss.
- `SessionManager.list()` (`/resume`) scans session files with a 512 KiB `Buffer` scanner instead of decoding and JSON-parsing every historical tool payload, and fixes a `readline` line-splitting edge case on `U+2028`.
- Unchanged scrollback lines cascade via `unchangedPrefixLines` metadata so `TuiMainScreen.doRender()` runs in O(viewport) with in-place `previousLines` updates and skips full-history Kitty scans. Streaming Markdown freezes completed top-level blocks instead of re-lexing from byte 0 on every token, and TUI width, truncation, and wrapping hot paths use single-pass zero-alloc fast paths.
- `buildSessionProjection()`, `detectCacheMissReverse()`, `FooterComponent`, and `TreeSelectorComponent` avoid repeated full-history walks. All 191 `highlight.js` grammars, `lovely-mermaid`, `export-html`, and `bug-report` load on demand across unbundled Node/Bun, bundled Node, and standalone binaries.

## Permissions & containerization

Just like upstream Pi, this fork does not include a built-in permission system for restricting filesystem, process, network, or credential access. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) if you want container or micro-VM isolation.

## Upstream & License

Pi is created by Mario Zechner and maintained by [Earendil Works](https://github.com/earendil-works/pi) ([pi.dev](https://pi.dev)).

- Upstream documentation: [pi.dev/docs/latest](https://pi.dev/docs/latest)
- Upstream repository: [earendil-works/pi](https://github.com/earendil-works/pi)
- Fork differences and rebase workflow: [FORK.md](FORK.md)
- License: [MIT](LICENSE)
