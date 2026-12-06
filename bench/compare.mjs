#!/usr/bin/env node

// Head-to-head comparison runner: upstream Pi vs. performance fork.
// Generates deterministic synthetic fixtures, runs each workload N times in
// isolated subprocesses, verifies identical SHA-256 output hashes on every
// workload, and prints a Markdown summary table.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_WORKLOADS } from "./run.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GEN_SCRIPT = path.join(__dirname, "generate-fixtures.mjs");
const RUN_SCRIPT = path.join(__dirname, "run.mjs");

function parseArgs(argv) {
	const opts = {
		baseline: "",
		candidate: path.resolve(__dirname, ".."),
		fixturesDir: path.resolve(__dirname, "..", ".bench-fixtures"),
		sessionMb: 500,
		resumeSessions: 60,
		runs: 3,
		runtime: "node",
		mimallocPurgeZero: false,
		workloads: [],
		json: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--baseline" && argv[i + 1]) opts.baseline = path.resolve(argv[++i]);
		else if (arg === "--candidate" && argv[i + 1]) opts.candidate = path.resolve(argv[++i]);
		else if (arg === "--fixtures-dir" && argv[i + 1]) opts.fixturesDir = path.resolve(argv[++i]);
		else if (arg === "--session-mb" && argv[i + 1]) opts.sessionMb = Number(argv[++i]);
		else if (arg === "--resume-sessions" && argv[i + 1]) opts.resumeSessions = Number(argv[++i]);
		else if (arg === "--runs" && argv[i + 1]) opts.runs = Number(argv[++i]);
		else if (arg === "--runtime" && argv[i + 1]) opts.runtime = argv[++i];
		else if (arg === "--mimalloc-purge-zero") opts.mimallocPurgeZero = true;
		else if (arg === "--json") opts.json = true;
		else if (arg === "--workload" && argv[i + 1]) opts.workloads.push(argv[++i]);
	}
	if (!opts.baseline) {
		console.error(
			"Usage: node bench/compare.mjs --baseline <upstream-pi-dir> [--candidate <fork-dir>] [--runtime node|bun] [--runs 3] [--session-mb 500] [--mimalloc-purge-zero] [--json]",
		);
		process.exit(1);
	}
	return opts;
}

function median(values) {
	const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
	if (nums.length === 0) return null;
	const mid = Math.floor(nums.length / 2);
	return nums.length % 2 === 1 ? nums[mid] : +((nums[mid - 1] + nums[mid]) / 2).toFixed(2);
}

function aggregateRuns(runsList) {
	const first = runsList[0];
	const out = { workload: first.workload, eqHash: first.eqHash };
	for (const run of runsList) {
		if (run.eqHash !== first.eqHash) {
			throw new Error(`Non-deterministic eqHash within runs for ${first.workload}: ${first.eqHash} vs ${run.eqHash}`);
		}
	}
	for (const key of Object.keys(first)) {
		if (key === "workload" || key === "eqHash") continue;
		out[key] = median(runsList.map((r) => r[key]));
	}
	return out;
}

