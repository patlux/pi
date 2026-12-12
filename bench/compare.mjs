#!/usr/bin/env node

// Head-to-head comparison runner: upstream Pi vs. performance fork.
// Generates deterministic synthetic fixtures, runs each workload N times in
// isolated subprocesses, verifies identical SHA-256 output hashes on every
// workload, evaluates optional two-tier validation gates, and prints a
// Markdown summary table (or machine-readable JSON).

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateGates } from "./gates.mjs";
import { ALL_WORKLOADS } from "./run.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GEN_SCRIPT = path.join(__dirname, "generate-fixtures.mjs");
const RUN_SCRIPT = path.join(__dirname, "run.mjs");
const DEFAULT_BUDGETS_PATH = path.join(__dirname, "budgets.json");

function parseArgs(argv) {
	const defaultRuntime = process.versions.bun ? "bun" : "node";
	const opts = {
		baseline: "",
		candidate: path.resolve(__dirname, ".."),
		fixturesDir: path.resolve(__dirname, "..", ".bench-fixtures"),
		sessionMb: 500,
		uncompactedMb: 120,
		resumeSessions: 60,
		skills: 100,
		runs: 3,
		runtime: defaultRuntime,
		mimallocPurgeZero: false,
		disableNativeFast: false,
		requireNative: false,
		workloads: [],
		json: false,
		jsonOut: "",
		budgetsPath: DEFAULT_BUDGETS_PATH,
		checkTier: "none",
		against: "",
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--baseline" && argv[i + 1]) opts.baseline = path.resolve(argv[++i]);
		else if (arg === "--candidate" && argv[i + 1]) opts.candidate = path.resolve(argv[++i]);
		else if (arg === "--fixtures-dir" && argv[i + 1]) opts.fixturesDir = path.resolve(argv[++i]);
		else if (arg === "--session-mb" && argv[i + 1]) opts.sessionMb = Number(argv[++i]);
		else if (arg === "--uncompacted-mb" && argv[i + 1]) opts.uncompactedMb = Number(argv[++i]);
		else if (arg === "--resume-sessions" && argv[i + 1]) opts.resumeSessions = Number(argv[++i]);
		else if (arg === "--skills" && argv[i + 1]) opts.skills = Number(argv[++i]);
		else if (arg === "--runs" && argv[i + 1]) opts.runs = Number(argv[++i]);
		else if (arg === "--runtime" && argv[i + 1]) opts.runtime = argv[++i];
		else if (arg === "--mimalloc-purge-zero") opts.mimallocPurgeZero = true;
		else if (arg === "--disable-native-fast") opts.disableNativeFast = true;
		else if (arg === "--require-native") opts.requireNative = true;
		else if (arg === "--json") opts.json = true;
		else if (arg === "--json-out" && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
		else if (arg === "--budgets" && argv[i + 1]) opts.budgetsPath = path.resolve(argv[++i]);
		else if (arg === "--check-tier" && argv[i + 1]) opts.checkTier = argv[++i];
		else if (arg === "--against" && argv[i + 1]) opts.against = path.resolve(argv[++i]);
		else if (arg === "--workload" && argv[i + 1]) opts.workloads.push(argv[++i]);
	}
	if (!opts.baseline) {
		console.error(
			"Usage: node bench/compare.mjs --baseline <upstream-pi-dir> [--candidate <fork-dir>] [--runtime node|bun] [--runs 3] [--session-mb 500] [--uncompacted-mb 120] [--resume-sessions 60] [--skills 100] [--mimalloc-purge-zero] [--disable-native-fast] [--require-native] [--check-tier none|structural|all] [--against <snapshot.json>] [--json] [--json-out <file>]",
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
	const spreadPct = {};
	for (const run of runsList) {
		if (run.eqHash !== first.eqHash) {
			throw new Error(`Non-deterministic eqHash within runs for ${first.workload}: ${first.eqHash} vs ${run.eqHash}`);
		}
	}
	for (const key of Object.keys(first)) {
		if (key === "workload" || key === "eqHash") continue;
		const sample = first[key];
		if (typeof sample === "number") {
			const nums = runsList.map((r) => r[key]).filter((v) => typeof v === "number" && Number.isFinite(v));
			const med = median(nums);
			out[key] = med;
			if (nums.length >= 2 && med && med > 0) {
				const min = Math.min(...nums);
				const max = Math.max(...nums);
				spreadPct[key] = +(((max - min) / med) * 100).toFixed(1);
			}
		} else if (typeof sample === "boolean") {
			out[key] = runsList.every((r) => r[key] === true);
		} else {
			out[key] = sample;
		}
	}
	return { aggregated: out, spreadPct };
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
const runtimeBin = opts.runtime === "bun" ? (process.versions.bun ? process.execPath : "bun") : process.versions.bun ? "node" : process.execPath;
const runtimeVersion = execFileSync(runtimeBin, ["--version"], { encoding: "utf8" }).trim();
const workloads = opts.workloads.length > 0 ? opts.workloads : ALL_WORKLOADS;

// The baseline checkout names the upstream release it was built from.
const baselineVersion = JSON.parse(
	fs.readFileSync(path.join(opts.baseline, "packages", "coding-agent", "package.json"), "utf8"),
).version;

// 1. Generate deterministic synthetic fixtures (reused if already present).
const manifestRaw = execFileSync(
	process.execPath,
	[
		GEN_SCRIPT,
		"--out",
		opts.fixturesDir,
		"--session-mb",
		String(opts.sessionMb),
		"--uncompacted-mb",
		String(opts.uncompactedMb),
		"--resume-sessions",
		String(opts.resumeSessions),
		"--skills",
		String(opts.skills),
	],
	{ encoding: "utf8" },
);
const manifest = JSON.parse(manifestRaw);
const manifestPath =
	manifest.manifestPath ??
	path.join(opts.fixturesDir, `manifest-${opts.sessionMb}mb-${opts.uncompactedMb}mb-${opts.resumeSessions}-${opts.skills}.json`);

const extraEnv = {
	...(opts.mimallocPurgeZero ? { MIMALLOC_PURGE_DELAY: "0" } : {}),
	...(opts.disableNativeFast ? { PI_DISABLE_NATIVE_FAST: "1" } : {}),
};

const cpuCount = Math.max(1, os.cpus().length);
const loadBefore = os.loadavg()[0];

// 2. Interleave baseline and candidate per workload so host load affects both equally.
const baseBuckets = Object.fromEntries(workloads.map((w) => [w, []]));
const candBuckets = Object.fromEntries(workloads.map((w) => [w, []]));

for (const w of workloads) {
	for (let r = 0; r < opts.runs; r++) {
		const baseRun = runSuite(runtimeBin, opts.baseline, manifestPath, [w], extraEnv);
		const candRun = runSuite(runtimeBin, opts.candidate, manifestPath, [w], extraEnv);
		baseBuckets[w].push(baseRun[w]);
		candBuckets[w].push(candRun[w]);
	}
}

const loadAfter = os.loadavg()[0];
const loadAvgRatio = +(Math.max(loadBefore, loadAfter) / cpuCount).toFixed(2);

const summary = {};
for (const w of workloads) {
	const base = aggregateRuns(baseBuckets[w]);
	const cand = aggregateRuns(candBuckets[w]);
	if (base.aggregated.eqHash !== cand.aggregated.eqHash) {
		throw new Error(
			`EQUIVALENCE MISMATCH on ${w}: baseline=${base.aggregated.eqHash} vs candidate=${cand.aggregated.eqHash}`,
		);
	}
	const combinedSpread = {};
	for (const k of new Set([...Object.keys(base.spreadPct), ...Object.keys(cand.spreadPct)])) {
		combinedSpread[k] = Math.max(base.spreadPct[k] ?? 0, cand.spreadPct[k] ?? 0);
	}
	summary[w] = {
		baseline: base.aggregated,
		candidate: cand.aggregated,
		eqHash: cand.aggregated.eqHash,
		spreadPct: combinedSpread,
	};
}

const nativeActive = Boolean(
	summary.B1_session_open_giant?.candidate?.nativeActive ||
		summary.B2_resume_session_list?.candidate?.nativeActive ||
		summary.B13_uncompacted_active_session?.candidate?.nativeActive,
);

const environment = {
	platform: `${process.platform}-${process.arch}`,
	cpus: os.cpus()[0]?.model ?? "unknown",
	cpuCount,
	loadAvgRatio,
	runtime: `${opts.runtime} ${runtimeVersion}`,
	baselineVersion,
	mimallocPurgeZero: opts.mimallocPurgeZero || process.env.MIMALLOC_PURGE_DELAY === "0",
	disableNativeFast: opts.disableNativeFast || process.env.PI_DISABLE_NATIVE_FAST === "1",
	nativeActive,
	runs: opts.runs,
};

const budgets = fs.existsSync(opts.budgetsPath) ? JSON.parse(fs.readFileSync(opts.budgetsPath, "utf8")) : null;
const snapshot = opts.against && fs.existsSync(opts.against) ? JSON.parse(fs.readFileSync(opts.against, "utf8")) : null;
const gates =
	budgets && opts.checkTier !== "none"
		? evaluateGates({
				results: summary,
				fixtures: manifest,
				environment,
				budgets,
				tier: opts.checkTier,
				requireNative: opts.requireNative,
				snapshot,
			})
		: null;

const payload = {
	environment,
	fixtures: manifest,
	results: summary,
	...(gates ? { gates } : {}),
};

if (opts.jsonOut) {
	fs.mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
	fs.writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

if (opts.json) {
	console.log(JSON.stringify(payload, null, 2));
	if (gates && !gates.ok) process.exit(1);
	process.exit(0);
}

const pickPeak = (m) => m.peakMb ?? m.rssMb;
const pickMem = (m) => m.physMb ?? m.rssMb;

console.log(
	`### Benchmark Results (${opts.runtime} ${runtimeVersion}${nativeActive ? " + libpi_fast" : ""}, ${process.platform}-${process.arch}, median of ${opts.runs} runs)\n`,
);
console.log(
	`- Synthetic giant session: **${manifest.giantMb} MB** (${manifest.giantEntries.toLocaleString("en-US")} entries, compacted)`,
);
console.log(
	`- Synthetic uncompacted session: **${manifest.uncompactedMb} MB** (${manifest.uncompactedEntries.toLocaleString("en-US")} entries, 0 compactions)`,
);
console.log(`- Synthetic \`/resume\` directory: **${manifest.resumeSessions} sessions** (${manifest.resumeMb} MB total)`);
console.log(`- Host load ratio: **${loadAvgRatio}** (${cpuCount} cores)${gates?.hostNoisy ? " — **WARNING: noisy host**" : ""}\n`);
console.log(`| Workload | Metric | Upstream v${baselineVersion} | Fork (\`patlux/pi\`) | Improvement | SHA-256 Eq |`);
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
		"CPU time",
		`${summary.B4_markdown_stream_long.baseline.cpuMs} ms`,
		`**${summary.B4_markdown_stream_long.candidate.cpuMs} ms**`,
		ratioStr(summary.B4_markdown_stream_long.baseline.cpuMs, summary.B4_markdown_stream_long.candidate.cpuMs),
		`\`${summary.B4_markdown_stream_long.eqHash}\``,
	],
	summary.B5_tui_utils_hotpath && [
		"**B5** TUI ANSI/width/wrap hot paths",
		"Total time",
		`${summary.B5_tui_utils_hotpath.baseline.totalMs} ms`,
		`**${summary.B5_tui_utils_hotpath.candidate.totalMs} ms**`,
		ratioStr(summary.B5_tui_utils_hotpath.baseline.totalMs, summary.B5_tui_utils_hotpath.candidate.totalMs),
		`\`${summary.B5_tui_utils_hotpath.eqHash}\``,
	],
	summary.B6_tree_selector_25k && [
		`**B6** \`/tree\` open + 20 nav steps (${manifest.giantEntries.toLocaleString("en-US")} entries)`,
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
		"**B8** Cold startup + highlight grammars",
		"Startup / Heap",
		`${summary.B8_startup_and_highlight.baseline.startupMs} ms / ${summary.B8_startup_and_highlight.baseline.heapMb} MB`,
		`**${summary.B8_startup_and_highlight.candidate.startupMs} ms / ${summary.B8_startup_and_highlight.candidate.heapMb} MB**`,
		ratioStr(summary.B8_startup_and_highlight.baseline.heapMb, summary.B8_startup_and_highlight.candidate.heapMb),
		`\`${summary.B8_startup_and_highlight.eqHash}\``,
	],
	summary.B9_cli_version && [
		"**B9** Cold `cli.js --version`",
		"Median wall",
		`${summary.B9_cli_version.baseline.medianMs} ms`,
		`**${summary.B9_cli_version.candidate.medianMs} ms**`,
		ratioStr(summary.B9_cli_version.baseline.medianMs, summary.B9_cli_version.candidate.medianMs),
		`\`${summary.B9_cli_version.eqHash}\``,
	],
	summary.B9_cli_version?.candidate?.bundleMedianMs != null && [
		"**B9** Cold `dist/bundle/cli.js --version`",
		"Median wall",
		`${summary.B9_cli_version.baseline.bundleMedianMs} ms`,
		`**${summary.B9_cli_version.candidate.bundleMedianMs} ms**`,
		ratioStr(summary.B9_cli_version.baseline.bundleMedianMs, summary.B9_cli_version.candidate.bundleMedianMs),
		`\`${summary.B9_cli_version.eqHash}\``,
	],
	summary.B10_json_repair && [
		"**B10** `parseStreamingJson` (2,000 prefixes)",
		"Total time",
		`${summary.B10_json_repair.baseline.totalMs} ms`,
		`**${summary.B10_json_repair.candidate.totalMs} ms**`,
		ratioStr(summary.B10_json_repair.baseline.totalMs, summary.B10_json_repair.candidate.totalMs),
		`\`${summary.B10_json_repair.eqHash}\``,
	],
	summary.B11_highlight_stream && [
		"**B11** Streaming TS `highlight()` (200 snapshots)",
		"Total time",
		`${summary.B11_highlight_stream.baseline.totalMs} ms`,
		`**${summary.B11_highlight_stream.candidate.totalMs} ms**`,
		ratioStr(summary.B11_highlight_stream.baseline.totalMs, summary.B11_highlight_stream.candidate.totalMs),
		`\`${summary.B11_highlight_stream.eqHash}\``,
	],
	summary.B12_fuzzy_and_diff && [
		"**B12** `fuzzyFilter` (5k paths) + `generateDiffString`",
		"Total time",
		`${summary.B12_fuzzy_and_diff.baseline.totalMs} ms`,
		`**${summary.B12_fuzzy_and_diff.candidate.totalMs} ms**`,
		ratioStr(summary.B12_fuzzy_and_diff.baseline.totalMs, summary.B12_fuzzy_and_diff.candidate.totalMs),
		`\`${summary.B12_fuzzy_and_diff.eqHash}\``,
	],
	summary.B13_uncompacted_active_session && [
		`**B13** Uncompacted active session (${manifest.uncompactedMb} MB)`,
		"JS heap / Cold",
		`${summary.B13_uncompacted_active_session.baseline.heapMb} MB / ${summary.B13_uncompacted_active_session.baseline.coldEntries}`,
		`**${summary.B13_uncompacted_active_session.candidate.heapMb} MB / ${summary.B13_uncompacted_active_session.candidate.coldEntries}**`,
		ratioStr(
			summary.B13_uncompacted_active_session.baseline.heapMb,
			summary.B13_uncompacted_active_session.candidate.heapMb,
		),
		`\`${summary.B13_uncompacted_active_session.eqHash}\``,
	],
	summary.B14_idle_reclamation_and_caches && [
		"**B14** Idle trim + bounded `pngCache`",
		"Post-idle heap",
		`${summary.B14_idle_reclamation_and_caches.baseline.afterHeapMb} MB (bounded=${summary.B14_idle_reclamation_and_caches.baseline.imageCacheBounded})`,
		`**${summary.B14_idle_reclamation_and_caches.candidate.afterHeapMb} MB (bounded=${summary.B14_idle_reclamation_and_caches.candidate.imageCacheBounded})**`,
		ratioStr(
			summary.B14_idle_reclamation_and_caches.baseline.afterHeapMb,
			summary.B14_idle_reclamation_and_caches.candidate.afterHeapMb,
		),
		`\`${summary.B14_idle_reclamation_and_caches.eqHash}\``,
	],
	summary.B15_tui_50k_alloc_churn && [
		"**B15** TUI 50k lines (`loader`/`editor`/`stream`)",
		"Frame time",
		`${summary.B15_tui_50k_alloc_churn.baseline.msPerFrame} ms/f`,
		`**${summary.B15_tui_50k_alloc_churn.candidate.msPerFrame} ms/f**`,
		ratioStr(
			summary.B15_tui_50k_alloc_churn.baseline.msPerFrame,
			summary.B15_tui_50k_alloc_churn.candidate.msPerFrame,
		),
		`\`${summary.B15_tui_50k_alloc_churn.eqHash}\``,
	],
	summary.B15_tui_50k_alloc_churn?.candidate?.allocatedKiBPerFrame != null && [
		"**B15** TUI 50k lines (V8 heap sampling)",
		"Alloc churn",
		`${summary.B15_tui_50k_alloc_churn.baseline.allocatedKiBPerFrame} KiB/f`,
		`**${summary.B15_tui_50k_alloc_churn.candidate.allocatedKiBPerFrame} KiB/f**`,
		ratioStr(
			summary.B15_tui_50k_alloc_churn.baseline.allocatedKiBPerFrame,
			summary.B15_tui_50k_alloc_churn.candidate.allocatedKiBPerFrame,
		),
		`\`${summary.B15_tui_50k_alloc_churn.eqHash}\``,
	],
	summary.B16_startup_skills_and_lazy_modules && [
		`**B16** Startup (${manifest.skillsCount} skills + 3 themes + lazy guard)`,
		"Startup / Forbidden",
		`${summary.B16_startup_skills_and_lazy_modules.baseline.startupMs} ms / ${summary.B16_startup_skills_and_lazy_modules.baseline.forbiddenCount ?? "n/a"}`,
		`**${summary.B16_startup_skills_and_lazy_modules.candidate.startupMs} ms / ${summary.B16_startup_skills_and_lazy_modules.candidate.forbiddenCount ?? "n/a"}**`,
		ratioStr(
			summary.B16_startup_skills_and_lazy_modules.baseline.startupMs,
			summary.B16_startup_skills_and_lazy_modules.candidate.startupMs,
		),
		`\`${summary.B16_startup_skills_and_lazy_modules.eqHash}\``,
	],
].filter(Boolean);

for (const row of rows) {
	console.log(`| ${row.join(" | ")} |`);
}

if (gates) {
	console.log(
		`\n### Gate Verdict (${opts.checkTier}): ${gates.ok ? "PASS" : "FAIL"} — PASS=${gates.counts.PASS}, FAIL=${gates.counts.FAIL}, UPSTREAM_CAUGHT_UP=${gates.counts.UPSTREAM_CAUGHT_UP}, WARN_NOISY=${gates.counts.WARN_NOISY}, SKIP=${gates.counts.SKIP}\n`,
	);
	for (const c of gates.checks) {
		if (c.status === "PASS" || c.status === "SKIP") continue;
		console.log(`- [${c.status}] \`${c.id}\`: ${c.message}`);
	}
	if (!gates.ok) process.exit(1);
}
