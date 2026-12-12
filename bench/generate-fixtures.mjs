#!/usr/bin/env node

// Deterministic synthetic fixture generator for Pi performance benchmarks.
// Produces realistic large JSONL sessions (no private data) so anyone can
// reproduce upstream-vs-fork benchmarks and verify bit-identical SHA-256 outputs.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIR = resolve(".bench-fixtures");
const DEFAULT_GIANT_MB = 500;
const DEFAULT_UNCOMPACTED_MB = 120;
const DEFAULT_RESUME_SESSIONS = 60;
const DEFAULT_SKILLS_COUNT = 100;

// Deterministic xorshift32 PRNG so fixtures are byte-for-byte identical across machines.
function createRng(seed) {
	let state = seed >>> 0;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

function makeBase64Blob(rng, approxBytes) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const chunk = [];
	for (let i = 0; i < 1024; i++) {
		chunk.push(alphabet[Math.floor(rng() * alphabet.length)]);
	}
	const unit = chunk.join("");
	const repeats = Math.ceil(approxBytes / unit.length);
	return unit.repeat(repeats).slice(0, approxBytes - (approxBytes % 4));
}

function makeTextBlob(label, approxBytes) {
	const line = `${label}: function computeDelta(a, b) { return (a * 31 + b) >>> 0; } // synthetic benchmark payload\n`;
	return line.repeat(Math.ceil(approxBytes / line.length)).slice(0, approxBytes);
}

function parseArgs(argv) {
	const opts = {
		outDir: DEFAULT_OUT_DIR,
		giantMb: DEFAULT_GIANT_MB,
		uncompactedMb: DEFAULT_UNCOMPACTED_MB,
		resumeSessions: DEFAULT_RESUME_SESSIONS,
		skillsCount: DEFAULT_SKILLS_COUNT,
		force: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--out" && argv[i + 1]) opts.outDir = resolve(argv[++i]);
		else if (arg === "--session-mb" && argv[i + 1]) opts.giantMb = Number(argv[++i]);
		else if (arg === "--uncompacted-mb" && argv[i + 1]) opts.uncompactedMb = Number(argv[++i]);
		else if (arg === "--resume-sessions" && argv[i + 1]) opts.resumeSessions = Number(argv[++i]);
		else if (arg === "--skills" && argv[i + 1]) opts.skillsCount = Number(argv[++i]);
		else if (arg === "--force") opts.force = true;
	}
	return opts;
}