function runSuite(runtimeBin, targetRoot, manifestPath, workloads, extraEnv) {
	const raw = execFileSync(runtimeBin, [RUN_SCRIPT, targetRoot, manifestPath, ...workloads], {
		env: { ...process.env, ...extraEnv },
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	return JSON.parse(raw);
}

function ratioStr(base, cand) {
	if (typeof base !== "number" || typeof cand !== "number" || cand <= 0) return "—";
	const r = base / cand;
	if (r >= 1.95) return `**${r.toFixed(1)}×**`;
	const pct = ((cand - base) / base) * 100;
	return `**${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%**`;
}

const opts = parseArgs(process.argv.slice(2));
const runtimeBin = opts.runtime === "bun" ? "bun" : process.execPath;
const runtimeVersion = execFileSync(runtimeBin, ["--version"], { encoding: "utf8" }).trim();
const workloads = opts.workloads.length > 0 ? opts.workloads : ALL_WORKLOADS;

// 1. Generate deterministic synthetic fixtures (reused if already present).
const manifestRaw = execFileSync(
	process.execPath,
	[
		GEN_SCRIPT,
		"--out",
		opts.fixturesDir,
		"--session-mb",
		String(opts.sessionMb),
		"--resume-sessions",
		String(opts.resumeSessions),
	],
	{ encoding: "utf8" },
);
const manifest = JSON.parse(manifestRaw);
const manifestPath = path.join(opts.fixturesDir, `manifest-${opts.sessionMb}mb-${opts.resumeSessions}.json`);

const extraEnv = opts.mimallocPurgeZero ? { MIMALLOC_PURGE_DELAY: "0" } : {};

// 2. Run interleaved rounds so thermal/OS drift affects baseline and candidate equally.
const baseBuckets = Object.fromEntries(workloads.map((w) => [w, []]));
const candBuckets = Object.fromEntries(workloads.map((w) => [w, []]));

for (let r = 0; r < opts.runs; r++) {
	const baseRun = runSuite(runtimeBin, opts.baseline, manifestPath, workloads, extraEnv);
	const candRun = runSuite(runtimeBin, opts.candidate, manifestPath, workloads, extraEnv);
	for (const w of workloads) {
		baseBuckets[w].push(baseRun[w]);
		candBuckets[w].push(candRun[w]);
	}
}

const summary = {};
for (const w of workloads) {
	const base = aggregateRuns(baseBuckets[w]);
	const cand = aggregateRuns(candBuckets[w]);
	if (base.eqHash !== cand.eqHash) {
		throw new Error(
			`EQUIVALENCE MISMATCH on ${w}: baseline=${base.eqHash} vs candidate=${cand.eqHash}`,
		);
	}
	summary[w] = { baseline: base, candidate: cand, eqHash: cand.eqHash };
}

if (opts.json) {
	console.log(
		JSON.stringify(
			{
				environment: {
					platform: `${process.platform}-${process.arch}`,
					cpus: os.cpus()[0]?.model ?? "unknown",
					runtime: `${opts.runtime} ${runtimeVersion}`,
					mimallocPurgeZero: opts.mimallocPurgeZero,
					runs: opts.runs,
				},
				fixtures: manifest,
				results: summary,
			},
			null,
			2,
		),
	);
	process.exit(0);
}

const pickPeak = (m) => (m.peakMb ?? m.rssMb);
const pickMem = (m) => (m.physMb ?? m.rssMb);

console.log(`### Benchmark Results (${opts.runtime} ${runtimeVersion}, ${process.platform}-${process.arch}, median of ${opts.runs} runs)\n`);
console.log(
	`- Synthetic giant session: **${manifest.giantMb} MB** (${manifest.giantEntries.toLocaleString("en-US")} entries, pre-compaction screenshots & tool outputs)`,
);
console.log(`- Synthetic \`/resume\` directory: **${manifest.resumeSessions} sessions** (${manifest.resumeMb} MB total)\n`);
console.log("| Workload | Metric | Upstream v1.8.0 | Fork (`patlux/pi`) | Improvement | SHA-256 Eq |");
console.log("| --- | --- | ---: | ---: | ---: | :---: |");

const rows = [
	summary.B1_session_open_giant && [
		`**B1** Open ${manifest.giantMb} MB session`,
		"Open time",
		`${summary.B1_session_open_giant.baseline.openMs} ms`,
		`**${summary.B1_session_open_giant.candidate.openMs} ms**`,
		ratioStr(summary.B1_session_open_giant.baseline.openMs, summary.B1_session_open_giant.candidate.openMs),
		`\`${summary.B1_session_open_giant.eqHash}\``,
	],
	summary.B1_session_open_giant && [
		`**B1** Open ${manifest.giantMb} MB session`,
		"Peak memory",
		`${pickPeak(summary.B1_session_open_giant.baseline)} MB`,
		`**${pickPeak(summary.B1_session_open_giant.candidate)} MB**`,
		ratioStr(pickPeak(summary.B1_session_open_giant.baseline), pickPeak(summary.B1_session_open_giant.candidate)),
		`\`${summary.B1_session_open_giant.eqHash}\``,
	],
	summary.B1_session_open_giant && [
		`**B1** Open ${manifest.giantMb} MB session`,
		"Post-GC footprint",
		`${pickMem(summary.B1_session_open_giant.baseline)} MB`,
		`**${pickMem(summary.B1_session_open_giant.candidate)} MB**`,
		ratioStr(pickMem(summary.B1_session_open_giant.baseline), pickMem(summary.B1_session_open_giant.candidate)),
		`\`${summary.B1_session_open_giant.eqHash}\``,
	],
	summary.B2_resume_session_list && [
		`**B2** \`/resume\` (${manifest.resumeSessions} sessions, ${manifest.resumeMb} MB)`,
		"List time",
		`${summary.B2_resume_session_list.baseline.totalMs} ms`,
		`**${summary.B2_resume_session_list.candidate.totalMs} ms**`,
		ratioStr(summary.B2_resume_session_list.baseline.totalMs, summary.B2_resume_session_list.candidate.totalMs),
		`\`${summary.B2_resume_session_list.eqHash}\``,
	],
	summary.B3_tui_main_screen_10k && [
		"**B3** TUI 10k-line chat × 60 frames",
		"Render time",
		`${summary.B3_tui_main_screen_10k.baseline.totalMs} ms`,
		`**${summary.B3_tui_main_screen_10k.candidate.totalMs} ms**`,
		ratioStr(summary.B3_tui_main_screen_10k.baseline.totalMs, summary.B3_tui_main_screen_10k.candidate.totalMs),
		`\`${summary.B3_tui_main_screen_10k.eqHash}\``,
	],
	summary.B4_markdown_stream_long && [
		"**B4** Streaming Markdown (120 deltas)",
		"Render time",
		`${summary.B4_markdown_stream_long.baseline.totalMs} ms`,
		`**${summary.B4_markdown_stream_long.candidate.totalMs} ms**`,
		ratioStr(summary.B4_markdown_stream_long.baseline.totalMs, summary.B4_markdown_stream_long.candidate.totalMs),
		`\`${summary.B4_markdown_stream_long.eqHash}\``,
	],
	summary.B5_tui_utils_hotpath && [
		"**B5** TUI ANSI/width/wrap hot paths",
		"Loop time",
		`${summary.B5_tui_utils_hotpath.baseline.totalMs} ms`,
		`**${summary.B5_tui_utils_hotpath.candidate.totalMs} ms**`,
		ratioStr(summary.B5_tui_utils_hotpath.baseline.totalMs, summary.B5_tui_utils_hotpath.candidate.totalMs),
		`\`${summary.B5_tui_utils_hotpath.eqHash}\``,
	],
	summary.B6_tree_selector_25k && [
		"**B6** `/tree` open + 20 nav steps (25k entries)",
		"Total time",
		`${summary.B6_tree_selector_25k.baseline.totalMs} ms`,
		`**${summary.B6_tree_selector_25k.candidate.totalMs} ms**`,
		ratioStr(summary.B6_tree_selector_25k.baseline.totalMs, summary.B6_tree_selector_25k.candidate.totalMs),
		`\`${summary.B6_tree_selector_25k.eqHash}\``,
	],
	summary.B7_turn_loop_25k && [
		"**B7** 25k-entry turn loop (×100 + 500 footers)",
		"Total time",
		`${summary.B7_turn_loop_25k.baseline.totalMs} ms`,
		`**${summary.B7_turn_loop_25k.candidate.totalMs} ms**`,
		ratioStr(summary.B7_turn_loop_25k.baseline.totalMs, summary.B7_turn_loop_25k.candidate.totalMs),
		`\`${summary.B7_turn_loop_25k.eqHash}\``,
	],
	summary.B8_startup_and_highlight && [
		"**B8** Idle startup + `loadAllHighlightLanguages()`",
		"Startup time",
		`${summary.B8_startup_and_highlight.baseline.startupMs} ms`,
		`**${summary.B8_startup_and_highlight.candidate.startupMs} ms**`,
		ratioStr(summary.B8_startup_and_highlight.baseline.startupMs, summary.B8_startup_and_highlight.candidate.startupMs),
		`\`${summary.B8_startup_and_highlight.eqHash}\``,
	],
	summary.B8_startup_and_highlight && [
		"**B8** Idle startup + `loadAllHighlightLanguages()`",
		"Footprint",
		`${pickMem(summary.B8_startup_and_highlight.baseline)} MB`,
		`**${pickMem(summary.B8_startup_and_highlight.candidate)} MB**`,
		ratioStr(pickMem(summary.B8_startup_and_highlight.baseline), pickMem(summary.B8_startup_and_highlight.candidate)),
		`\`${summary.B8_startup_and_highlight.eqHash}\``,
	],
].filter(Boolean);

for (const row of rows) {
	console.log(`| ${row.join(" | ")} |`);
}
