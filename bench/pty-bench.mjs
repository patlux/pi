#!/usr/bin/env node

// Automated real-PTY standalone binary benchmark: upstream Pi vs. performance fork.
// Measures TUI ready latency, lifetime peak physical footprint, and steady-state
// physical memory in an isolated 86x22 PTY for:
//   1) Opening the synthetic giant session (`pi --session <giant.jsonl>`)
//   2) Scanning the 61-session `/resume` directory (`pi --resume --session-dir <dir>`)

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GEN_SCRIPT = path.join(__dirname, "generate-fixtures.mjs");
const PTY_PROBE = path.join(__dirname, "pty-probe.py");
const DEFAULT_BUDGETS = path.join(__dirname, "budgets.json");

function currentBinaryPlatform() {
	const key = `${process.platform}-${process.arch}`;
	if (key === "darwin-arm64" || key === "darwin-x64" || key === "linux-arm64" || key === "linux-x64") {
		return key;
	}
	throw new Error(`Unsupported PTY benchmark platform: ${key}`);
}

function parseArgs(argv) {
	const opts = {
		baselineBin: "",
		candidateBin: "",
		downloadUpstream: "",
		buildCandidate: false,
		fixturesDir: path.join(REPO_ROOT, ".bench-fixtures"),
		cacheDir: path.join(fs.realpathSync(os.tmpdir()), "pi-bench-cache"),
		sessionMb: 500,
		resumeSessions: 60,
		runs: 3,
		budgetsPath: DEFAULT_BUDGETS,
		checkBudgets: true,
		json: false,
		jsonOut: "",
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--baseline-bin" && argv[i + 1]) opts.baselineBin = path.resolve(argv[++i]);
		else if (arg === "--candidate-bin" && argv[i + 1]) opts.candidateBin = path.resolve(argv[++i]);
		else if (arg === "--download-upstream" && argv[i + 1]) opts.downloadUpstream = argv[++i];
		else if (arg === "--build-candidate") opts.buildCandidate = true;
		else if (arg === "--fixtures-dir" && argv[i + 1]) opts.fixturesDir = path.resolve(argv[++i]);
		else if (arg === "--cache-dir" && argv[i + 1]) opts.cacheDir = path.resolve(argv[++i]);
		else if (arg === "--session-mb" && argv[i + 1]) opts.sessionMb = Number(argv[++i]);
		else if (arg === "--resume-sessions" && argv[i + 1]) opts.resumeSessions = Number(argv[++i]);
		else if (arg === "--runs" && argv[i + 1]) opts.runs = Number(argv[++i]);
		else if (arg === "--budgets" && argv[i + 1]) opts.budgetsPath = path.resolve(argv[++i]);
		else if (arg === "--no-check") opts.checkBudgets = false;
		else if (arg === "--json") opts.json = true;
		else if (arg === "--json-out" && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
	}
	return opts;
}

function median(values) {
	const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
	if (nums.length === 0) return null;
	const mid = Math.floor(nums.length / 2);
	return nums.length % 2 === 1 ? nums[mid] : +((nums[mid - 1] + nums[mid]) / 2).toFixed(1);
}

async function ensureUpstreamBinary(tag, cacheDir) {
	const platform = currentBinaryPlatform();
	const targetDir = path.join(cacheDir, `upstream-bin-${tag}-${platform}`);
	const binPath = path.join(targetDir, "pi", "pi");
	if (fs.existsSync(binPath)) return binPath;

	fs.mkdirSync(targetDir, { recursive: true });
	const archiveName = `pi-${platform}.tar.gz`;
	const baseUrl = `https://github.com/earendil-works/pi/releases/download/${tag}`;

	const sumsRes = await fetch(`${baseUrl}/SHA256SUMS`);
	if (!sumsRes.ok) throw new Error(`Failed to fetch upstream SHA256SUMS for ${tag}: HTTP ${sumsRes.status}`);
	const sumsText = await sumsRes.text();
	const sumLine = sumsText
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.endsWith(` ${archiveName}`) || l.endsWith(`*${archiveName}`));
	if (!sumLine) throw new Error(`${archiveName} not listed in upstream ${tag} SHA256SUMS`);
	const expectedHash = sumLine.split(/\s+/)[0];

	const archiveRes = await fetch(`${baseUrl}/${archiveName}`);
	if (!archiveRes.ok) throw new Error(`Failed to download ${archiveName} for ${tag}: HTTP ${archiveRes.status}`);
	const bytes = Buffer.from(await archiveRes.arrayBuffer());
	const actualHash = createHash("sha256").update(bytes).digest("hex");
	if (actualHash !== expectedHash) {
		throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}`);
	}

	const archivePath = path.join(targetDir, archiveName);
	fs.writeFileSync(archivePath, bytes);
	execFileSync("tar", ["-xzf", archivePath, "-C", targetDir]);
	fs.rmSync(archivePath, { force: true });
	if (!fs.existsSync(binPath)) throw new Error(`Extracted archive did not contain ${binPath}`);
	return binPath;
}

function ensureCandidateBinary(cacheDir) {
	const platform = currentBinaryPlatform();
	const outDir = path.join(cacheDir, `candidate-bin-${platform}`);
	const binPath = path.join(outDir, "extracted", "pi", "pi");
	const archivePath = path.join(outDir, `pi-${platform}.tar.gz`);
	fs.mkdirSync(outDir, { recursive: true });
	execFileSync(
		path.join(REPO_ROOT, "scripts", "build-binaries.sh"),
		["--skip-install", "--skip-build", "--platform", platform, "--out", outDir],
		{ cwd: REPO_ROOT, stdio: "inherit" },
	);
	const extractDir = path.join(outDir, "extracted");
	fs.rmSync(extractDir, { recursive: true, force: true });
	fs.mkdirSync(extractDir, { recursive: true });
	execFileSync("tar", ["-xzf", archivePath, "-C", extractDir]);
	if (!fs.existsSync(binPath)) throw new Error(`Built archive did not contain ${binPath}`);
	return binPath;
}

function setupIsolatedAgentDir(baseDir, trustedCwds) {
	const agentDir = path.join(baseDir, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const trustMap = {};
	for (const cwd of trustedCwds) {
		trustMap[fs.realpathSync(cwd)] = true;
	}
	fs.writeFileSync(path.join(agentDir, "trust.json"), `${JSON.stringify(trustMap, null, 2)}\n`);
	fs.writeFileSync(
		path.join(agentDir, "models.json"),
		JSON.stringify(
			{
				providers: {
					"bench-offline": {
						baseUrl: "http://127.0.0.1:1/v1",
						apiKey: "bench-dummy",
						api: "openai-completions",
						models: [
							{
								id: "bench-model",
								name: "Bench Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
				},
			},
			null,
			2,
		),
	);
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify(
			{
				defaultProvider: "bench-offline",
				defaultModel: "bench-model",
				hideThinkingBlock: false,
			},
			null,
			2,
		),
	);
	return agentDir;
}

function runPtyProbe(binPath, args, cwd, agentDir, readyPatterns) {
	const cfg = {
		argv: [binPath, ...args],
		cwd,
		cols: 86,
		rows: 22,
		readyPatterns,
		timeoutSec: 30,
		settleSec: 0.45,
		env: {
			HOME: path.dirname(agentDir),
			XDG_CONFIG_HOME: path.join(path.dirname(agentDir), ".config"),
			PI_CODING_AGENT_DIR: agentDir,
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			PI_OFFLINE: "1",
			PI_TELEMETRY: "0",
			PI_SKIP_VERSION_CHECK: "1",
			MIMALLOC_PURGE_DELAY: "0",
		},
	};
	const raw = execFileSync("python3", [PTY_PROBE], {
		input: JSON.stringify(cfg),
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
	});
	const parsed = JSON.parse(raw);
	if (!parsed.ok) {
		throw new Error(`PTY probe failed for ${binPath} ${args.join(" ")}:\n${parsed.tailPreview}`);
	}
	return parsed;
}

function aggregate(trials) {
	return {
		readyMs: median(trials.map((t) => t.readyMs)),
		peakMb: median(trials.map((t) => t.peakMb)),
		steadyMb: median(trials.map((t) => t.steadyMb)),
		runs: trials.map((t) => ({ readyMs: t.readyMs, peakMb: t.peakMb, steadyMb: t.steadyMb })),
	};
}

function ratioStr(base, cand) {
	if (typeof base !== "number" || typeof cand !== "number" || cand <= 0) return "—";
	const r = base / cand;
	if (r >= 1.95) return `**${r.toFixed(1)}×**`;
	const pct = ((cand - base) / base) * 100;
	return `**${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%**`;
}

const opts = parseArgs(process.argv.slice(2));
const pkgVersion = JSON.parse(
	fs.readFileSync(path.join(REPO_ROOT, "packages", "coding-agent", "package.json"), "utf8"),
).version;

let baselineBin = opts.baselineBin;
if (!baselineBin && opts.downloadUpstream) {
	baselineBin = await ensureUpstreamBinary(opts.downloadUpstream, opts.cacheDir);
}
let candidateBin = opts.candidateBin;
if (!candidateBin && opts.buildCandidate) {
	candidateBin = ensureCandidateBinary(opts.cacheDir);
}
if (!baselineBin || !candidateBin) {
	console.error(
		"Usage: node bench/pty-bench.mjs (--baseline-bin <path> | --download-upstream v1.10.0) (--candidate-bin <path> | --build-candidate) [--runs 3] [--session-mb 500] [--resume-sessions 60] [--json] [--json-out <file>]",
	);
	process.exit(1);
}

// Generate deterministic fixtures and build the combined (resume + giant) directory.
const manifestRaw = execFileSync(
	process.execPath,
	[GEN_SCRIPT, "--out", opts.fixturesDir, "--session-mb", String(opts.sessionMb), "--resume-sessions", String(opts.resumeSessions)],
	{ encoding: "utf8" },
);
const manifest = JSON.parse(manifestRaw);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pty-bench-"));
try {
	const agentDir = setupIsolatedAgentDir(tempRoot, [manifest.workspaceDir]);
	const resumeAllDir = path.join(tempRoot, "sessions-all");
	fs.mkdirSync(resumeAllDir, { recursive: true });
	for (const file of fs.readdirSync(manifest.resumeDir)) {
		fs.symlinkSync(path.join(manifest.resumeDir, file), path.join(resumeAllDir, file));
	}
	fs.symlinkSync(
		manifest.giantSessionPath,
		path.join(resumeAllDir, "2026-10-12T00-00-00-000Z_01a2bench-0000-7000-8000-000000000001.jsonl"),
	);

	const commonFlags = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes"];
	const scenarios = {
		sessionOpen: {
			label: `Open ${manifest.giantMb} MB session (${manifest.giantEntries.toLocaleString("en-US")} entries)`,
			args: ["--session", manifest.giantSessionPath, ...commonFlags],
			readyPatterns: ["Active response #8"],
		},
		resume: {
			label: `/resume (${manifest.resumeSessions + 1} sessions, ${(manifest.resumeMb + manifest.giantMb).toFixed(1)} MB)`,
			args: ["--resume", "--session-dir", resumeAllDir, ...commonFlags],
			readyPatterns: [`\\(1/${manifest.resumeSessions + 1}\\)`],
		},
	};

	// Warm both binaries once so OS page cache and code signature verification are warm.
	execFileSync(baselineBin, ["--version"], { encoding: "utf8" });
	execFileSync(candidateBin, ["--version"], { encoding: "utf8" });

	const results = {};
	for (const [key, sc] of Object.entries(scenarios)) {
		const baseTrials = [];
		const candTrials = [];
		for (let r = 0; r < opts.runs; r++) {
			baseTrials.push(runPtyProbe(baselineBin, sc.args, manifest.workspaceDir, agentDir, sc.readyPatterns));
			candTrials.push(runPtyProbe(candidateBin, sc.args, manifest.workspaceDir, agentDir, sc.readyPatterns));
		}
		results[key] = {
			label: sc.label,
			baseline: aggregate(baseTrials),
			candidate: aggregate(candTrials),
		};
	}

	// Evaluate PTY memory & latency budgets.
	const checks = [];
	const budgets = fs.existsSync(opts.budgetsPath) ? JSON.parse(fs.readFileSync(opts.budgetsPath, "utf8")).pty : null;
	if (opts.checkBudgets && budgets) {
		const so = results.sessionOpen;
		if (budgets.sessionOpen) {
			const b = budgets.sessionOpen;
			const peakRatio = so.baseline.peakMb / so.candidate.peakMb;
			const steadyRatio = so.baseline.steadyMb / so.candidate.steadyMb;
			checks.push({
				id: "PTY-sessionOpen-peak-abs",
				ok: so.candidate.peakMb <= b.maxCandidatePeakMb,
				message: `peakMb=${so.candidate.peakMb} <= ${b.maxCandidatePeakMb}`,
			});
			checks.push({
				id: "PTY-sessionOpen-steady-abs",
				ok: so.candidate.steadyMb <= b.maxCandidateSteadyMb,
				message: `steadyMb=${so.candidate.steadyMb} <= ${b.maxCandidateSteadyMb}`,
			});
			checks.push({
				id: "PTY-sessionOpen-peak-ratio",
				ok: peakRatio >= b.minPeakRatio,
				message: `peakRatio=${peakRatio.toFixed(1)}x >= ${b.minPeakRatio}x`,
			});
			checks.push({
				id: "PTY-sessionOpen-steady-ratio",
				ok: steadyRatio >= b.minSteadyRatio,
				message: `steadyRatio=${steadyRatio.toFixed(1)}x >= ${b.minSteadyRatio}x`,
			});
		}
		const rs = results.resume;
		if (budgets.resume) {
			const b = budgets.resume;
			const readyRatio = rs.baseline.readyMs / rs.candidate.readyMs;
			const peakRatio = rs.baseline.peakMb / rs.candidate.peakMb;
			checks.push({
				id: "PTY-resume-peak-abs",
				ok: rs.candidate.peakMb <= b.maxCandidatePeakMb,
				message: `peakMb=${rs.candidate.peakMb} <= ${b.maxCandidatePeakMb}`,
			});
			checks.push({
				id: "PTY-resume-ready-ratio",
				ok: readyRatio >= b.minReadyRatio,
				message: `readyRatio=${readyRatio.toFixed(1)}x >= ${b.minReadyRatio}x`,
			});
			checks.push({
				id: "PTY-resume-peak-ratio",
				ok: peakRatio >= b.minPeakRatio,
				message: `peakRatio=${peakRatio.toFixed(1)}x >= ${b.minPeakRatio}x`,
			});
		}
	}

	const ok = checks.every((c) => c.ok);
	const payload = {
		environment: {
			platform: currentBinaryPlatform(),
			cpus: os.cpus()[0]?.model ?? "unknown",
			runs: opts.runs,
			baselineBin,
			candidateBin,
			version: pkgVersion,
		},
		results,
		gates: { ok, checks },
	};

	if (opts.jsonOut) {
		fs.mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
		fs.writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	}

	if (opts.json) {
		console.log(JSON.stringify(payload, null, 2));
	} else {
		console.log(
			`### Standalone Binary PTY Benchmark (${currentBinaryPlatform()}, median of ${opts.runs} interleaved runs)\n`,
		);
		console.log(
			"| Workload | Upstream (Ready / Peak / Steady) | Fork (`patlux/pi`) (Ready / Peak / Steady) | Gain (Ready / Peak / Steady) |",
		);
		console.log("| --- | ---: | ---: | ---: |");
		for (const sc of Object.values(results)) {
			const b = sc.baseline;
			const c = sc.candidate;
			console.log(
				`| ${sc.label} | ${b.readyMs} ms / ${b.peakMb} MB / ${b.steadyMb} MB | **${c.readyMs} ms / ${c.peakMb} MB / ${c.steadyMb} MB** | ${ratioStr(b.readyMs, c.readyMs)} / ${ratioStr(b.peakMb, c.peakMb)} / ${ratioStr(b.steadyMb, c.steadyMb)} |`,
			);
		}
		if (checks.length > 0) {
			console.log(`\nPTY Gate Verdict: ${ok ? "PASS" : "FAIL"}`);
			for (const c of checks) {
				if (!c.ok) console.log(`- [FAIL] \`${c.id}\`: ${c.message}`);
			}
		}
	}

	if (!ok) process.exit(1);
} finally {
	fs.rmSync(tempRoot, { recursive: true, force: true });
}