function generateGiantSession(filePath, targetMb, cwd) {
	const rng = createRng(0x5049_1800);
	const targetBytes = Math.round(targetMb * 1024 * 1024);
	const baseTs = 1_760_000_000_000;
	const lines = [];
	let approxBytes = 0;
	let seq = 0;
	let parentId = null;

	const pushLine = (obj) => {
		const line = JSON.stringify(obj);
		lines.push(line);
		approxBytes += Buffer.byteLength(line, "utf8") + 1;
	};

	const nextId = (prefix) => {
		seq++;
		return `${prefix}${seq.toString(36).padStart(6, "0")}`;
	};

	// Precompute a small pool of deterministic blobs to keep generation fast (~1-2 s for 500 MB).
	const imageBlobs = [
		makeBase64Blob(rng, 220_000),
		makeBase64Blob(rng, 340_000),
		makeBase64Blob(rng, 160_000),
		makeBase64Blob(rng, 280_000),
	];
	const textBlobs = [
		makeTextBlob("read_output", 28_000),
		makeTextBlob("bash_log", 42_000),
		makeTextBlob("search_hits", 18_000),
	];
	const customBlob = "S".repeat(24_000);

	pushLine({
		type: "session",
		version: 3,
		id: "01a2bench-0000-7000-8000-000000000001",
		timestamp: new Date(baseTs).toISOString(),
		cwd,
	});

	let turn = 0;
	// Leave ~3% headroom for final active post-compaction window.
	const coldTarget = Math.floor(targetBytes * 0.99);
	while (approxBytes < coldTarget || seq < 24_000) {
		turn++;
		const ts = baseTs + turn * 2000;
		const iso = new Date(ts).toISOString();

		if (turn % 40 === 1) {
			const uId = nextId("u");
			pushLine({
				type: "message",
				id: uId,
				parentId,
				timestamp: iso,
				message: {
					role: "user",
					content: `Inspect module ${turn} and check rendering performance metrics.`,
					timestamp: ts,
				},
			});
			parentId = uId;
		}

		const aId = nextId("a");
		const callId = `call_${turn}`;
		const toolName = turn % 3 === 0 ? "bash" : "read";
		pushLine({
			type: "message",
			id: aId,
			parentId,
			timestamp: iso,
			message: {
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: `Analyzing step ${turn} across workspace modules and inspecting benchmark traces.`,
					},
					{
						type: "toolCall",
						id: callId,
						name: toolName,
						arguments: toolName === "read" ? { path: `src/module-${turn % 50}.ts` } : { command: `echo step-${turn}` },
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 4200 + (turn % 500),
					output: 180 + (turn % 120),
					cacheRead: 45_000,
					cacheWrite: turn % 20 === 0 ? 3500 : 0,
					totalTokens: 49_380 + (turn % 620),
					cost: { input: 0.012, output: 0.004, cacheRead: 0.013, cacheWrite: 0.002, total: 0.031 },
				},
				stopReason: "toolUse",
				timestamp: ts + 200,
			},
		});
		parentId = aId;

		const trId = nextId("t");
		const includeImage = approxBytes < coldTarget && turn % 5 === 0;
		const includeLargeText = approxBytes < coldTarget && !includeImage && turn % 2 === 0;
		const content = includeImage
			? [
					{ type: "text", text: `Captured screenshot #${turn}` },
					{ type: "image", mimeType: "image/png", data: imageBlobs[turn % imageBlobs.length] },
				]
			: [
					{
						type: "text",
						text: includeLargeText ? textBlobs[turn % textBlobs.length] : `ok step ${turn}`,
					},
				];
		pushLine({
			type: "message",
			id: trId,
			parentId,
			timestamp: new Date(ts + 400).toISOString(),
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName,
				content,
				isError: false,
				durationMs: 12 + (turn % 40),
				timestamp: ts + 400,
			},
		});
		parentId = trId;

		if (turn % 25 === 0) {
			const cId = nextId("x");
			pushLine({
				type: "custom",
				id: cId,
				parentId,
				timestamp: new Date(ts + 600).toISOString(),
				customType: "benchmark-state",
				data: {
					iteration: turn,
					snapshot: approxBytes < coldTarget ? customBlob : `small-${turn}`,
				},
			});
			parentId = cId;
		}

		if (turn % 400 === 0) {
			const compId = nextId("c");
			pushLine({
				type: "compaction",
				id: compId,
				parentId,
				timestamp: new Date(ts + 800).toISOString(),
				summary: `Compacted checkpoint at turn ${turn}.\n${"Summary detail line.\n".repeat(40)}`,
				firstKeptEntryId: parentId,
				tokensBefore: 160_000,
			});
			parentId = compId;
		}
	}

	// Final compaction + active window of 16 messages (realistic steady-state after compaction).
	const activeStartTs = baseTs + (turn + 10) * 2000;
	const firstKeptId = nextId("u");
	pushLine({
		type: "message",
		id: firstKeptId,
		parentId,
		timestamp: new Date(activeStartTs).toISOString(),
		message: {
			role: "user",
			content: "Summarize the latest profiling run and list remaining hot spots.",
			timestamp: activeStartTs,
		},
	});
	parentId = firstKeptId;

	const finalCompId = nextId("c");
	pushLine({
		type: "compaction",
		id: finalCompId,
		parentId,
		timestamp: new Date(activeStartTs + 500).toISOString(),
		summary: "Earlier session history compacted cleanly; active work focuses on TUI rendering and session I/O.",
		firstKeptEntryId: firstKeptId,
		tokensBefore: 185_000,
	});
	parentId = finalCompId;

	for (let k = 0; k < 8; k++) {
		const ts = activeStartTs + (k + 1) * 1000;
		const uId = nextId("u");
		pushLine({
			type: "message",
			id: uId,
			parentId,
			timestamp: new Date(ts).toISOString(),
			message: { role: "user", content: `Active follow-up question #${k + 1}`, timestamp: ts },
		});
		parentId = uId;

		const aId = nextId("a");
		pushLine({
			type: "message",
			id: aId,
			parentId,
			timestamp: new Date(ts + 300).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Active response #${k + 1} with verified metrics and clean output.` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 8200,
					output: 240,
					cacheRead: 42_000,
					cacheWrite: 0,
					totalTokens: 50_440,
					cost: { input: 0.024, output: 0.006, cacheRead: 0.012, cacheWrite: 0, total: 0.042 },
				},
				stopReason: "stop",
				timestamp: ts + 300,
			},
		});
		parentId = aId;
	}

	writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
	const bytes = statSync(filePath).size;
	return { entries: lines.length - 1, bytes };
}

