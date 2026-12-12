#!/usr/bin/env node

// Portable benchmark & cryptographic equivalence runner for Pi.
// Runs each workload in an isolated subprocess under either Node.js or Bun,
// measuring wall time, CPU time, RSS / peak memory, and SHA-256 output hashes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);

async function probeNativeActive(paths) {
	const modPath = path.join(paths.agent, "core/native-session-scanner.js");
	if (!fs.existsSync(modPath)) return false;
	try {
		const mod = await importFrom(modPath);
		if (typeof mod.isNativeSessionScannerEnabled !== "function" || !mod.isNativeSessionScannerEnabled()) {
			return false;
		}
		if (typeof mod.scanSessionInfosNativeBatch !== "function") return true;
		const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-probe-"));
		const probeFile = path.join(probeDir, "probe.jsonl");
		try {
			fs.writeFileSync(
				probeFile,
				`${JSON.stringify({ type: "session", version: 3, id: "probe-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/" })}\n`,
				"utf8",
			);
			const batch = await mod.scanSessionInfosNativeBatch([probeFile]);
			return Array.isArray(batch) && batch.length === 1;
		} finally {
			fs.rmSync(probeDir, { recursive: true, force: true });
		}
	} catch {
		return false;
	}
}

function sha256(str) {
	return createHash("sha256").update(str).digest("hex").slice(0, 16);
}

function runGc() {
	if (typeof globalThis.Bun?.gc === "function") {
		globalThis.Bun.gc(true);
	} else if (typeof globalThis.gc === "function") {
		globalThis.gc();
	}
}

async function settleGc() {
	runGc();
	await new Promise((r) => setTimeout(r, 50));
	runGc();
}

function getProcessMemory(pid) {
	const mem = process.memoryUsage();
	const rssMb = +(mem.rss / 1048576).toFixed(1);
	const heapMb = +(mem.heapUsed / 1048576).toFixed(1);
	let physMb = null;
	let peakMb = null;

	if (process.platform === "darwin") {
		try {
			const out = execFileSync("footprint", ["-p", String(pid)], { encoding: "utf8" });
			const phys = out.match(/phys_footprint:\s+(\d+(?:\.\d+)?)\s*(KB|MB|GB)/);
			const peak = out.match(/phys_footprint_peak:\s+(\d+(?:\.\d+)?)\s*(KB|MB|GB)/);
			const toMb = (m) => {
				if (!m) return null;
				const v = Number(m[1]);
				if (m[2] === "GB") return +(v * 1024).toFixed(1);
				if (m[2] === "KB") return +(v / 1024).toFixed(1);
				return +v.toFixed(1);
			};
			physMb = toMb(phys);
			peakMb = toMb(peak);
		} catch {
			// footprint may be unavailable in restricted sandboxes.
		}
	} else if (process.platform === "linux") {
		try {
			const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
			const vmRss = status.match(/VmRSS:\s+(\d+)\s+kB/);
			const vmHwm = status.match(/VmHWM:\s+(\d+)\s+kB/);
			if (vmRss) physMb = +(Number(vmRss[1]) / 1024).toFixed(1);
			if (vmHwm) peakMb = +(Number(vmHwm[1]) / 1024).toFixed(1);
		} catch {
			// Ignore if /proc is unavailable.
		}
	}

	if (peakMb === null && typeof process.resourceUsage === "function") {
		const maxRss = process.resourceUsage().maxRSS;
		// On macOS maxRSS is in bytes; on Linux it is in kilobytes.
		peakMb =
			process.platform === "darwin" ? +(maxRss / 1048576).toFixed(1) : +(maxRss / 1024).toFixed(1);
	}

	return { rssMb, heapMb, physMb, peakMb };
}

function resolveDistPaths(root) {
	const resolved = path.resolve(root);
	if (fs.existsSync(path.join(resolved, "packages/coding-agent/dist/index.js"))) {
		return {
			tui: path.join(resolved, "packages/tui/dist"),
			ai: path.join(resolved, "packages/ai/dist"),
			agent: path.join(resolved, "packages/coding-agent/dist"),
			nodeModules: path.join(resolved, "node_modules"),
		};
	}
	const nm = path.join(resolved, "lib/pi/node_modules");
	return {
		tui: path.join(nm, "@earendil-works/pi-tui/dist"),
		ai: path.join(nm, "@earendil-works/pi-ai/dist"),
		agent: path.join(nm, "@earendil-works/pi-coding-agent/dist"),
		nodeModules: nm,
	};
}

async function importFrom(filePath) {
	return import(pathToFileURL(filePath).href);
}

