#!/usr/bin/env node

// One-command performance & equivalence validator for the Pi performance fork.
//
// Profiles:
//   --profile ci     Fast, 100% deterministic structural/memory/lazy-module/eqHash gate
//                    (80 MB giant / 30 MB uncompacted / 20 resume sessions, 1 Node run).
//   --profile quick  Fast local developer check with both structural and relative gates
//                    (100 MB giant / 40 MB uncompacted / 20 resume sessions, 1 Node run).
//   --profile full   Full release validation (500 MB giant / 120 MB uncompacted / 60 resume
//                    sessions, 3 interleaved runs): Node.js + Bun pure JS + Bun libpi_fast
//                    (if Bun is available), plus optional standalone-binary PTY benchmark.
//
// Automatically prepares and caches a clean upstream baseline worktree under `.bench-cache/`
// (using fs.realpathSync to avoid macOS /tmp symlink TypeScript module-identity issues).

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const DEFAULT_CACHE_DIR = path.join(fs.realpathSync(os.tmpdir()), "pi-bench-cache");
const COMPARE_SCRIPT = path.join(__dirname, "compare.mjs");
const PTY_SCRIPT = path.join(__dirname, "pty-bench.mjs");
const BUDGETS_PATH = path.join(__dirname, "budgets.json");

const PROFILES = {
	ci: {
		sessionMb: 80,
		uncompactedMb: 30,
		resumeSessions: 20,
		skills: 100,
		runs: 1,
		checkTier: "structural",
		runBun: false,
	},
	quick: {
		sessionMb: 300,
		uncompactedMb: 80,
		resumeSessions: 30,
		skills: 100,
		runs: 2,
		checkTier: "all",
		runBun: false,
	},
	full: {
		sessionMb: 500,
		uncompactedMb: 120,
		resumeSessions: 60,
		skills: 100,
		runs: 3,
		checkTier: "all",
		runBun: true,
	},
};

function parseArgs(argv) {
	const opts = {
		profile: "quick",
		baseline: "",
		baselineRef: "",
		cacheDir: DEFAULT_CACHE_DIR,
		fixturesDir: path.join(REPO_ROOT, ".bench-fixtures"),
		against: "",
		saveSnapshot: "",
		buildNative: false,
		withPty: false,
		baselineBin: "",
		candidateBin: "",
		downloadUpstreamBin: false,
		workloads: [],
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--profile" && argv[i + 1]) opts.profile = argv[++i];
		else if (arg === "--baseline" && argv[i + 1]) opts.baseline = fs.realpathSync(path.resolve(argv[++i]));
		else if (arg === "--baseline-ref" && argv[i + 1]) opts.baselineRef = argv[++i];
		else if (arg === "--cache-dir" && argv[i + 1]) opts.cacheDir = path.resolve(argv[++i]);
		else if (arg === "--fixtures-dir" && argv[i + 1]) opts.fixturesDir = path.resolve(argv[++i]);
		else if (arg === "--against" && argv[i + 1]) opts.against = path.resolve(argv[++i]);
		else if (arg === "--save-snapshot" && argv[i + 1]) opts.saveSnapshot = path.resolve(argv[++i]);
		else if (arg === "--build-native") opts.buildNative = true;
		else if (arg === "--pty") opts.withPty = true;
		else if (arg === "--baseline-bin" && argv[i + 1]) opts.baselineBin = path.resolve(argv[++i]);
		else if (arg === "--candidate-bin" && argv[i + 1]) opts.candidateBin = path.resolve(argv[++i]);
		else if (arg === "--download-upstream-bin") opts.downloadUpstreamBin = true;
		else if (arg === "--workload" && argv[i + 1]) opts.workloads.push(argv[++i]);
	}
	if (!PROFILES[opts.profile]) {
		console.error(`Unknown --profile "${opts.profile}". Expected one of: ${Object.keys(PROFILES).join(", ")}`);
		process.exit(1);
	}
	return opts;
}