function generateResumeDir(dirPath, count, cwd) {
	rmSync(dirPath, { recursive: true, force: true });
	mkdirSync(dirPath, { recursive: true });
	const rng = createRng(0x5049_2026);
	const imgChunk = makeBase64Blob(rng, 180_000);
	const logChunk = makeTextBlob("build_log", 22_000);
	let totalBytes = 0;

	for (let s = 0; s < count; s++) {
		const id = `01a2resm-0000-7000-8000-${String(s + 1).padStart(12, "0")}`;
		const baseTs = 1_760_100_000_000 + s * 3_600_000;
		const lines = [];
		let parentId = null;

		lines.push(
			JSON.stringify({
				type: "session",
				version: 3,
				id,
				timestamp: new Date(baseTs).toISOString(),
				cwd,
			}),
		);

		if (s % 3 === 0) {
			lines.push(
				JSON.stringify({
					type: "session_info",
					id: `info_${s}`,
					parentId,
					timestamp: new Date(baseTs + 100).toISOString(),
					name: `Synthetic task #${s + 1}`,
				}),
			);
			parentId = `info_${s}`;
		}

		// Varying session sizes (~2-4 MB each -> ~177 MB total across 60 sessions).
		const turns = 18 + (s % 24);
		for (let t = 0; t < turns; t++) {
			const ts = baseTs + (t + 1) * 1000;
			const uId = `u_${s}_${t}`;
			lines.push(
				JSON.stringify({
					type: "message",
					id: uId,
					parentId,
					timestamp: new Date(ts).toISOString(),
					message: {
						role: "user",
						content:
							t === 0
								? `Implement synthetic feature #${s + 1} and run regression checks`
								: `Follow-up check ${t} for task #${s + 1}`,
						timestamp: ts,
					},
				}),
			);
			parentId = uId;

			const aId = `a_${s}_${t}`;
			lines.push(
				JSON.stringify({
					type: "message",
					id: aId,
					parentId,
					timestamp: new Date(ts + 300).toISOString(),
					message: {
						role: "assistant",
						content: [{ type: "text", text: `Completed step ${t} for synthetic task #${s + 1}.` }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						usage: {
							input: 1200,
							output: 120,
							cacheRead: 8000,
							cacheWrite: 0,
							totalTokens: 9320,
							cost: { input: 0.003, output: 0.002, cacheRead: 0.002, cacheWrite: 0, total: 0.007 },
						},
						stopReason: "stop",
						timestamp: ts + 300,
					},
				}),
			);
			parentId = aId;

			const trId = `tr_${s}_${t}`;
			lines.push(
				JSON.stringify({
					type: "message",
					id: trId,
					parentId,
					timestamp: new Date(ts + 500).toISOString(),
					message: {
						role: "toolResult",
						toolCallId: `c_${s}_${t}`,
						toolName: t % 2 === 0 ? "bash" : "read",
						content:
							t % 2 === 0
								? [{ type: "image", mimeType: "image/png", data: imgChunk }]
								: [{ type: "text", text: logChunk }],
						isError: false,
						timestamp: ts + 500,
					},
				}),
			);
			parentId = trId;

			if (t % 4 === 0) {
				const xId = `x_${s}_${t}`;
				lines.push(
					JSON.stringify({
						type: "custom",
						id: xId,
						parentId,
						timestamp: new Date(ts + 700).toISOString(),
						customType: "bench-meta",
						data: { payload: logChunk },
					}),
				);
				parentId = xId;
			}
		}

		const filename = `${new Date(baseTs).toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`;
		const fullPath = join(dirPath, filename);
		writeFileSync(fullPath, `${lines.join("\n")}\n`, "utf8");
		totalBytes += statSync(fullPath).size;
	}

	return { sessions: count, totalBytes };
}

function generateUncompactedSession(filePath, targetMb, cwd) {
	const rng = createRng(0x5049_1a00);
	const targetBytes = Math.round(targetMb * 1024 * 1024);
	const baseTs = 1_760_200_000_000;
	const lines = [];
	let approxBytes = 0;
	let seq = 0;
	let parentId = null;

	const pushLine = (obj) => {
		const line = JSON.stringify(obj);
		lines.push(line);
		approxBytes += Buffer.byteLength(line, "utf8") + 1;
	};

	const nextId = (prefix) => {
		seq++;
		return `${prefix}${seq.toString(36).padStart(6, "0")}`;
	};

	const imageBlobs = [makeBase64Blob(rng, 200_000), makeBase64Blob(rng, 260_000)];
	const textBlobs = [makeTextBlob("uncompacted_read", 28_000), makeTextBlob("uncompacted_bash", 36_000)];
	const detailsBlob = "D".repeat(8_192);
	const thinkingBlob = makeTextBlob("deep_analysis", 12_000);

	pushLine({
		type: "session",
		version: 3,
		id: "01a2uncm-0000-7000-8000-000000000001",
		timestamp: new Date(baseTs).toISOString(),
		cwd,
	});

	let turn = 0;
	// Ensure at least 600 turns AND targetMb bytes, with zero compaction entries.
	while (approxBytes < targetBytes || turn < 600) {
		turn++;
		const ts = baseTs + turn * 2000;
		const iso = new Date(ts).toISOString();

		if (turn % 10 === 1) {
			const uId = nextId("u");
			pushLine({
				type: "message",
				id: uId,
				parentId,
				timestamp: iso,
				message: {
					role: "user",
					content: `Continue uncompacted analysis step ${turn}.`,
					timestamp: ts,
				},
			});
			parentId = uId;
		}

		const aId = nextId("a");
		const callId = `ucall_${turn}`;
		const toolName = turn % 2 === 0 ? "bash" : "read";
		const includeLargeThinking = approxBytes < targetBytes && turn % 4 === 0;
		pushLine({
			type: "message",
			id: aId,
			parentId,
			timestamp: iso,
			message: {
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: includeLargeThinking ? thinkingBlob : `Checking active step ${turn}.`,
					},
					{
						type: "toolCall",
						id: callId,
						name: toolName,
						arguments: toolName === "read" ? { path: `src/active-${turn % 30}.ts` } : { command: `echo active-${turn}` },
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 3200 + (turn % 200),
					output: 140 + (turn % 80),
					cacheRead: 25_000,
					cacheWrite: 0,
					totalTokens: 28_340 + (turn % 280),
					cost: { input: 0.01, output: 0.003, cacheRead: 0.008, cacheWrite: 0, total: 0.021 },
				},
				stopReason: "toolUse",
				timestamp: ts + 200,
			},
		});
		parentId = aId;

		const trId = nextId("t");
		const includeImage = approxBytes < targetBytes && turn % 5 === 0;
		const includeLargeText = approxBytes < targetBytes && !includeImage;
		const content = includeImage
			? [
					{ type: "text", text: `Active screenshot #${turn}` },
					{ type: "image", mimeType: "image/png", data: imageBlobs[turn % imageBlobs.length] },
				]
			: [{ type: "text", text: includeLargeText ? textBlobs[turn % textBlobs.length] : `ok active ${turn}` }];
		pushLine({
			type: "message",
			id: trId,
			parentId,
			timestamp: new Date(ts + 400).toISOString(),
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName,
				content,
				details: approxBytes < targetBytes && turn % 3 === 0 ? { trace: detailsBlob, turn } : undefined,
				isError: false,
				timestamp: ts + 400,
			},
		});
		parentId = trId;
	}

	// Append 32 small recent entries at the tail so the hot window (newest 64) is compact and predictable.
	const tailBaseTs = baseTs + (turn + 10) * 2000;
	for (let k = 0; k < 16; k++) {
		const ts = tailBaseTs + k * 1000;
		const uId = nextId("u");
		pushLine({
			type: "message",
			id: uId,
			parentId,
			timestamp: new Date(ts).toISOString(),
			message: { role: "user", content: `Recent active turn #${k + 1}`, timestamp: ts },
		});
		parentId = uId;

		const aId = nextId("a");
		pushLine({
			type: "message",
			id: aId,
			parentId,
			timestamp: new Date(ts + 250).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Recent active answer #${k + 1}.` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 4000,
					output: 120,
					cacheRead: 24_000,
					cacheWrite: 0,
					totalTokens: 28_120,
					cost: { input: 0.012, output: 0.003, cacheRead: 0.007, cacheWrite: 0, total: 0.022 },
				},
				stopReason: "stop",
				timestamp: ts + 250,
			},
		});
		parentId = aId;
	}

	writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
	const bytes = statSync(filePath).size;
	return { entries: lines.length - 1, bytes };
}