async function runWorker(rootArg, workload, fixturesJson) {
	const paths = resolveDistPaths(rootArg);
	const fixtures = JSON.parse(fixturesJson);

	if (workload === "B1_session_open_giant") {
		const sessionPath = fixtures.giantSessionPath;
		const nativeActive = await probeNativeActive(paths);
		const { SessionManager } = await importFrom(path.join(paths.agent, "core/session-manager.js"));
		const { addUsageToTotals, createUsageTotals } = await importFrom(path.join(paths.agent, "core/usage-totals.js"));

		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const sm = SessionManager.open(sessionPath);
		const openMs = performance.now() - t0;

		const ctx = sm.buildSessionContext();
		const totals = createUsageTotals();
		let latestCacheHitRate;
		const visit = (entry) => {
			if (entry.type === "usage") addUsageToTotals(totals, entry.usage);
			else if (entry.type === "message" && entry.message.role === "assistant") {
				addUsageToTotals(totals, entry.message.usage);
				const p = entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
				latestCacheHitRate = p > 0 ? (entry.message.usage.cacheRead / p) * 100 : undefined;
			} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
				addUsageToTotals(totals, entry.message.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(totals, entry.usage);
			}
		};
		if (typeof sm.forEachEntry === "function") sm.forEachEntry(visit);
		else for (const e of sm.getEntries()) visit(e);

		const startupTotalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		await settleGc();
		const mem = getProcessMemory(process.pid);

		// Equivalence check runs AFTER memory measurement so rehydrating cold samples does not skew RSS.
		const branchIds = sm.getBranch().map((e) => e.id);
		const sampleIdx = [0, 50, 2000, 10000, 20000].filter((i) => i < branchIds.length);
		const samples = sampleIdx.map((i) => JSON.stringify(sm.getEntry(branchIds[i])));
		const earlyTarget = branchIds[Math.min(50, branchIds.length - 1)];
		sm.branch(earlyTarget);
		const earlyCtxHash = sha256(JSON.stringify(sm.buildSessionContext()));

		const eqPayload = JSON.stringify({
			entryCount: sm.getEntryCount(),
			sessionId: sm.getSessionId(),
			branchLen: branchIds.length,
			branchHash: sha256(branchIds.join(",")),
			activeCtxHash: sha256(JSON.stringify(ctx)),
			totals: {
				input: totals.input,
				output: totals.output,
				cacheRead: totals.cacheRead,
				cacheWrite: totals.cacheWrite,
				cost: totals.cost.toFixed(6),
				ch: latestCacheHitRate !== undefined ? latestCacheHitRate.toFixed(4) : null,
			},
			samplesHash: sha256(samples.join("\n")),
			earlyCtxHash,
		});

		return {
			workload,
			openMs: +openMs.toFixed(1),
			startupTotalMs: +startupTotalMs.toFixed(1),
			cpuMs: +cpuMs.toFixed(1),
			rssMb: mem.rssMb,
			heapMb: mem.heapMb,
			physMb: mem.physMb,
			peakMb: mem.peakMb,
			coldEntries: typeof sm.getColdEntryCount === "function" ? sm.getColdEntryCount() : 0,
			nativeActive,
			eqHash: sha256(eqPayload),
		};
	}

	if (workload === "B2_resume_session_list") {
		const nativeActive = await probeNativeActive(paths);
		const { SessionManager } = await importFrom(path.join(paths.agent, "core/session-manager.js"));
		const resumeDir = fixtures.resumeDir;
		const cwd = fixtures.workspaceDir ?? "/workspace/synthetic-project";

		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const list = await SessionManager.list(cwd, resumeDir);
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		const normalized = list
			.map((item) => ({
				id: item.id,
				name: item.name ?? null,
				messageCount: item.messageCount,
				firstMessage: item.firstMessage,
				created: item.created.getTime(),
				modified: item.modified.getTime(),
			}))
			.sort((a, b) => a.id.localeCompare(b.id));

		return {
			workload,
			sessions: normalized.length,
			totalMs: +totalMs.toFixed(1),
			cpuMs: +cpuMs.toFixed(1),
			nativeActive,
			eqHash: sha256(JSON.stringify(normalized)),
		};
	}

	if (workload === "B3_tui_main_screen_10k") {
		const { TuiMainScreen, Container, Markdown, setCapabilities } = await importFrom(path.join(paths.tui, "index.js"));
		const { AssistantMessageComponent } = await importFrom(
			path.join(paths.agent, "modes/interactive/components/assistant-message.js"),
		);
		const { initTheme, getMarkdownTheme } = await importFrom(path.join(paths.agent, "modes/interactive/theme/theme.js"));
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		initTheme("dark");
		const mdTheme = getMarkdownTheme();

		const chunks = [];
		const term = {
			columns: 120,
			rows: 40,
			start() {},
			stop() {},
			drainInput: async () => {},
			write(d) {
				chunks.push(d);
			},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			kittyProtocolActive: false,
		};

		const tui = new TuiMainScreen(term);
		const chat = new Container();
		for (let i = 0; i < 400; i++) {
			const block = Array.from(
				{ length: 24 },
				(_, l) => `- Turn **${i}** line ${l}: \`const value_${i}_${l} = ${i * 24 + l};\` with prose text`,
			).join("\n");
			chat.addChild(new Markdown(block, 1, 0, mdTheme));
		}
		const mkStreamMsg = (n) => ({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Checking implementation details carefully." },
				{ type: "text", text: `Streaming answer:\n\n${"Token chunk with **bold** and `code`. ".repeat(n)}` },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 100,
				output: n * 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100 + n * 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		const liveMsg = new AssistantMessageComponent(mkStreamMsg(1), false, mdTheme);
		chat.addChild(liveMsg);
		tui.addChild(chat);
		tui.start();
		tui.doRender();
		const totalLines = tui.previousLines?.length ?? 0;
		chunks.length = 0;

		runGc();
		const rss0 = process.memoryUsage.rss();
		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		for (let f = 2; f <= 61; f++) {
			liveMsg.updateContent(mkStreamMsg(f), f < 61);
			tui.doRender();
		}
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
		const rssChurnMb = (process.memoryUsage.rss() - rss0) / 1048576;
		const outputHash = sha256(chunks.join(""));
		tui.stop();

		return {
			workload,
			totalLines,
			totalMs: +totalMs.toFixed(2),
			msPerFrame: +(totalMs / 60).toFixed(3),
			cpuMs: +cpuMs.toFixed(2),
			rssChurnMb: +rssChurnMb.toFixed(1),
			eqHash: outputHash,
		};
	}

	if (workload === "B4_markdown_stream_long") {
		const { setCapabilities } = await importFrom(path.join(paths.tui, "index.js"));
		const { AssistantMessageComponent } = await importFrom(
			path.join(paths.agent, "modes/interactive/components/assistant-message.js"),
		);
		const { initTheme, getMarkdownTheme } = await importFrom(path.join(paths.agent, "modes/interactive/theme/theme.js"));
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		initTheme("dark");
		const mdTheme = getMarkdownTheme();

		const sections = [];
		for (let s = 0; s < 12; s++) {
			sections.push(`## Section ${s + 1}: Architecture & Performance Analysis\n`);
			sections.push(
				`Here is a detailed explanation of **optimization #${s + 1}** with inline \`code_symbol_${s}\` and [a link](https://example.com/doc/${s}).\n`,
			);
			sections.push(
				`- Bullet item A for section ${s} explaining cache locality and zero-copy buffer reuse\n- Bullet item B with *emphasis* and \`visibleWidth()\` fast paths\n- Bullet item C verifying exact functional equivalence\n`,
			);
			sections.push(
				`\`\`\`ts\nexport function processBatch_${s}(items: readonly string[]): number {\n\tlet total = 0;\n\tfor (let i = 0; i < items.length; i++) {\n\t\ttotal += items[i].length * ${s + 1};\n\t}\n\treturn total;\n}\n\`\`\`\n`,
			);
			if (s % 3 === 0) {
				sections.push(
					`| Metric | Before | After | Delta |\n| --- | ---: | ---: | ---: |\n| Frame time | 3.03 ms | 0.04 ms | 75x |\n| Heap | 324 MB | 24 MB | -93% |\n`,
				);
			}
		}
		const fullText = sections.join("\n");
		const steps = 120;
		const mkMsg = (text) => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});

		const comp = new AssistantMessageComponent(undefined, false, mdTheme);
		const snapshots = [];
		runGc();
		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		for (let step = 1; step <= steps; step++) {
			const end = Math.floor((fullText.length * step) / steps);
			comp.updateContent(mkMsg(fullText.slice(0, end)), step < steps);
			const lines = comp.render(100);
			if (step === 10 || step === 40 || step === 80 || step === steps) {
				snapshots.push(lines.join("\n"));
			}
		}
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		return {
			workload,
			chars: fullText.length,
			totalMs: +totalMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			eqHash: sha256(snapshots.join("\n===\n")),
		};
	}

	if (workload === "B5_tui_utils_hotpath") {
		const { visibleWidth, truncateToWidth, wrapTextWithAnsi, sliceByColumn } = await importFrom(
			path.join(paths.tui, "utils.js"),
		);
		const sampleLines = [
			"Plain printable ASCII line representing normal terminal output in a long chat transcript with zero escape codes.",
			"\x1b[38;2;130;170;255mexport\x1b[0m \x1b[38;2;199;146;234mfunction\x1b[0m \x1b[38;2;130;170;255mrenderFrame\x1b[0m(width: \x1b[38;2;247;140;108mnumber\x1b[0m): \x1b[38;2;255;203;107mreadonly string[]\x1b[0m {",
			"\x1b[2m~/workspace/project (main) • long-session-title-with-umlauts-äöüß\x1b[0m   \x1b[33m74.2%/1.0M (auto)\x1b[0m",
			"\x1b]8;;https://example.com/docs/path\x07\x1b[36mClick here for documentation\x1b[0m\x1b]8;;\x07 — with umlauts äöüß, emoji 🚀, and CJK 日本語テスト!",
			"  \x1b[32m+  const result = computeDelta(previousLines, nextLines, viewportTop);\x1b[0m",
			"\tIndented\tline\twith\ttabs\tand\x1b[1m bold \x1b[22msegments across 100 characters of terminal width padding.",
			"Ελληνικά & Кириллица: \x1b[36mПривет мир\x1b[0m — тест переноса строк с ANSI и \x1b[1mжирным\x1b[22m текстом для проверки.",
			"Malformed \x1b[?25ltext\x1b[31m red\x1b[0m and \x1b]8;;X\x07link\x1b]8;;\x07 trailing words after escape sequences.",
		];

		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		let widthSum = 0;
		const eqSamples = [];
		const iters = 6000;
		for (let i = 0; i < iters; i++) {
			for (let j = 0; j < sampleLines.length; j++) {
				const line = sampleLines[j];
				const w = visibleWidth(line);
				widthSum += w;
				const tr = truncateToWidth(line, 72);
				const sl = sliceByColumn(line, 4, 60);
				if (i === 0) {
					const wr = wrapTextWithAnsi(line, 72);
					eqSamples.push(`${w}|${tr}|${sl}|${wr.join("\\n")}`);
				} else if (i < 1500) {
					wrapTextWithAnsi(line, 72);
				}
			}
		}
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		return {
			workload,
			totalMs: +totalMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			widthSum,
			eqHash: sha256(`${widthSum}\n${eqSamples.join("\n")}`),
		};
	}

	if (workload === "B6_tree_selector_25k") {
		const { SessionManager } = await importFrom(path.join(paths.agent, "core/session-manager.js"));
		const { TreeSelectorComponent } = await importFrom(
			path.join(paths.agent, "modes/interactive/components/tree-selector.js"),
		);
		const { initTheme } = await importFrom(path.join(paths.agent, "modes/interactive/theme/theme.js"));
		initTheme("dark");
		const sm = SessionManager.open(fixtures.giantSessionPath);
		runGc();
		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const tree = sm.getTree();
		const selector = new TreeSelectorComponent(
			tree,
			sm.getLeafId(),
			120,
			() => {},
			() => {},
			() => {},
		);
		const firstFrame = selector.render(120);
		const openRenderMs = performance.now() - t0;

		const frames = [firstFrame.join("\n")];
		for (let i = 0; i < 20; i++) {
			selector.handleInput("\x1b[A");
			frames.push(selector.render(120).join("\n"));
		}
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		return {
			workload,
			openRenderMs: +openRenderMs.toFixed(1),
			totalMs: +totalMs.toFixed(1),
			cpuMs: +cpuMs.toFixed(1),
			eqHash: sha256(frames.join("\n---\n")),
		};
	}

	if (workload === "B7_turn_loop_25k") {
		const { SessionManager } = await importFrom(path.join(paths.agent, "core/session-manager.js"));
		const { FooterComponent } = await importFrom(path.join(paths.agent, "modes/interactive/components/footer.js"));
		const { detectCacheMiss } = await importFrom(path.join(paths.agent, "core/cache-stats.js"));
		const { initTheme } = await importFrom(path.join(paths.agent, "modes/interactive/theme/theme.js"));
		initTheme("dark");

		const sm = SessionManager.inMemory("/workspace/synthetic-project");
		const mkMsg = (i) => ({
			role: "assistant",
			content: [{ type: "text", text: `turn ${i}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 50_000,
				cacheWrite: 100,
				totalTokens: 50_220,
				cost: { input: 0.001, output: 0.001, cacheRead: 0.001, cacheWrite: 0.001, total: 0.004 },
			},
			stopReason: "stop",
			timestamp: 1_700_000_000_000 + i * 1000,
		});
		for (let i = 0; i < 24_800; i++) sm.appendMessage(mkMsg(i));
		const kept = sm.appendMessage({ role: "user", content: "active question", timestamp: 1_700_030_000_000 });
		sm.appendCompaction("Compacted summary", kept, 150_000);

		const modelRuntime = { isUsingSubscription: () => false, getCostRate: () => undefined };
		const session = {
			state: {
				model: { id: "claude-sonnet-4-5", provider: "anthropic", contextWindow: 1_000_000, reasoning: true },
				thinkingLevel: "high",
			},
			sessionManager: sm,
			getContextUsage: () => ({ contextWindow: 1_000_000, percent: 18.4 }),
			routedModel: undefined,
			modelRuntime,
		};
		const footerData = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map([["bench", "ready"]]),
			getAvailableProviderCount: () => 2,
			onBranchChange: () => () => {},
		};
		const footer = new FooterComponent(session, footerData);
		footer.render(120);

		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const eqOut = [];
		for (let i = 0; i < 100; i++) {
			const msg = mkMsg(25_000 + i);
			const miss = detectCacheMiss(sm.getEntries(), msg, modelRuntime);
			sm.appendMessage(msg);
			const proj = sm.buildSessionProjection();
			const fl = footer.render(120);
			if (i === 0 || i === 99) eqOut.push(`${proj.messages.length}|${Boolean(miss)}|${fl.join("|")}`);
		}
		for (let i = 0; i < 500; i++) footer.render(120);
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		return {
			workload,
			totalMs: +totalMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			eqHash: sha256(eqOut.join("\n")),
		};
	}

	if (workload === "B8_startup_and_highlight") {
		const emptyAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bench-agent-"));
		const prevHome = process.env.HOME;
		const prevXdg = process.env.XDG_CONFIG_HOME;
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.HOME = emptyAgentDir;
		process.env.XDG_CONFIG_HOME = path.join(emptyAgentDir, ".config");
		process.env.PI_CODING_AGENT_DIR = path.join(emptyAgentDir, ".pi/agent");
		try {
			const cpu0 = process.cpuUsage();
			const t0 = performance.now();
			const { DefaultResourceLoader } = await importFrom(path.join(paths.agent, "index.js"));
			const { loadAllHighlightLanguages, highlight } = await importFrom(
				path.join(paths.agent, "utils/syntax-highlight.js"),
			);
			const loader = new DefaultResourceLoader({
				cwd: emptyAgentDir,
				agentDir: emptyAgentDir,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			});
			await loader.reload();
			await loadAllHighlightLanguages();
			const startupMs = performance.now() - t0;
			const cpuDelta = process.cpuUsage(cpu0);
			const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

			await settleGc();
			const mem = getProcessMemory(process.pid);

			// Verify identical highlighting output for both an eager and a deferred grammar.
			const theme = {
				keyword: (s) => `<k>${s}</k>`,
				attr: (s) => `<a>${s}</a>`,
				string: (s) => `<s>${s}</s>`,
				number: (s) => `<n>${s}</n>`,
			};
			const tsOut = highlight("export const answer = 42;", { language: "typescript", theme });
			const yamlOut = highlight("service: pi\nport: 8080\n", { language: "yaml", theme });

			return {
				workload,
				startupMs: +startupMs.toFixed(1),
				cpuMs: +cpuMs.toFixed(1),
				rssMb: mem.rssMb,
				heapMb: mem.heapMb,
				physMb: mem.physMb,
				peakMb: mem.peakMb,
				eqHash: sha256(`${tsOut}\n---\n${yamlOut}`),
			};
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(emptyAgentDir, { recursive: true, force: true });
		}
	}

	if (workload === "B9_cli_version") {
		const cliPath = path.join(paths.agent, "cli.js");
		const bundleCliPath = path.join(paths.agent, "bundle/cli.js");
		const env = {
			...process.env,
			PI_OFFLINE: "1",
			PI_TELEMETRY: "0",
			PI_SKIP_VERSION_CHECK: "1",
			NODE_PATH: paths.nodeModules,
		};
		const measureEntry = (entryPath) => {
			execFileSync(process.execPath, [entryPath, "--version"], { encoding: "utf8", env });
			const times = [];
			let out = "";
			for (let i = 0; i < 5; i++) {
				const t0 = performance.now();
				out = execFileSync(process.execPath, [entryPath, "--version"], { encoding: "utf8", env }).trim();
				times.push(+(performance.now() - t0).toFixed(2));
			}
			times.sort((a, b) => a - b);
			return { medianMs: times[Math.floor(times.length / 2)], out };
		};
		const unbundled = measureEntry(cliPath);
		let bundleMedianMs = null;
		let bundleOut = unbundled.out;
		if (fs.existsSync(bundleCliPath)) {
			const bundled = measureEntry(bundleCliPath);
			bundleMedianMs = bundled.medianMs;
			bundleOut = bundled.out;
			if (bundleOut !== unbundled.out) {
				throw new Error(`Bundled --version mismatch: ${unbundled.out} vs ${bundleOut}`);
			}
		}
		return {
			workload,
			medianMs: unbundled.medianMs,
			bundleMedianMs,
			eqHash: sha256(unbundled.out),
		};
	}

	if (workload === "B10_json_repair") {
		const { parseStreamingJson } = await importFrom(path.join(paths.ai, "utils/json-parse.js"));
		const bigCode = Array.from(
			{ length: 120 },
			(_, i) =>
				`export function handler_${i}(input: string): string { return input.replace("\\\\n", "\\n") + "_${i}"; }`,
		).join("\n");
		const full = JSON.stringify({
			path: "packages/coding-agent/src/core/session-manager.ts",
			content: bigCode,
			metadata: { lines: 120, tags: ["perf", "streaming", "repair"], nested: { ok: true, rev: 5 } },
		});
		const step = Math.max(1, Math.floor(full.length / 2000));
		const slices = [];
		for (let len = 1; len <= full.length && slices.length < 2000; len += step) {
			slices.push(full.slice(0, len));
		}
		slices.push(full);

		parseStreamingJson(slices[slices.length - 1]);
		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const hasher = createHash("sha256");
		for (const s of slices) {
			const parsed = parseStreamingJson(s);
			hasher.update(JSON.stringify(parsed));
			hasher.update("\n");
		}
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
		return {
			workload,
			totalMs: +totalMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			eqHash: hasher.digest("hex").slice(0, 16),
		};
	}

	if (workload === "B11_highlight_stream") {
		const { highlight } = await importFrom(path.join(paths.agent, "utils/syntax-highlight.js"));
		const theme = {
			keyword: (s) => `<k>${s}</k>`,
			attr: (s) => `<a>${s}</a>`,
			string: (s) => `<s>${s}</s>`,
			number: (s) => `<n>${s}</n>`,
			comment: (s) => `<c>${s}</c>`,
			built_in: (s) => `<b>${s}</b>`,
		};
		const lines = [];
		for (let i = 0; i < 400; i++) {
			lines.push(
				`// Line ${i} comment`,
				`export async function processChunk_${i}(buf: Uint8Array, limit = ${i * 16}): Promise<number> {`,
				`  const label = "chunk_${i}_ok";`,
				`  return buf.byteLength > limit ? label.length : ${i};`,
				"}",
			);
		}
		const baseLines = lines.slice(0, 400);
		const snapshots = [];
		for (let n = 2; n <= 400; n += 2) {
			snapshots.push(baseLines.slice(0, n).join("\n"));
		}

		highlight("export const x = 1;", { language: "typescript", theme });
		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		let lastOut = "";
		let totalChars = 0;
		for (const snap of snapshots) {
			lastOut = highlight(snap, { language: "typescript", theme });
			totalChars += lastOut.length;
		}
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
		return {
			workload,
			totalMs: +totalMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			eqHash: sha256(`${totalChars}|${lastOut}`),
		};
	}

	if (workload === "B12_fuzzy_and_diff") {
		const { fuzzyFilter } = await importFrom(path.join(paths.tui, "fuzzy.js"));
		const { generateDiffString } = await importFrom(path.join(paths.agent, "core/tools/edit-diff.js"));

		const dirs = [
			"packages/coding-agent/src/core",
			"packages/tui/src/components",
			"packages/ai/src/providers",
			"scripts",
			"test",
		];
		const items = Array.from({ length: 5000 }, (_, i) => ({
			id: i,
			path: `${dirs[i % dirs.length]}/module_${Math.floor(i / 5)}/session_handler_${i}.ts`,
		}));
		const queries = [
			"seshan",
			"tui comp",
			"ai prov",
			"mod 42",
			"core/ses",
			"script",
			"test/mod",
			"handler 99",
			"coding agent",
			"pak tui",
			"s_h_12",
			"prov mod",
			"ts",
			"404",
			"core/m",
			"comp/m",
			"ai/p",
			"han_3",
			"ses 25",
			"mod_88",
		];

		const oldLines = Array.from({ length: 400 }, (_, i) => `const value_${i} = computeMetric(${i}, "baseline_${i}");`);
		const newLines = oldLines.map((line, i) =>
			i % 25 === 0 ? `const value_${i} = computeFastMetric(${i}, "optimized_${i}", true);` : line,
		);
		const oldText = oldLines.join("\n");
		const newText = newLines.join("\n");

		fuzzyFilter(items.slice(0, 100), "ses", (x) => x.path);
		generateDiffString(oldText, newText);

		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const hasher = createHash("sha256");
		for (const q of queries) {
			const matched = fuzzyFilter(items, q, (x) => x.path);
			hasher.update(`${q}:${matched.length}:${matched.slice(0, 5).map((m) => m.path).join(",")}\n`);
		}
		let lastDiff = "";
		for (let i = 0; i < 25; i++) {
			const res = generateDiffString(oldText, newText);
			lastDiff = res.diff;
		}
		hasher.update(lastDiff);
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
		return {
			workload,
			totalMs: +totalMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			eqHash: hasher.digest("hex").slice(0, 16),
		};
	}

	if (workload === "B13_uncompacted_active_session") {
		const sessionPath = fixtures.uncompactedSessionPath;
		const nativeActive = await probeNativeActive(paths);
		const { SessionManager } = await importFrom(path.join(paths.agent, "core/session-manager.js"));
		const { ToolExecutionComponent } = await importFrom(
			path.join(paths.agent, "modes/interactive/components/tool-execution.js"),
		);
		const { initTheme } = await importFrom(path.join(paths.agent, "modes/interactive/theme/theme.js"));
		initTheme("dark");

		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		const sm = SessionManager.open(sessionPath);
		const openMs = performance.now() - t0;
		const tCtx = performance.now();
		const ctx = sm.buildSessionContext();
		const buildContextMs = performance.now() - tCtx;
		const totalMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		await settleGc();
		const mem = getProcessMemory(process.pid);
		const coldEntries = typeof sm.getColdEntryCount === "function" ? sm.getColdEntryCount() : 0;

		// Verify persisted ToolExecutionComponent rendering and lossless cold rehydration AFTER memory capture.
		const dummyTui = { requestRender() {} };
		const branch = sm.getBranch();
		const toolEntries = branch.filter((e) => e.type === "message" && e.message.role === "toolResult");
		const pickIndices = [
			0,
			10,
			50,
			150,
			300,
			Math.max(0, toolEntries.length - 5),
			Math.max(0, toolEntries.length - 1),
		].filter((idx, pos, arr) => idx < toolEntries.length && arr.indexOf(idx) === pos);

		const renderedTools = [];
		for (const idx of pickIndices) {
			const entry = toolEntries[idx];
			const msg = entry.message;
			const row = new ToolExecutionComponent(
				msg.toolName,
				msg.toolCallId,
				{ path: `src/active-${idx}.ts` },
				{ showImages: false },
				undefined,
				dummyTui,
				fixtures.workspaceDir ?? "/",
			);
			if (typeof row.updateResultFromMessage === "function") row.updateResultFromMessage(msg);
			else row.updateResult(msg);
			renderedTools.push(row.render(100).join("\n"));
		}

		const sampleIds = [0, 25, 250, 600, branch.length - 1]
			.filter((i) => i >= 0 && i < branch.length)
			.map((i) => branch[i].id);
		const samples = sampleIds.map((id) => JSON.stringify(sm.getEntry(id)));
		const eqPayload = JSON.stringify({
			entryCount: sm.getEntryCount(),
			branchLen: branch.length,
			activeCtxHash: sha256(JSON.stringify(ctx)),
			renderedToolsHash: sha256(renderedTools.join("\n===\n")),
			samplesHash: sha256(samples.join("\n")),
		});

		return {
			workload,
			openMs: +openMs.toFixed(1),
			buildContextMs: +buildContextMs.toFixed(1),
			totalMs: +totalMs.toFixed(1),
			cpuMs: +cpuMs.toFixed(1),
			rssMb: mem.rssMb,
			heapMb: mem.heapMb,
			physMb: mem.physMb,
			peakMb: mem.peakMb,
			coldEntries,
			nativeActive,
			eqHash: sha256(eqPayload),
		};
	}

	if (workload === "B14_idle_reclamation_and_caches") {
		const { SessionManager } = await importFrom(path.join(paths.agent, "core/session-manager.js"));
		const { AssistantMessageComponent } = await importFrom(
			path.join(paths.agent, "modes/interactive/components/assistant-message.js"),
		);
		const { initTheme, getMarkdownTheme } = await importFrom(path.join(paths.agent, "modes/interactive/theme/theme.js"));
		const tuiMod = await importFrom(path.join(paths.tui, "index.js"));
		const imageMod = await importFrom(path.join(paths.tui, "components/image.js"));
		const { setCapabilities, setCellDimensions, resetCapabilitiesCache } = tuiMod;
		const { Image, setImageTranscoder, clearImageCache } = imageMod;

		initTheme("dark");
		const mdTheme = getMarkdownTheme();
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		setCellDimensions({ widthPx: 10, heightPx: 10 });

		const sm = SessionManager.open(fixtures.uncompactedSessionPath);
		const coldEntriesBefore = typeof sm.getColdEntryCount === "function" ? sm.getColdEntryCount() : 0;
		const branch = sm.getBranch();
		// Read 80 older entries to populate cold-entry read caches and warm objects.
		const coldSampleIds = [];
		for (let i = 0; i < Math.min(80, branch.length); i++) {
			const e = sm.getEntry(branch[i].id);
			if (e?.type === "message" && e.message.role === "toolResult") {
				void e.message.content;
				if (coldSampleIds.length < 5) coldSampleIds.push(e.id);
			}
		}

		// Create and render 220 assistant message components (exceeding the 200-component idle trim threshold).
		const components = [];
		const preEvictRenders = new Map();
		const checkCompIndices = [0, 40, 100, 180, 219];
		for (let i = 0; i < 220; i++) {
			const msg = {
				role: "assistant",
				content: [
					{
						type: "text",
						text: `## Idle Eviction Section ${i}\n\nParagraph with **bold** and \`code_${i}\`.\n\n\`\`\`ts\nexport const v_${i} = ${i};\n\`\`\`\n`,
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 100,
					output: 40,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 140,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1_760_300_000_000 + i * 1000,
			};
			const comp = new AssistantMessageComponent(msg, false, mdTheme);
			const lines = comp.render(100);
			if (checkCompIndices.includes(i)) preEvictRenders.set(i, lines.join("\n"));
			components.push(comp);
		}

		// Exercise pngCache bounding with 32 unique ~256 KiB transcoded payloads (exceeding 16-entry / 16 MiB cap).
		const pngHeader = Buffer.alloc(24);
		pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		pngHeader.writeUInt32BE(20, 16);
		pngHeader.writeUInt32BE(20, 20);
		const pngPadding = "A".repeat(262_144);
		const pngBase = pngHeader.toString("base64");
		let transcoderCalls = 0;
		setImageTranscoder((src) => {
			transcoderCalls++;
			return `${pngBase}${pngPadding}${src.slice(0, 8)}`;
		});
		const imageSources = Array.from({ length: 32 }, (_, i) => `jpeg-src-${String(i).padStart(4, "0")}-${"Z".repeat(512)}`);
		for (const src of imageSources) {
			new Image(src, "image/jpeg", { fallbackColor: (s) => s }).render(80);
		}
		const callsAfter32 = transcoderCalls;
		new Image(imageSources[0], "image/jpeg", { fallbackColor: (s) => s }).render(80);
		const imageCacheBounded = transcoderCalls > callsAfter32;

		await settleGc();
		const beforeMem = getProcessMemory(process.pid);

		// Run idle reclamation steps (gracefully no-op on upstream where methods do not exist).
		const cpu0 = process.cpuUsage();
		const t0 = performance.now();
		if (typeof clearImageCache === "function") clearImageCache();
		if (typeof sm.releaseIdleCaches === "function") sm.releaseIdleCaches();
		if (typeof sm.dehydrateOlderActiveEntries === "function") sm.dehydrateOlderActiveEntries(32);
		for (let i = 0; i < components.length - 16; i++) {
			if (typeof components[i].evictRenderCache === "function") components[i].evictRenderCache();
		}
		const reclaimMs = performance.now() - t0;
		const cpuDelta = process.cpuUsage(cpu0);
		const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

		await settleGc();
		const afterMem = getProcessMemory(process.pid);
		const coldEntriesAfter = typeof sm.getColdEntryCount === "function" ? sm.getColdEntryCount() : 0;

		// Re-render evicted components & re-read cold entries to prove bit-exact output equivalence.
		let rerenderIdentical = true;
		const postEvictRenders = [];
		for (const idx of checkCompIndices) {
			const rendered = components[idx].render(100).join("\n");
			if (rendered !== preEvictRenders.get(idx)) rerenderIdentical = false;
			postEvictRenders.push(rendered);
		}
		const rehydratedCold = coldSampleIds.map((id) => JSON.stringify(sm.getEntry(id)));

		setImageTranscoder(undefined);
		resetCapabilitiesCache();

		return {
			workload,
			reclaimMs: +reclaimMs.toFixed(2),
			cpuMs: +cpuMs.toFixed(2),
			beforeHeapMb: beforeMem.heapMb,
			afterHeapMb: afterMem.heapMb,
			beforePhysMb: beforeMem.physMb,
			afterPhysMb: afterMem.physMb,
			heapDropMb: +(beforeMem.heapMb - afterMem.heapMb).toFixed(1),
			coldEntriesBefore,
			coldEntriesAfter,
			imageCacheBounded,
			rerenderIdentical,
			eqHash: sha256(`${postEvictRenders.join("\n===\n")}\n###\n${rehydratedCold.join("\n")}`),
		};
	}

	if (workload === "B15_tui_50k_alloc_churn") {
		const { TuiMainScreen, Container, Text, CURSOR_MARKER } = await importFrom(path.join(paths.tui, "index.js"));
		const COLUMNS = 100;
		const ROWS = 40;
		const TARGET_LINES = 50_000;
		const WARMUP = 15;
		const FRAMES = 120;

		const hasher = createHash("sha256");
		let captureHash = false;
		const term = {
			columns: COLUMNS,
			rows: ROWS,
			kittyProtocolActive: false,
			start() {},
			stop() {},
			async drainInput() {},
			write(d) {
				if (captureHash) hasher.update(d);
			},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		};

		class EditorSim {
			constructor() {
				this.text = "";
				this.cachedText = undefined;
				this.cachedLines = undefined;
			}
			append(ch) {
				this.text += ch;
			}
			invalidate() {
				this.cachedText = undefined;
				this.cachedLines = undefined;
			}
			render(width) {
				if (this.cachedLines && this.cachedText === this.text) return this.cachedLines;
				const border = `\x1b[90m${"─".repeat(Math.max(1, width - 2))}\x1b[39m`;
				this.cachedText = this.text;
				this.cachedLines = [border, ` > ${this.text.slice(-(width - 10))}${CURSOR_MARKER}`, border];
				return this.cachedLines;
			}
		}

		const tui = new TuiMainScreen(term, false, "/tmp/pi-tui-bench-50k");
		const transcript = new Container();
		let linesCount = 0;
		for (let i = 0; linesCount < TARGET_LINES; i++) {
			const text =
				i % 3 === 0
					? `\x1b[1m\x1b[36muser ${i}\x1b[39m\x1b[22m message with some \x1b[33mstyled\x1b[39m content`
					: `assistant ${i} reply: ${"plain response text with words and Привет мир → arrows ".repeat(4)}`;
			const child = new Text(text, 1, 0);
			transcript.addChild(child);
			linesCount += child.render(COLUMNS).length;
		}
		const streaming = new Text("", 1, 0);
		const status = new Text("", 1, 0);
		const editor = new EditorSim();
		tui.addChild(transcript);
		tui.addChild(streaming);
		tui.addChild(status);
		tui.addChild(editor);
		tui.start();
		const renderFrame = () => (typeof tui.renderNow === "function" ? tui.renderNow() : tui.doRender());
		renderFrame();

		// Use V8's sampling heap profiler under Node.js for noise-free KiB/frame allocation churn.
		let inspectorSession = null;
		if (!process.versions.bun) {
			try {
				const { Session } = await import("node:inspector/promises");
				inspectorSession = new Session();
				inspectorSession.connect();
			} catch {
				inspectorSession = null;
			}
		}
		const sumProfile = (node) => {
			let total = node.selfSize ?? 0;
			for (const child of node.children ?? []) total += sumProfile(child);
			return total;
		};

		const runScenario = async (stepFn) => {
			captureHash = false;
			for (let i = 0; i < WARMUP; i++) {
				stepFn(i);
				renderFrame();
			}
			// Pass 1: clean timing & terminal-byte equivalence hash without heap-profiler overhead.
			captureHash = true;
			const cpu0 = process.cpuUsage();
			const t0 = performance.now();
			for (let i = 0; i < FRAMES; i++) {
				stepFn(WARMUP + i);
				renderFrame();
			}
			const elapsedMs = performance.now() - t0;
			const cpuDelta = process.cpuUsage(cpu0);
			captureHash = false;

			// Pass 2: V8 sampling heap profiler pass for noise-free KiB/frame allocation churn.
			let kibPerFrame = null;
			if (inspectorSession) {
				const SAMPLE_FRAMES = 60;
				await inspectorSession.post("HeapProfiler.startSampling", {
					samplingInterval: 4096,
					includeObjectsCollectedByMajorGC: true,
					includeObjectsCollectedByMinorGC: true,
				});
				for (let i = 0; i < SAMPLE_FRAMES; i++) {
					stepFn(WARMUP + FRAMES + i);
					renderFrame();
				}
				const { profile } = await inspectorSession.post("HeapProfiler.stopSampling");
				kibPerFrame = +(sumProfile(profile.head) / SAMPLE_FRAMES / 1024).toFixed(1);
			}
			return {
				elapsedMs,
				msPerFrame: +(elapsedMs / FRAMES).toFixed(3),
				cpuMs: (cpuDelta.user + cpuDelta.system) / 1000,
				kibPerFrame,
			};
		};

		const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
		const loaderRes = await runScenario((i) => status.setText(`${spinner[i % spinner.length]} Working...`));
		const editorRes = await runScenario((i) => editor.append(String.fromCharCode(97 + (i % 26))));
		let answer = "";
		const streamRes = await runScenario((i) => {
			answer += `word${i} more text `;
			streaming.setText(answer);
		});

		if (inspectorSession) inspectorSession.disconnect();
		runGc();
		const retainedHeapMb = +(process.memoryUsage().heapUsed / 1048576).toFixed(1);
		tui.stop();

		const totalMs = loaderRes.elapsedMs + editorRes.elapsedMs + streamRes.elapsedMs;
		const cpuMs = loaderRes.cpuMs + editorRes.cpuMs + streamRes.cpuMs;
		const allocatedKiBPerFrame =
			loaderRes.kibPerFrame !== null && editorRes.kibPerFrame !== null && streamRes.kibPerFrame !== null
				? +((loaderRes.kibPerFrame + editorRes.kibPerFrame + streamRes.kibPerFrame) / 3).toFixed(1)
				: null;

		return {
			workload,
			transcriptLines: linesCount,
			totalMs: +totalMs.toFixed(2),
			msPerFrame: +(totalMs / (FRAMES * 3)).toFixed(3),
			loaderMsPerFrame: loaderRes.msPerFrame,
			editorMsPerFrame: editorRes.msPerFrame,
			streamMsPerFrame: streamRes.msPerFrame,
			cpuMs: +cpuMs.toFixed(2),
			allocatedKiBPerFrame,
			loaderKiB: loaderRes.kibPerFrame,
			editorKiB: editorRes.kibPerFrame,
			streamKiB: streamRes.kibPerFrame,
			retainedHeapMb,
			eqHash: hasher.digest("hex").slice(0, 16),
		};
	}

	if (workload === "B16_startup_skills_and_lazy_modules") {
		const loadedUrls = new Set();
		const moduleTrackingSupported = typeof nodeModule.registerHooks === "function";
		if (moduleTrackingSupported) {
			nodeModule.registerHooks({
				resolve(specifier, context, nextResolve) {
					const res = nextResolve(specifier, context);
					if (res?.url) loadedUrls.add(res.url);
					return res;
				},
			});
		}

		const emptyAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bench-skills-"));
		const prevHome = process.env.HOME;
		const prevXdg = process.env.XDG_CONFIG_HOME;
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.HOME = emptyAgentDir;
		process.env.XDG_CONFIG_HOME = path.join(emptyAgentDir, ".config");
		process.env.PI_CODING_AGENT_DIR = path.join(emptyAgentDir, ".pi/agent");
		try {
			const cpu0 = process.cpuUsage();
			const t0 = performance.now();
			const { DefaultResourceLoader } = await importFrom(path.join(paths.agent, "index.js"));
			const syntaxMod = await importFrom(path.join(paths.agent, "utils/syntax-highlight.js"));
			const mermaidMod = await importFrom(path.join(paths.agent, "modes/interactive/components/mermaid.js"));

			const loader = new DefaultResourceLoader({
				cwd: emptyAgentDir,
				agentDir: emptyAgentDir,
				additionalSkillPaths: [fixtures.skillsDir],
				additionalThemePaths: [fixtures.themesDir],
				noExtensions: true,
				noPromptTemplates: true,
				noContextFiles: true,
			});
			await loader.reload();

			if (typeof syntaxMod.enableLazyHighlightLanguagesIfAvailable === "function") {
				syntaxMod.enableLazyHighlightLanguagesIfAvailable();
			} else {
				await syntaxMod.loadAllHighlightLanguages();
			}

			// Exercise Mermaid transformer fast-exit on normal non-Mermaid Markdown.
			const plainMd = "## Performance Check\n\nSome prose with **bold**, `inline_code`, and no diagrams.\n";
			const mermaidTransform = mermaidMod.createMermaidMarkdownTransformer({ getMode: () => "streaming" });
			const transformedMd = mermaidTransform(plainMd, {
				messageType: "assistant",
				isStreaming: true,
				availableWidth: 100,
			});

			const startupMs = performance.now() - t0;
			const cpuDelta = process.cpuUsage(cpu0);
			const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;

			// Snapshot loaded external modules BEFORE triggering deferred yaml grammar highlighting.
			const req = nodeModule.createRequire(import.meta.url);
			const allLoadedPaths = [...loadedUrls, ...Object.keys(req.cache ?? {})];
			const forbiddenChecks = [
				{ name: "yaml", re: /\/node_modules\/yaml\// },
				{ name: "semver", re: /\/node_modules\/semver\// },
				{ name: "diff", re: /\/node_modules\/diff\// },
				{ name: "ajv", re: /\/node_modules\/ajv\// },
				{ name: "undici", re: /\/node_modules\/undici\// },
				{ name: "typebox", re: /\/node_modules\/typebox\// },
				{ name: "lovely-mermaid", re: /\/node_modules\/lovely-mermaid\// },
				{ name: "hljs-yaml-eager", re: /\/node_modules\/highlight\.js\/lib\/languages\/yaml\./ },
			];
			const forbiddenLoadedModules = moduleTrackingSupported
				? forbiddenChecks.filter((chk) => allLoadedPaths.some((p) => chk.re.test(p))).map((chk) => chk.name)
				: null;

			await settleGc();
			const mem = getProcessMemory(process.pid);

			// Verify identical skill metadata, themes, Mermaid transform, and syntax highlight output.
			const skills = loader.getSkills().skills;
			const themes = loader.getThemes().themes;
			const theme = {
				keyword: (s) => `<k>${s}</k>`,
				attr: (s) => `<a>${s}</a>`,
				string: (s) => `<s>${s}</s>`,
				number: (s) => `<n>${s}</n>`,
			};
			const tsOut = syntaxMod.highlight("export const answer = 42;", { language: "typescript", theme });
			const yamlOut = syntaxMod.highlight("service: pi\nport: 8080\n", { language: "yaml", theme });

			const eqPayload = JSON.stringify({
				skills: skills
					.map((s) => ({ name: s.name, description: s.description }))
					.sort((a, b) => a.name.localeCompare(b.name)),
				themes: themes.map((t) => t.name).sort(),
				transformedMd,
				tsOut,
				yamlOut,
			});

			return {
				workload,
				startupMs: +startupMs.toFixed(1),
				cpuMs: +cpuMs.toFixed(1),
				rssMb: mem.rssMb,
				heapMb: mem.heapMb,
				physMb: mem.physMb,
				peakMb: mem.peakMb,
				skillsLoaded: skills.length,
				themesLoaded: themes.length,
				moduleTrackingSupported,
				forbiddenCount: forbiddenLoadedModules ? forbiddenLoadedModules.length : null,
				forbiddenLoadedModules,
				eqHash: sha256(eqPayload),
			};
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(emptyAgentDir, { recursive: true, force: true });
		}
	}

	throw new Error(`Unknown workload: ${workload}`);
}

export const ALL_WORKLOADS = [
	"B1_session_open_giant",
	"B2_resume_session_list",
	"B3_tui_main_screen_10k",
	"B4_markdown_stream_long",
	"B5_tui_utils_hotpath",
	"B6_tree_selector_25k",
	"B7_turn_loop_25k",
	"B8_startup_and_highlight",
	"B9_cli_version",
	"B10_json_repair",
	"B11_highlight_stream",
	"B12_fuzzy_and_diff",
	"B13_uncompacted_active_session",
	"B14_idle_reclamation_and_caches",
	"B15_tui_50k_alloc_churn",
	"B16_startup_skills_and_lazy_modules",
];

if (process.argv[2] === "--worker") {
	const [, , , rootArg, workload, fixturesJson] = process.argv;
	const result = await runWorker(rootArg, workload, fixturesJson);
	console.log(JSON.stringify(result));
	process.exit(0);
}

// Standalone CLI invocation: node bench/run.mjs <repo-root> <fixtures-manifest.json> [workloads...]
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
	const targetRoot = process.argv[2];
	const manifestPath = process.argv[3];
	const requested = process.argv.slice(4);
	if (!targetRoot || !manifestPath) {
		console.error("Usage: node bench/run.mjs <repo-root> <fixtures-manifest.json> [workload...]");
		process.exit(1);
	}
	const fixturesJson = fs.readFileSync(manifestPath, "utf8");
	const paths = resolveDistPaths(targetRoot);
	const list = requested.length > 0 ? requested : ALL_WORKLOADS;
	const runtimeBin = process.execPath;
	const runtimeArgs = process.versions.bun ? ["--no-install"] : ["--expose-gc"];
	const results = {};

	for (const w of list) {
		const out = execFileSync(runtimeBin, [...runtimeArgs, __filename, "--worker", targetRoot, w, fixturesJson], {
			env: {
				...process.env,
				PI_OFFLINE: "1",
				PI_TELEMETRY: "0",
				PI_SKIP_VERSION_CHECK: "1",
				NODE_PATH: paths.nodeModules,
			},
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		}).trim();
		const lastLine = out.split("\n").pop();
		results[w] = JSON.parse(lastLine);
	}

	console.log(JSON.stringify(results, null, 2));
}