function hasCommand(cmd) {
	try {
		execFileSync(cmd, ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function gitOut(args, cwd = REPO_ROOT) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function canResolveCommit(ref) {
	try {
		return gitOut(["rev-parse", "--verify", `${ref}^{commit}`]);
	} catch {
		return null;
	}
}

function resolveUpstreamCommit(requestedRef, budgets, pkgVersion) {
	if (requestedRef) {
		const rev = canResolveCommit(requestedRef);
		if (rev) return { label: requestedRef, commit: rev };
		throw new Error(`Cannot resolve --baseline-ref "${requestedRef}" in git history`);
	}

	const tag = budgets?.upstreamRelease?.tag ?? `v${pkgVersion}`;
	const fromTag = canResolveCommit(tag);
	if (fromTag) return { label: tag, commit: fromTag };

	const pinnedCommit = budgets?.upstreamRelease?.commit;
	if (pinnedCommit) {
		const fromPinned = canResolveCommit(pinnedCommit);
		if (fromPinned) return { label: tag, commit: fromPinned };
	}

	// Fallback: fetch upstream release tag directly from earendil-works/pi.
	console.error(`Fetching upstream release tag ${tag} from https://github.com/earendil-works/pi.git ...`);
	execFileSync("git", ["fetch", "--depth=1", "https://github.com/earendil-works/pi.git", `refs/tags/${tag}`], {
		cwd: REPO_ROOT,
		stdio: "inherit",
	});
	const fetched = gitOut(["rev-parse", "FETCH_HEAD"]);
	return { label: tag, commit: fetched };
}

function ensureBaselineCheckout(commit, label, cacheDir) {
	fs.mkdirSync(cacheDir, { recursive: true });
	const realCache = fs.realpathSync(cacheDir);
	const safeLabel = label.replace(/[^a-zA-Z0-9._-]/g, "_");
	const worktreeDir = path.join(realCache, `upstream-${safeLabel}`);
	const markerPath = path.join(worktreeDir, ".bench-built-rev");

	if (!fs.existsSync(worktreeDir)) {
		console.error(`Creating cached upstream baseline worktree at ${worktreeDir} (${commit.slice(0, 12)})...`);
		execFileSync("git", ["worktree", "add", "--detach", worktreeDir, commit], {
			cwd: REPO_ROOT,
			stdio: "inherit",
		});
	} else {
		const currentRev = canResolveCommit("HEAD") ? gitOut(["rev-parse", "HEAD"], worktreeDir) : "";
		if (currentRev !== commit) {
			console.error(`Updating cached upstream baseline worktree to ${commit.slice(0, 12)}...`);
			execFileSync("git", ["checkout", "--detach", commit], { cwd: worktreeDir, stdio: "inherit" });
			fs.rmSync(markerPath, { force: true });
		}
	}

	const distReady = fs.existsSync(path.join(worktreeDir, "packages/coding-agent/dist/index.js"));
	const builtRev = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, "utf8").trim() : "";
	if (!distReady || builtRev !== commit) {
		console.error(`Building upstream baseline in ${worktreeDir}...`);
		if (!fs.existsSync(path.join(worktreeDir, "node_modules"))) {
			execFileSync("npm", ["ci", "--ignore-scripts"], { cwd: worktreeDir, stdio: "inherit" });
		}
		execFileSync("npm", ["run", "build"], { cwd: worktreeDir, stdio: "inherit" });
		fs.writeFileSync(markerPath, `${commit}\n`, "utf8");
	}
	return worktreeDir;
}

function buildNativeLib() {
	const ext = process.platform === "darwin" ? "dylib" : "so";
	const outDir = path.join(REPO_ROOT, "packages/coding-agent/native/prebuilds");
	const outPath = path.join(outDir, `libpi_fast.${ext}`);
	fs.mkdirSync(outDir, { recursive: true });
	console.error(`Compiling ${outPath}...`);
	execFileSync(
		"cc",
		[
			"-O3",
			"-std=c99",
			"-Wall",
			"-Wextra",
			"-Werror",
			"-shared",
			"-fPIC",
			path.join(REPO_ROOT, "packages/coding-agent/native/pi_fast.c"),
			"-o",
			outPath,
			"-lpthread",
		],
		{ cwd: REPO_ROOT, stdio: "inherit" },
	);
	return outPath;
}

function nativeLibExists() {
	const ext = process.platform === "darwin" ? "dylib" : "so";
	return fs.existsSync(path.join(REPO_ROOT, `packages/coding-agent/native/prebuilds/libpi_fast.${ext}`));
}

function runCompare(args) {
	execFileSync(process.execPath, [COMPARE_SCRIPT, ...args], {
		cwd: REPO_ROOT,
		stdio: "inherit",
	});
}

const opts = parseArgs(process.argv.slice(2));
const profile = PROFILES[opts.profile];
const budgets = JSON.parse(fs.readFileSync(BUDGETS_PATH, "utf8"));
const pkgVersion = JSON.parse(
	fs.readFileSync(path.join(REPO_ROOT, "packages/coding-agent/package.json"), "utf8"),
).version;

if (!fs.existsSync(path.join(REPO_ROOT, "packages/coding-agent/dist/index.js"))) {
	console.error("Fork checkout is not built. Run `npm run build` first.");
	process.exit(1);
}

let baselineDir = opts.baseline;
const resolvedUpstream = baselineDir ? { label: `v${pkgVersion}`, commit: "" } : resolveUpstreamCommit(opts.baselineRef, budgets, pkgVersion);
if (!baselineDir) {
	baselineDir = ensureBaselineCheckout(resolvedUpstream.commit, resolvedUpstream.label, opts.cacheDir);
}

const defaultSnapshotPath = path.join(__dirname, "baselines", `v${pkgVersion}.json`);
const againstPath =
	opts.against || (opts.profile === "full" && fs.existsSync(defaultSnapshotPath) ? defaultSnapshotPath : "");

const commonArgs = [
	"--baseline",
	baselineDir,
	"--candidate",
	REPO_ROOT,
	"--fixtures-dir",
	opts.fixturesDir,
	"--session-mb",
	String(profile.sessionMb),
	"--uncompacted-mb",
	String(profile.uncompactedMb),
	"--resume-sessions",
	String(profile.resumeSessions),
	"--skills",
	String(profile.skills),
	"--runs",
	String(profile.runs),
	"--budgets",
	BUDGETS_PATH,
	"--check-tier",
	profile.checkTier,
	...opts.workloads.flatMap((w) => ["--workload", w]),
];

console.log(`\n=== Pi Performance Validation (profile=${opts.profile}, baseline=${baselineDir}) ===\n`);

// 1. Node.js pass (always runs across ci, quick, full).
const nodeJsonOut = opts.saveSnapshot || path.join(opts.cacheDir, `last-${opts.profile}-node.json`);
const nodeArgs = [...commonArgs, "--runtime", "node", "--json-out", nodeJsonOut];
if (againstPath) nodeArgs.push("--against", againstPath);
runCompare(nodeArgs);

// Strip machine-local fixture paths when persisting a committable reference snapshot.
if (opts.saveSnapshot && fs.existsSync(opts.saveSnapshot)) {
	const rawSnap = JSON.parse(fs.readFileSync(opts.saveSnapshot, "utf8"));
	if (rawSnap.fixtures && typeof rawSnap.fixtures === "object") {
		const {
			giantEntries,
			giantBytes,
			giantMb,
			uncompactedEntries,
			uncompactedBytes,
			uncompactedMb,
			resumeSessions,
			resumeBytes,
			resumeMb,
			skillsCount,
			themesCount,
		} = rawSnap.fixtures;
		rawSnap.fixtures = {
			giantEntries,
			giantBytes,
			giantMb,
			uncompactedEntries,
			uncompactedBytes,
			uncompactedMb,
			resumeSessions,
			resumeBytes,
			resumeMb,
			skillsCount,
			themesCount,
		};
	}
	fs.writeFileSync(opts.saveSnapshot, `${JSON.stringify(rawSnap, null, 2)}\n`, "utf8");
}

// 2. Bun passes in full profile (pure JS + optional native libpi_fast).
if (profile.runBun && hasCommand("bun")) {
	if (opts.buildNative) buildNativeLib();

	console.log("\n=== Bun Pure JS Pass (MIMALLOC_PURGE_DELAY=0, PI_DISABLE_NATIVE_FAST=1) ===\n");
	runCompare([
		...commonArgs,
		"--runtime",
		"bun",
		"--mimalloc-purge-zero",
		"--disable-native-fast",
		"--json-out",
		path.join(opts.cacheDir, `last-${opts.profile}-bun-js.json`),
	]);

	if (nativeLibExists()) {
		console.log("\n=== Bun + Native libpi_fast Pass (MIMALLOC_PURGE_DELAY=0, --require-native) ===\n");
		runCompare([
			...commonArgs,
			"--runtime",
			"bun",
			"--mimalloc-purge-zero",
			"--require-native",
			"--json-out",
			path.join(opts.cacheDir, `last-${opts.profile}-bun-native.json`),
		]);
	} else {
		console.log("\n(Skipping Bun native pass: libpi_fast not built. Pass --build-native to compile and verify it.)");
	}
}

// 3. Optional Standalone Binary PTY benchmark pass.
if (opts.withPty) {
	console.log("\n=== Standalone Binary Real-PTY Benchmark Pass ===\n");
	const ptyArgs = [
		"--fixtures-dir",
		opts.fixturesDir,
		"--cache-dir",
		opts.cacheDir,
		"--session-mb",
		String(profile.sessionMb),
		"--resume-sessions",
		String(profile.resumeSessions),
		"--runs",
		String(profile.runs),
		"--budgets",
		BUDGETS_PATH,
		"--json-out",
		path.join(opts.cacheDir, `last-${opts.profile}-pty.json`),
	];
	if (opts.baselineBin) ptyArgs.push("--baseline-bin", opts.baselineBin);
	else if (opts.downloadUpstreamBin) ptyArgs.push("--download-upstream", resolvedUpstream.label);
	else ptyArgs.push("--download-upstream", resolvedUpstream.label);

	if (opts.candidateBin) ptyArgs.push("--candidate-bin", opts.candidateBin);
	else ptyArgs.push("--build-candidate");

	execFileSync(process.execPath, [PTY_SCRIPT, ...ptyArgs], { cwd: REPO_ROOT, stdio: "inherit" });
}

console.log(`\nValidation complete (profile=${opts.profile}): ALL GATES PASSED.`);