function generateSkillsAndThemes(skillsDir, themesDir, count) {
	rmSync(skillsDir, { recursive: true, force: true });
	rmSync(themesDir, { recursive: true, force: true });
	mkdirSync(skillsDir, { recursive: true });
	mkdirSync(themesDir, { recursive: true });

	// Body > 10 KiB tests the 4 KiB head-only skill frontmatter read fast path.
	const bodyPadding = `${"Detailed reference guidance for synthetic benchmark skill execution and verification.\n".repeat(140)}`;
	for (let i = 0; i < count; i++) {
		const slug = `bench-skill-${String(i + 1).padStart(3, "0")}`;
		const dir = join(skillsDir, slug);
		mkdirSync(dir, { recursive: true });
		const frontmatter =
			i % 3 === 0
				? `---\nname: ${slug}\ndescription: |\n  Synthetic multi-line skill #${i + 1} for startup frontmatter benchmarking.\n  Verifies block scalar handling without loading yaml.\nmetadata:\n  version: "1.0.${i % 10}"\n  priority: ${i + 1}\n---\n`
				: `---\nname: ${slug}\ndescription: "Synthetic skill #${i + 1} covering build, test, and profiling workflows."\n---\n`;
		writeFileSync(join(dir, "SKILL.md"), `${frontmatter}\n# ${slug}\n\n${bodyPadding}`, "utf8");
	}

	// Derive 3 valid themes from the repository's built-in dark theme so both upstream ajv and
	// the fork's zero-dependency theme validator accept them with zero diagnostics.
	const baseThemePath = resolve(__dirname, "../packages/coding-agent/src/modes/interactive/theme/dark.json");
	const baseTheme = JSON.parse(readFileSync(baseThemePath, "utf8"));
	for (let i = 1; i <= 3; i++) {
		const themeObj = {
			...baseTheme,
			name: `bench-theme-${i}`,
		};
		writeFileSync(join(themesDir, `bench-theme-${i}.json`), `${JSON.stringify(themeObj, null, 2)}\n`, "utf8");
	}

	return { skills: count, themes: 3 };
}

