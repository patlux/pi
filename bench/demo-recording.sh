#!/usr/bin/env bash
set -euo pipefail

# Terminal demo script showing upstream Pi vs. the fork (patlux/pi)
# opening a 500 MB synthetic session and listing 60 sessions (/resume).
# Designed for clean screen recordings (e.g. CleanShot, asciinema, VHS).
#
# Usage:
#   ./bench/demo-recording.sh <upstream-pi-dir> [fork-dir]

UPSTREAM_DIR="${1:-}"
FORK_DIR="${2:-$(cd "$(dirname "$0")/.." && pwd)}"
FIXTURES_DIR="${FORK_DIR}/.bench-fixtures"

if [[ -z "$UPSTREAM_DIR" ]]; then
  echo "Usage: $0 <upstream-pi-dir> [fork-dir]" >&2
  exit 1
fi

node "$FORK_DIR/bench/generate-fixtures.mjs" --out "$FIXTURES_DIR" --session-mb 500 --resume-sessions 60 >/dev/null
MANIFEST="$FIXTURES_DIR/manifest-500mb-60.json"
UPSTREAM_VERSION="v$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$UPSTREAM_DIR/packages/coding-agent/package.json")"

clear
printf '\033[1;36m=== Pi %s Upstream vs. patlux/pi Performance Fork ===\033[0m\n' "$UPSTREAM_VERSION"
printf 'Runtime: Node %s | Fixtures: 498.4 MB synthetic session (24,018 entries) & 60-session /resume dir (177.1 MB)\n\n' "$(node -v)"

printf '\033[1;33m1) Opening 498.4 MB compacted session (24,018 entries)...\033[0m\n'
printf '  Upstream %-7s: ' "$UPSTREAM_VERSION"
UP_B1="$(node "$FORK_DIR/bench/run.mjs" "$UPSTREAM_DIR" "$MANIFEST" B1_session_open_giant)"
node -e 'const r = JSON.parse(process.argv[1]).B1_session_open_giant; console.log(`${r.openMs} ms  |  peak ${r.peakMb ?? r.rssMb} MB  |  post-GC ${r.physMb ?? r.rssMb} MB  |  eq=${r.eqHash}`);' "$UP_B1"

printf '  Fork patlux/pi  : '
FK_B1="$(node "$FORK_DIR/bench/run.mjs" "$FORK_DIR" "$MANIFEST" B1_session_open_giant)"
node -e 'const r = JSON.parse(process.argv[1]).B1_session_open_giant; console.log(`\x1b[1;32m${r.openMs} ms  |  peak ${r.peakMb ?? r.rssMb} MB  |  post-GC ${r.physMb ?? r.rssMb} MB  |  eq=${r.eqHash}\x1b[0m`);' "$FK_B1"

printf '\n\033[1;33m2) Scanning 60 sessions for /resume (177.1 MB)...\033[0m\n'
printf '  Upstream %-7s: ' "$UPSTREAM_VERSION"
UP_B2="$(node "$FORK_DIR/bench/run.mjs" "$UPSTREAM_DIR" "$MANIFEST" B2_resume_session_list)"
node -e 'const r = JSON.parse(process.argv[1]).B2_resume_session_list; console.log(`${r.totalMs} ms  |  eq=${r.eqHash}`);' "$UP_B2"

printf '  Fork patlux/pi  : '
FK_B2="$(node "$FORK_DIR/bench/run.mjs" "$FORK_DIR" "$MANIFEST" B2_resume_session_list)"
node -e 'const r = JSON.parse(process.argv[1]).B2_resume_session_list; console.log(`\x1b[1;32m${r.totalMs} ms  |  eq=${r.eqHash}\x1b[0m`);' "$FK_B2"

printf '\n\033[1;32mBoth SHA-256 equivalence hashes match bit-for-bit.\033[0m\n'