const opts = parseArgs(process.argv.slice(2));
const workspaceDir = join(opts.outDir, "workspace");
const giantPath = join(opts.outDir, `giant-session-${opts.giantMb}mb.jsonl`);
const uncompactedPath = join(opts.outDir, `uncompacted-session-${opts.uncompactedMb}mb.jsonl`);
const resumeDir = join(opts.outDir, `resume-${opts.resumeSessions}`);
const skillsDir = join(opts.outDir, `skills-${opts.skillsCount}`);
const themesDir = join(opts.outDir, "themes-3");
const manifestPath = join(
	opts.outDir,
	`manifest-${opts.giantMb}mb-${opts.uncompactedMb}mb-${opts.resumeSessions}-${opts.skillsCount}.json`,
);
const legacyManifestPath = join(opts.outDir, `manifest-${opts.giantMb}mb-${opts.resumeSessions}.json`);

mkdirSync(workspaceDir, { recursive: true });

if (
	!opts.force &&
	existsSync(manifestPath) &&
	existsSync(giantPath) &&
	existsSync(uncompactedPath) &&
	existsSync(resumeDir) &&
	existsSync(skillsDir) &&
	existsSync(themesDir)
) {
	const existing = JSON.parse(readFileSync(manifestPath, "utf8"));
	console.log(JSON.stringify(existing, null, 2));
	process.exit(0);
}

const t0 = performance.now();
const giant = generateGiantSession(giantPath, opts.giantMb, workspaceDir);
const uncompacted = generateUncompactedSession(uncompactedPath, opts.uncompactedMb, workspaceDir);
const resume = generateResumeDir(resumeDir, opts.resumeSessions, workspaceDir);
const assets = generateSkillsAndThemes(skillsDir, themesDir, opts.skillsCount);
const elapsedMs = +(performance.now() - t0).toFixed(1);

const manifest = {
	outDir: opts.outDir,
	manifestPath,
	workspaceDir,
	giantSessionPath: giantPath,
	giantEntries: giant.entries,
	giantBytes: giant.bytes,
	giantMb: +(giant.bytes / 1048576).toFixed(1),
	uncompactedSessionPath: uncompactedPath,
	uncompactedEntries: uncompacted.entries,
	uncompactedBytes: uncompacted.bytes,
	uncompactedMb: +(uncompacted.bytes / 1048576).toFixed(1),
	resumeDir,
	resumeSessions: resume.sessions,
	resumeBytes: resume.totalBytes,
	resumeMb: +(resume.totalBytes / 1048576).toFixed(1),
	skillsDir,
	skillsCount: assets.skills,
	themesDir,
	themesCount: assets.themes,
	generatedMs: elapsedMs,
};

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
if (opts.uncompactedMb === DEFAULT_UNCOMPACTED_MB && opts.skillsCount === DEFAULT_SKILLS_COUNT) {
	writeFileSync(legacyManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}
console.log(JSON.stringify(manifest, null, 2));
