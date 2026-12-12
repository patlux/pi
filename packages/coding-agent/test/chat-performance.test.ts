import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, parseStreamingJson } from "@earendil-works/pi-ai";
import {
	fuzzyFilter,
	fuzzyMatch,
	sliceByColumn,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { collectCacheMisses, detectCacheMiss, detectCacheMissReverse } from "../src/core/cache-stats.ts";
import { prepareCompaction as corePrepareCompaction } from "../src/core/compaction/compaction.ts";
import { computeFileLists, createFileOps, extractFileOpsFromMessage } from "../src/core/compaction/utils.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { getColdAssistantHasText, type SessionEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { generateDiffString } from "../src/core/tools/edit-diff.ts";
import { writeRenderers } from "../src/core/tools/renderers/write.ts";
import { prepareCompaction as publicPrepareCompaction } from "../src/index.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { createMermaidMarkdownTransformer } from "../src/modes/interactive/components/mermaid.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { validateThemeJson } from "../src/modes/interactive/theme/theme-validator.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { parseFrontmatter, parseFrontmatterOnly } from "../src/utils/frontmatter.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";
import { createHarness } from "./suite/harness.ts";

const tui = { requestRender: () => {} } as unknown as TUI;

/** How the package manager reads an `npm:` source; `parseSource` is private, so it is reached without a cast. */
function parseNpmSource(manager: object, source: string): { pinned: unknown; range: unknown } {
	if (!("parseSource" in manager) || typeof manager.parseSource !== "function") {
		throw new Error("package manager has no parseSource()");
	}
	const parsed: unknown = manager.parseSource(source);
	if (typeof parsed !== "object" || parsed === null || !("pinned" in parsed) || !("range" in parsed)) {
		throw new Error(`Expected an npm source: ${source}`);
	}
	return { pinned: parsed.pinned, range: parsed.range };
}

/** Text of a tool result entry's first content block, or undefined for any other entry. */
function firstToolResultText(entry: SessionEntry | undefined): string | undefined {
	if (entry?.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const block = entry.message.content[0];
	return block?.type === "text" ? block.text : undefined;
}

function toolCallMessage(name: "read" | "write" | "edit", path: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: `call-${name}-${path}`, name, arguments: { path } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

describe("chat performance optimizations", () => {
	beforeEach(() => initTheme("dark"));
	afterEach(() => vi.restoreAllMocks());

	it("computeFileLists bounds tracked read and modified files to the 200 most recently touched", () => {
		const ops = createFileOps();
		for (let i = 0; i < 350; i++) {
			extractFileOpsFromMessage(toolCallMessage("read", `/repo/read-${String(i).padStart(4, "0")}.ts`), ops);
		}
		// Re-reading an old file refreshes its recency so it stays in the retained window.
		extractFileOpsFromMessage(toolCallMessage("read", "/repo/read-0000.ts"), ops);
		for (let i = 0; i < 250; i++) {
			extractFileOpsFromMessage(toolCallMessage("edit", `/repo/edit-${String(i).padStart(4, "0")}.ts`), ops);
		}
		extractFileOpsFromMessage(toolCallMessage("edit", "/repo/edit-0000.ts"), ops);

		const lists = computeFileLists(ops);
		expect(lists.readFiles).toHaveLength(200);
		expect(lists.modifiedFiles).toHaveLength(200);
		expect(lists.readFiles).toContain("/repo/read-0000.ts");
		expect(lists.readFiles).toContain("/repo/read-0349.ts");
		expect(lists.readFiles).not.toContain("/repo/read-0001.ts");
		expect(lists.modifiedFiles).toContain("/repo/edit-0000.ts");
		expect(lists.modifiedFiles).toContain("/repo/edit-0249.ts");
		expect(lists.modifiedFiles).not.toContain("/repo/edit-0001.ts");
	});

	it("ToolExecutionComponent drops structuredContent and caches self-shell render identity", () => {
		const row = new ToolExecutionComponent(
			"custom_self",
			"call-1",
			{},
			{},
			{
				renderShell: "self",
				renderCall: () => new Text("call-line", 0, 0),
				renderResult: () => new Text("result-line", 0, 0),
			},
			tui,
			"/",
		);

		const bigStructured = { output: "x".repeat(1024 * 1024), exit_code: 0 };
		row.updateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { ok: true },
				structuredContent: bigStructured,
				isError: false,
				durationMs: 12,
			} as Parameters<ToolExecutionComponent["updateResult"]>[0],
			false,
		);

		// Verify structuredContent is not pinned on the component's stored result.
		const stored = (row as unknown as { result?: Record<string, unknown> }).result;
		expect(stored).toBeDefined();
		expect("structuredContent" in (stored ?? {})).toBe(false);

		const first = row.render(80);
		const second = row.render(80);
		expect(second).toBe(first);

		const narrow = row.render(40);
		expect(narrow).not.toBe(first);
		expect(row.render(40)).toBe(narrow);
	});

	it("collapsed write renderer only highlights the visible preview for large files (>200 lines)", () => {
		const content = Array.from({ length: 400 }, (_, i) => `export const value_${i} = ${i};`).join("\n");
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		const row = new ToolExecutionComponent(
			"write",
			"w-big",
			{ path: "big.ts", content },
			{},
			writeRenderers,
			tui,
			"/",
		);
		row.setArgsComplete();
		const collapsedLines = row.render(120).join("\n");
		expect(collapsedLines).toContain("value_0");
		expect(collapsedLines).toContain("390 more lines, 400 total");
		// Every highlight call for the collapsed preview received <= 10 lines instead of all 400.
		for (const call of highlight.mock.calls) {
			const codeArg = String(call[0]);
			expect(codeArg.split("\n").length).toBeLessThanOrEqual(10);
		}

		row.setExpanded(true);
		const expandedLines = row.render(120).join("\n");
		expect(expandedLines).toContain("value_399");
	});

	it("SessionManager.buildSessionProjection avoids calling getEntries()", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		sm.appendMessage(toolCallMessage("read", "/repo/a.ts"));
		const getEntriesSpy = vi.spyOn(sm, "getEntries");
		const projection = sm.buildSessionProjection();
		expect(projection.messages).toHaveLength(2);
		expect(getEntriesSpy).not.toHaveBeenCalled();
	});

	it("read-only turn_end handlers reuse one session projection without rebuilding SessionManager.inMemory", async () => {
		const observedCounts: number[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					for (let i = 0; i < 5; i++) {
						pi.on("turn_end", (event) => {
							observedCounts.push(event.context.contextMessages.length);
						});
					}
				},
			],
		});
		try {
			harness.setResponses([fauxAssistantMessage("hello back")]);
			const inMemorySpy = vi.spyOn(SessionManager, "inMemory");
			const projectionSpy = vi.spyOn(harness.sessionManager, "buildSessionProjection");

			await harness.session.prompt("hello");

			expect(observedCounts).toHaveLength(5);
			expect(observedCounts.every((count) => count >= 2)).toBe(true);
			expect(inMemorySpy).not.toHaveBeenCalled();
			// At most a single projection build is needed across all 5 read-only turn_end handlers
			// (plus any normal prompt-time projection calls, never 5+ per boundary).
			expect(projectionSpy.mock.calls.length).toBeLessThanOrEqual(4);
		} finally {
			harness.cleanup();
		}
	});

	it("SessionManager dehydrates pre-compaction payloads losslessly and rehydrates on branch/fork", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-cold-session-"));
		try {
			const sm = SessionManager.create(tempDir, tempDir);
			const bigImage = `IMG_${"A".repeat(4000)}_END`;
			const bigThinking = `THINK_${"ü".repeat(9000)}_END`;
			const bigWriteContent = `CODE_${"x".repeat(12000)}_END`;
			const bigToolText = `OUT_${"äöüß🚀".repeat(2500)}_END`;
			const bigDetails = { payload: "D".repeat(12000), lines: [1, 2, 3] };
			const activeImage = `ACTIVE_${"B".repeat(4000)}_END`;

			const firstUserId = sm.appendMessage({
				role: "user",
				content: [
					{ type: "text", text: "Schau dir das Bild an — äöüß 🚀" },
					{ type: "image", mimeType: "image/png", data: bigImage },
				],
				timestamp: 1,
			});
			const firstAssistantId = sm.appendMessage({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: bigThinking },
					{ type: "text", text: "Writing file" },
					{
						type: "toolCall",
						id: "call-1",
						name: "write",
						arguments: { path: "demo.ts", content: bigWriteContent },
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5",
				usage: {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			});
			const firstToolResultId = sm.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "write",
				content: [{ type: "text", text: bigToolText }],
				details: bigDetails,
				isError: false,
				timestamp: 3,
			});
			const keptUserId = sm.appendMessage({
				role: "user",
				content: [
					{ type: "text", text: "Kept message" },
					{ type: "image", mimeType: "image/png", data: activeImage },
				],
				timestamp: 4,
			});

			// Before compaction, all entries are active and hydrated.
			expect(sm.getColdEntryCount()).toBe(0);

			sm.appendCompaction("Compacted earlier turn", keptUserId, 15000);
			expect(sm.getColdEntryCount()).toBe(3);

			// Pre-compaction large payloads use lazy getters; preview text & active entries stay plain values.
			const coldUser = sm.getEntry(firstUserId);
			expect(coldUser?.type).toBe("message");
			if (
				coldUser?.type === "message" &&
				coldUser.message.role === "user" &&
				Array.isArray(coldUser.message.content)
			) {
				const textDesc = Object.getOwnPropertyDescriptor(coldUser.message.content[0], "text");
				const imgDesc = Object.getOwnPropertyDescriptor(coldUser.message.content[1], "data");
				expect(textDesc?.get).toBeUndefined();
				expect(typeof imgDesc?.get).toBe("function");
				// Transparent access & serialization recover the exact bytes.
				expect((coldUser.message.content[1] as { data: string }).data).toBe(bigImage);
				expect(JSON.parse(JSON.stringify(coldUser)).message.content[1].data).toBe(bigImage);
				expect(structuredClone(coldUser.message.content[1])).toEqual({
					type: "image",
					mimeType: "image/png",
					data: bigImage,
				});
			}

			const coldAssistant = sm.getEntry(firstAssistantId);
			if (coldAssistant?.type === "message" && coldAssistant.message.role === "assistant") {
				const thinkingDesc = Object.getOwnPropertyDescriptor(coldAssistant.message.content[0], "thinking");
				const pathDesc = Object.getOwnPropertyDescriptor(
					(coldAssistant.message.content[2] as { arguments: Record<string, unknown> }).arguments,
					"path",
				);
				const contentDesc = Object.getOwnPropertyDescriptor(
					(coldAssistant.message.content[2] as { arguments: Record<string, unknown> }).arguments,
					"content",
				);
				expect(typeof thinkingDesc?.get).toBe("function");
				expect(pathDesc?.get).toBeUndefined();
				expect(typeof contentDesc?.get).toBe("function");
				expect((coldAssistant.message.content[0] as { thinking: string }).thinking).toBe(bigThinking);
				expect((coldAssistant.message.content[2] as { arguments: Record<string, unknown> }).arguments.content).toBe(
					bigWriteContent,
				);
			}

			const coldTool = sm.getEntry(firstToolResultId);
			if (coldTool?.type === "message" && coldTool.message.role === "toolResult") {
				expect(typeof Object.getOwnPropertyDescriptor(coldTool.message.content[0], "text")?.get).toBe("function");
				expect(typeof Object.getOwnPropertyDescriptor(coldTool.message, "details")?.get).toBe("function");
				expect((coldTool.message.content[0] as { text: string }).text).toBe(bigToolText);
				expect(coldTool.message.details).toEqual(bigDetails);
			}

			const activeUser = sm.getEntry(keptUserId);
			if (
				activeUser?.type === "message" &&
				activeUser.message.role === "user" &&
				Array.isArray(activeUser.message.content)
			) {
				expect(Object.getOwnPropertyDescriptor(activeUser.message.content[1], "data")?.get).toBeUndefined();
				expect((activeUser.message.content[1] as { data: string }).data).toBe(activeImage);
			}

			// Reopening a large (>256 KiB) persisted compacted session exercises streaming dehydration.
			const bigExtraImage = `EXTRA_${"Z".repeat(300_000)}_END`;
			sm.appendMessage({
				role: "user",
				content: [{ type: "image", mimeType: "image/png", data: bigExtraImage }],
				timestamp: 5,
			});
			const newestKeptId = sm.appendMessage({ role: "user", content: "Latest kept", timestamp: 6 });
			sm.appendCompaction("Second compaction", newestKeptId, 50_000);

			const sessionFile = sm.getSessionFile()!;
			const reopened = SessionManager.open(sessionFile, tempDir);
			expect(reopened.getColdEntryCount()).toBeGreaterThanOrEqual(4);
			const reopenedUser = reopened.getEntry(firstUserId);
			if (
				reopenedUser?.type === "message" &&
				reopenedUser.message.role === "user" &&
				Array.isArray(reopenedUser.message.content)
			) {
				expect(typeof Object.getOwnPropertyDescriptor(reopenedUser.message.content[1], "data")?.get).toBe(
					"function",
				);
				expect((reopenedUser.message.content[1] as { data: string }).data).toBe(bigImage);
			}

			// Branching back to a pre-compaction entry rehydrates it into plain properties.
			reopened.branch(firstToolResultId);
			const rehydratedUser = reopened.getEntry(firstUserId);
			if (
				rehydratedUser?.type === "message" &&
				rehydratedUser.message.role === "user" &&
				Array.isArray(rehydratedUser.message.content)
			) {
				expect(Object.getOwnPropertyDescriptor(rehydratedUser.message.content[1], "data")?.get).toBeUndefined();
				expect((rehydratedUser.message.content[1] as { data: string }).data).toBe(bigImage);
			}

			// Extracting a branched session materializes data cleanly even if the source file is removed.
			const branchedFile = reopened.createBranchedSession(firstToolResultId);
			expect(branchedFile).toBeDefined();
			rmSync(sessionFile, { force: true });
			const fromBranched = SessionManager.open(branchedFile!, tempDir);
			const branchedUser = fromBranched.getEntry(firstUserId);
			if (
				branchedUser?.type === "message" &&
				branchedUser.message.role === "user" &&
				Array.isArray(branchedUser.message.content)
			) {
				expect((branchedUser.message.content[1] as { data: string }).data).toBe(bigImage);
			}

			// In-memory sessions never dehydrate.
			const inMem = SessionManager.inMemory();
			inMem.appendMessage({
				role: "user",
				content: [{ type: "image", mimeType: "image/png", data: bigImage }],
				timestamp: 1,
			});
			const memKept = inMem.appendMessage({ role: "user", content: "kept", timestamp: 2 });
			inMem.appendCompaction("summary", memKept, 100);
			expect(inMem.getColdEntryCount()).toBe(0);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("FooterComponent accumulates appended usage incrementally and caches rendered lines", () => {
		const sm = SessionManager.inMemory("/tmp/footer-test");
		const makeAssistant = (cost: number): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 50,
				cacheWrite: 50,
				totalTokens: 220,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const firstId = sm.appendMessage(makeAssistant(0.5));
		const session = {
			state: {
				model: { id: "claude-opus-5", provider: "anthropic", contextWindow: 200_000, reasoning: false },
				thinkingLevel: "off",
			},
			sessionManager: sm,
			getContextUsage: () => ({ contextWindow: 200_000, percent: 10 }),
			routedModel: undefined,
			modelRuntime: { isUsingSubscription: () => false },
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const getEntriesSpy = vi.spyOn(sm, "getEntries");
		const forEachSpy = vi.spyOn(sm, "forEachEntry");

		const footer = new FooterComponent(session, footerData);
		const firstLines = footer.render(120);
		expect(stripAnsi(firstLines[1])).toContain("$0.500");
		expect(getEntriesSpy).not.toHaveBeenCalled();

		// Unchanged frame returns exact cached array identity.
		expect(footer.render(120)).toBe(firstLines);

		// Appending a new entry scans only from the previous count (startIndex = 1).
		sm.appendMessage(makeAssistant(0.25));
		const secondLines = footer.render(120);
		expect(secondLines).not.toBe(firstLines);
		expect(stripAnsi(secondLines[1])).toContain("$0.750");
		expect(forEachSpy).toHaveBeenLastCalledWith(expect.any(Function), 1);

		// Branching back without appending does not double-count existing usage.
		sm.branch(firstId);
		const afterBranchLines = footer.render(120);
		expect(stripAnsi(afterBranchLines[1])).toContain("$0.750");
	});

	it("AssistantMessageComponent reuses Spacer and MouseRegion children during streaming", () => {
		const makeStreamingMsg = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Step one" },
				{ type: "text", text },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5",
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
		const component = new AssistantMessageComponent(makeStreamingMsg("Hello"), false);
		const contentContainer = (
			component as unknown as { contentContainer: { children: unknown[]; clear: () => void } }
		).contentContainer;
		const initialChildren = [...contentContainer.children];
		const clearSpy = vi.spyOn(contentContainer, "clear");

		component.updateContent(makeStreamingMsg("Hello world"), true);
		expect(clearSpy).not.toHaveBeenCalled();
		expect(contentContainer.children).toHaveLength(initialChildren.length);
		for (let i = 0; i < initialChildren.length; i++) {
			expect(contentContainer.children[i]).toBe(initialChildren[i]);
		}
	});

	it("SessionManager zero-parse cold streaming preserves exact keys/values and buildSessionInfo matches", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-zero-parse-"));
		try {
			const sm = SessionManager.create(tempDir, tempDir);
			sm.appendMessage({ role: "user", content: "first prompt", timestamp: 1000 });
			sm.appendMessage(toolCallMessage("read", "/repo/a.ts"));
			const toolNoDetId = sm.appendMessage({
				role: "toolResult",
				toolCallId: "call-read-/repo/a.ts",
				toolName: "read",
				content: [{ type: "text", text: `TOOL_NO_DET_${"A".repeat(120_000)}` }],
				isError: false,
				timestamp: 2000,
			});
			const toolWithDetId = sm.appendMessage({
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "bash",
				content: [{ type: "text", text: `TOOL_WITH_DET_${"B".repeat(120_000)}` }],
				details: { exitCode: 0, lines: ["x", "y"] },
				isError: true,
				durationMs: 42.5,
				timestamp: 3000,
			} as Parameters<SessionManager["appendMessage"]>[0]);
			const customId = sm.appendCustomEntry("ext-state", { blob: "C".repeat(60_000), nested: { id: "inner" } });
			const cmNoDetId = sm.appendCustomMessageEntry("ext-msg", `CM_${"D".repeat(30_000)}`, true);
			const cmWithDetId = sm.appendCustomMessageEntry("ext-msg-det", `CM2_${"E".repeat(30_000)}`, false, {
				meta: "F".repeat(5000),
			});
			const keptId = sm.appendMessage({ role: "user", content: "active question", timestamp: 4000 });
			const compId = sm.appendCompaction(`SUMMARY_${"S".repeat(4000)}`, keptId, 50_000, {
				info: "Z".repeat(4000),
			});
			const newestKeptId = sm.appendMessage({ role: "user", content: "newest active", timestamp: 5000 });
			sm.appendCompaction("Latest active compaction", newestKeptId, 60_000);

			const filePath = sm.getSessionFile()!;
			const reopened = SessionManager.open(filePath, tempDir);
			// All large pre-compaction entries stay cold on reopen (>256 KiB file).
			expect(reopened.getColdEntryCount()).toBeGreaterThanOrEqual(6);

			for (const id of [toolNoDetId, toolWithDetId, customId, cmNoDetId, cmWithDetId, compId]) {
				const orig = JSON.parse(JSON.stringify(sm.getEntry(id))) as Record<string, unknown>;
				const cold = reopened.getEntry(id);
				expect(Object.keys(cold!)).toEqual(Object.keys(orig));
				expect(JSON.stringify(cold)).toBe(JSON.stringify(orig));
				expect(structuredClone(cold)).toEqual(orig);
			}

			// SessionManager.list() binary scanner extracts exact messageCount, firstMessage, and timestamps.
			const listed = await SessionManager.list(tempDir, tempDir);
			expect(listed).toHaveLength(1);
			expect(listed[0].messageCount).toBe(6);
			expect(listed[0].firstMessage).toBe("first prompt");
			expect(listed[0].modified.getTime()).toBe(5000);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("detectCacheMissReverse matches detectCacheMiss without copying all entries", () => {
		const sm = SessionManager.inMemory("/tmp/cache-miss-test");
		const mkAsst = (ts: number, cacheRead: number, cacheWrite: number): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5",
			usage: {
				input: 100,
				output: 20,
				cacheRead,
				cacheWrite,
				totalTokens: 120 + cacheRead + cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: ts,
		});
		const models = { getModel: () => ({ cost: { cacheRead: 0.3 } }) };
		sm.appendMessage(mkAsst(1_700_000_000_000, 50_000, 1_000));
		const nextMsg = mkAsst(1_700_000_010_000, 0, 50_000);
		const expected = detectCacheMiss(sm.getEntries(), nextMsg, models);
		const actual = detectCacheMissReverse((cb) => sm.forEachEntryReverse(cb), nextMsg, models);
		expect(actual).toEqual(expected);
		expect(actual).toBeDefined();
	});

	// Upstream #13009: the model that served a request is `responseModel ?? model`. The reverse walks must name it
	// as the forward scan does, or a configured ID spelled unlike the served one reads as a model switch.
	it("detectCacheMissReverse and detectCacheMiss compare the served model as the forward scan does", () => {
		const models = { getModel: () => ({ cost: { cacheRead: 0.3 } }) };
		const assistant = (
			timestamp: number,
			cacheWrite: number,
			model: string,
			responseModel?: string,
		): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model,
			responseModel,
			usage: {
				input: 0,
				output: 10,
				cacheRead: 0,
				cacheWrite,
				totalTokens: 10 + cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: cacheWrite * 3.75e-6, total: 0 },
			},
			stopReason: "stop",
			timestamp,
		});
		const start = Date.now();
		const cases: {
			name: string;
			first: AssistantMessage;
			/** Model ID of a cache warm between the two requests, as the provider reported it. */
			warmModel?: string;
			next: AssistantMessage;
			modelChanged: boolean;
		}[] = [
			{
				name: "cache warm recorded with the served ID",
				first: assistant(start, 100_000, "claude-opus-5.5", "claude-opus-5-5"),
				warmModel: "claude-opus-5-5",
				next: assistant(start + 600_000, 110_000, "claude-opus-5.5", "claude-opus-5-5"),
				modelChanged: false,
			},
			{
				name: "another configured ID, same served model",
				first: assistant(start, 100_000, "opus-latest", "claude-opus-5-5"),
				next: assistant(start + 600_000, 110_000, "claude-opus-5.5", "claude-opus-5-5"),
				modelChanged: false,
			},
			{
				name: "same configured ID, another served model",
				first: assistant(start, 100_000, "opus-latest", "claude-opus-5-5"),
				next: assistant(start + 600_000, 110_000, "opus-latest", "claude-opus-5-6"),
				modelChanged: true,
			},
			{
				name: "served ID only on the earlier request",
				first: assistant(start, 100_000, "claude-opus-5.5", "claude-opus-5-5"),
				next: assistant(start + 600_000, 110_000, "claude-opus-5.5"),
				modelChanged: true,
			},
		];

		for (const { name, first, warmModel, next, modelChanged } of cases) {
			const sm = SessionManager.inMemory("/tmp/cache-miss-served-model-test");
			sm.appendMessage(first);
			if (warmModel) {
				sm.appendUsage("cache_warm", "anthropic", warmModel, { ...first.usage, cacheRead: 100_000, cacheWrite: 0 });
			}
			const reverse = detectCacheMissReverse((cb) => sm.forEachEntryReverse(cb), next, models);
			const reverseArray = detectCacheMiss(sm.getEntries(), next, models);

			// The forward scan over the session with the request appended is upstream's reference.
			sm.appendMessage(next);
			const entries = sm.getEntries();
			const last = entries[entries.length - 1];
			const forward =
				last?.type === "message" && last.message.role === "assistant"
					? collectCacheMisses(entries, models).get(last.message)
					: undefined;

			expect(forward, name).toBeDefined();
			expect(forward?.missedTokens, name).toBe(100_000);
			expect(forward?.modelChanged, name).toBe(modelChanged);
			expect(reverse, name).toEqual(forward);
			expect(reverseArray, name).toEqual(forward);
		}
	});

	it("Mermaid transformer fast-exits without lexing when no mermaid fence is present", () => {
		const transform = createMermaidMarkdownTransformer({ getMode: () => "streaming" });
		const plain = "## Heading\n\nSome prose with `code` and **bold**.\n";
		expect(transform(plain, { messageType: "assistant", isStreaming: true, availableWidth: 100 })).toBe(plain);
	});

	it("parseFrontmatterOnly handles scalars, block scalars, nested maps, semver, and integers identically to full YAML", () => {
		const doc = [
			"---",
			"name: officecli",
			"description: >-",
			"  First line of folded description",
			"  second line.",
			"disable-model-invocation: true",
			"metadata:",
			"  version: 4.3.1",
			"  tool_count: 207",
			'  quoted: "42"',
			"---",
			"# Body content",
		].join("\n");
		const fastOnly = parseFrontmatterOnly<Record<string, unknown>>(doc);
		const full = parseFrontmatter<Record<string, unknown>>(doc);
		expect(fastOnly).toEqual({
			name: "officecli",
			description: "First line of folded description second line.",
			"disable-model-invocation": true,
			metadata: { version: "4.3.1", tool_count: 207, quoted: "42" },
		});
		expect(full.frontmatter).toEqual(fastOnly);
		expect(full.body).toBe("# Body content");

		// Complex YAML (inline flow array) falls back cleanly to full YAML parser.
		const complex = "---\nname: demo\ntags: [a, b]\n---\nbody";
		expect(parseFrontmatterOnly<Record<string, unknown>>(complex)).toEqual({ name: "demo", tags: ["a", "b"] });
	});

	it("SessionManager keeps small pre-compaction assistants cold, tracks O(1) sessionName, and lists assistant tails accurately", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-phase4-session-"));
		try {
			const sm = SessionManager.create(tempDir, tempDir);
			sm.appendMessage({ role: "user", content: "initial request", timestamp: 1000 });
			// Push file over STREAM_DEHYDRATE_MIN_FILE_BYTES (256 KiB)
			sm.appendCustomEntry("pad", { blob: "P".repeat(280 * 1024) });
			const toolOnlyAsstId = sm.appendMessage({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Thinking about tool call..." },
					{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts", text: "nested" } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2000,
				responseId: "resp_1",
				durationMs: 420,
			} as AssistantMessage);
			const withTextAsstId = sm.appendMessage({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Internal note" },
					{ type: "text", text: 'Visible answer with "quotes" and\nnewline' },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5",
				usage: {
					input: 20,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 30,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 3000,
				responseId: "resp_2",
				responseModel: "claude-opus-5",
				rawStopReason: "end_turn",
				durationMs: 850,
			} as AssistantMessage);
			const keptId = sm.appendMessage({ role: "user", content: "kept turn", timestamp: 4000 });
			sm.appendCompaction("Compacted summary", keptId, 50_000);

			// O(1) cached session name updates across set, clear, and reopen.
			expect(sm.getSessionName()).toBeUndefined();
			sm.appendSessionInfo("  Phase 4 Session  ");
			expect(sm.getSessionName()).toBe("Phase 4 Session");
			sm.appendSessionInfo("   ");
			expect(sm.getSessionName()).toBeUndefined();
			sm.appendSessionInfo("Final Title");
			expect(sm.getSessionName()).toBe("Final Title");

			const reopened = SessionManager.open(sm.getSessionFile()!, tempDir);
			expect(reopened.getSessionName()).toBe("Final Title");
			expect(reopened.getEntries().length).toBe(sm.getEntries().length);

			const coldToolAsst = reopened.getEntry(toolOnlyAsstId);
			const coldTextAsst = reopened.getEntry(withTextAsstId);
			expect(coldToolAsst?.type).toBe("message");
			expect(coldTextAsst?.type).toBe("message");
			if (coldToolAsst?.type === "message" && coldTextAsst?.type === "message") {
				expect(getColdAssistantHasText(coldToolAsst.message)).toBe(false);
				expect(getColdAssistantHasText(coldTextAsst.message)).toBe(true);
				// TreeSelector filters using getColdAssistantHasText without throwing or altering visibility.
				const selector = new TreeSelectorComponent(
					reopened.getTree(),
					reopened.getLeafId(),
					40,
					() => {},
					() => {},
					() => {},
				);
				const rendered = stripAnsi(selector.render(100).join("\n"));
				expect(rendered).toContain("Visible answer");
				// Mutating content invalidates cached cold hasText metadata.
				(coldToolAsst.message as { content: unknown }).content = [{ type: "text", text: "now has text" }];
				expect(getColdAssistantHasText(coldToolAsst.message)).toBeUndefined();
			}

			// Pooled async buildSessionInfo fast-extracts assistant tails with responseId/durationMs.
			const listed = await SessionManager.list(tempDir, tempDir);
			expect(listed).toHaveLength(1);
			expect(listed[0].name).toBe("Final Title");
			expect(listed[0].messageCount).toBe(4);
			expect(listed[0].firstMessage).toBe("initial request");
			expect(listed[0].modified.getTime()).toBe(4000);
			expect(listed[0].allMessagesText).toContain('Visible answer with "quotes" and\nnewline');
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("handles phase-5 streaming JSON repair, theme validation, incremental highlighting, fuzzy, Unicode TUI, and fast Myers diff", () => {
		// 1. Streaming JSON suffix-close fast path & repair edge cases (E21).
		const fullJson = JSON.stringify({
			path: "src/app.ts",
			nested: [1, true, null, 'line1\nline2\t"quoted"\\end'],
			count: 42,
		});
		for (let i = 1; i <= fullJson.length; i++) {
			const parsed = parseStreamingJson(fullJson.slice(0, i));
			expect(typeof parsed).toBe("object");
			expect(parsed).not.toBeNull();
		}
		expect(parseStreamingJson(fullJson)).toEqual(JSON.parse(fullJson));
		expect(parseStreamingJson('{"a": 1, "b": "unterminated\\')).toEqual({ a: 1, b: "unterminated" });
		expect(parseStreamingJson('{"a": [1, 2, ')).toEqual({ a: [1, 2] });

		// 2. Zero-dep theme validator (E16).
		expect(() => validateThemeJson("null", null)).toThrow(/expected object/);
		expect(() => validateThemeJson("broken", { name: "broken", colors: {} })).toThrow(
			/Missing required color tokens/,
		);
		expect(() => validateThemeJson("empty", { name: "", colors: {} })).toThrow(/Invalid theme/);

		// 3. Incremental highlight() matches full fresh highlight across JS/TS/JSX/Python/Rust (E22).
		const theme = {
			keyword: (s: string) => `<kw>${s}</kw>`,
			string: (s: string) => `<str>${s}</str>`,
			comment: (s: string) => `<cmt>${s}</cmt>`,
			number: (s: string) => `<num>${s}</num>`,
			function: (s: string) => `<fn>${s}</fn>`,
		};
		const interp = `${"$"}{sum([1, 2])}`;
		const samples: Array<[string, string]> = [
			[
				"typescript",
				[
					"/* header */",
					"export interface Item { id: number; name: string; }",
					"export function sum(xs: readonly number[]): number {",
					"  return xs.reduce((a, b) => a + b, 0);",
					"}",
					`const tpl = \`line1\nline2 ${interp}\`;`,
				].join("\n"),
			],
			["javascript", ['"use strict";', "function App() {", '  return <div className="x">ok</div>;', "}"].join("\n")],
			[
				"python",
				[
					"import os",
					"",
					"def alpha(x: int) -> int:",
					"    return x + 1",
					"",
					"def beta(y: int) -> int:",
					"    return alpha(y) * 2",
				].join("\n"),
			],
			[
				"rust",
				[
					"pub fn add(a: i32, b: i32) -> i32 {",
					"    a + b",
					"}",
					"pub fn mul(a: i32, b: i32) -> i32 {",
					"    a * b",
					"}",
				].join("\n"),
			],
		];
		for (const [language, code] of samples) {
			// Stream incrementally, then compare final output against one-shot highlight of fresh copy.
			for (let cut = 12; cut < code.length; cut += 17) {
				syntaxHighlight.highlight(code.slice(0, cut), { language, theme });
			}
			const streamed = syntaxHighlight.highlight(code, { language, theme });
			const fresh = syntaxHighlight.highlight(`${code}\n`, { language, theme }).slice(0, -1);
			expect(streamed).toBe(fresh);
		}

		// 4. Plane-1 emoji, CJK, and OSC 8 fast paths in TUI utils (E23).
		const mixed = "\x1b]8;;https://example.com\x07日本語 🚀 café\x1b]8;;\x07 end";
		expect(visibleWidth(mixed)).toBe(18);
		expect(sliceByColumn(mixed, 0, 10, true)).toContain("🚀");
		expect(truncateToWidth(mixed, 12)).toContain("...");
		expect(wrapTextWithAnsi(mixed, 10).length).toBeGreaterThan(1);

		// 5. fuzzyFilter & fuzzyMatch Unicode case-folding safety (U+0130 'İ', U+212A 'K'), alnum swap, and start-at-0 scoring (E24).
		expect(fuzzyMatch("if", "İİİf").matches).toBe(true);
		expect(fuzzyMatch("kf", "Kf").matches).toBe(true);
		expect(fuzzyMatch("foo", "foo/xfooy").score).toBeLessThan(fuzzyMatch("foo", "xfooy/foo").score);
		const filtered = fuzzyFilter(["alpha_123", "123_alpha", "beta_999"], "alpha123", (s) => s);
		expect(filtered).toEqual(["alpha_123", "123_alpha"]);

		// 6. Fast Myers generateDiffString exact output on localized, multi-hunk, and >256-line fallback edits (E24).
		const diff1 = generateDiffString("a\nb\nc\nd\ne\n", "a\nB\nc\nd\ne\nf\n", 1);
		expect(diff1.firstChangedLine).toBe(2);
		expect(diff1.diff).toContain("-2 b");
		expect(diff1.diff).toContain("+2 B");
		expect(diff1.diff).toContain("+6 f");
		const bigOld = Array.from({ length: 300 }, (_, i) => `old_${i}`).join("\n");
		const bigNew = Array.from({ length: 300 }, (_, i) => `new_${i}`).join("\n");
		const diffBig = generateDiffString(bigOld, bigNew, 2);
		expect(diffBig.firstChangedLine).toBe(1);
		expect(diffBig.diff).toContain("-  1 old_0");
		expect(diffBig.diff).toContain("+  1 new_0");
	});

	it("dehydrates older active entries in uncompacted sessions and lets ToolExecutionComponent/AssistantMessageComponent release caches", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-uncompacted-cold-"));
		try {
			const sm = SessionManager.create(dir, dir);
			const bigOldText = `OLD_${"A".repeat(12_000)}_END`;
			const bigNewText = `NEW_${"B".repeat(12_000)}_END`;
			const bigOutputText = `OUT_${"C".repeat(12_000)}_END`;
			sm.appendMessage({ role: "user", content: "start long uncompacted session", timestamp: 1 });
			sm.appendMessage(fauxAssistantMessage("running edits"));
			const firstToolId = sm.appendMessage({
				role: "toolResult",
				toolCallId: "call-0",
				toolName: "custom_edit",
				content: [{ type: "text", text: bigOutputText }],
				details: { path: "src/app.ts", diffs: [{ path: "src/app.ts", oldText: bigOldText, newText: bigNewText }] },
				isError: false,
				timestamp: 2,
			});
			// Append >96 more entries with 0 compactions (like long uncompacted sessions).
			for (let i = 1; i <= 100; i++) {
				sm.appendMessage({
					role: "toolResult",
					toolCallId: `call-${i}`,
					toolName: "custom_edit",
					content: [{ type: "text", text: `ok ${i}` }],
					details: {
						path: `src/f${i}.ts`,
						diffs: [{ path: `src/f${i}.ts`, oldText: "x".repeat(3000), newText: "y".repeat(3000) }],
					},
					isError: false,
					timestamp: 100 + i,
				});
			}

			// Automatic stride dehydration on live uncompacted sessions must have dehydrated older entries.
			expect(sm.getColdEntryCount()).toBeGreaterThan(0);
			const firstEntry = sm.getEntry(firstToolId);
			expect(firstEntry?.type).toBe("message");
			if (firstEntry?.type === "message" && firstEntry.message.role === "toolResult") {
				expect(typeof Object.getOwnPropertyDescriptor(firstEntry.message, "details")?.get).toBe("function");
				const textBlock = firstEntry.message.content[0];
				expect(textBlock?.type === "text" && typeof Object.getOwnPropertyDescriptor(textBlock, "text")?.get).toBe(
					"function",
				);
				// Lazy getters still return exact original payload on demand.
				const details = firstEntry.message.details as { diffs: Array<{ oldText: string; newText: string }> };
				expect(details.diffs[0]?.oldText).toBe(bigOldText);
				expect(details.diffs[0]?.newText).toBe(bigNewText);
				expect(textBlock?.type === "text" && textBlock.text).toBe(bigOutputText);

				// ToolExecutionComponent bound directly to the persisted ToolResultMessage keeps lazy getters
				// and transparently re-renders after evictRenderCache().
				let resultRenderCalls = 0;
				const row = new ToolExecutionComponent(
					"custom_edit",
					"call-0",
					{ path: "src/app.ts" },
					{},
					{
						renderShell: "self",
						renderCall: () => new Text("custom_edit src/app.ts", 0, 0),
						renderResult: (res) => {
							resultRenderCalls++;
							const d = res.details as { path?: string } | undefined;
							return new Text(`diff:${d?.path ?? ""}`, 0, 0);
						},
					},
					tui,
					dir,
				);
				row.updateResultFromMessage(firstEntry.message);
				const renderedBefore = row.render(80).map(stripAnsi);
				const callsBeforeEvict = resultRenderCalls;
				row.evictRenderCache();
				expect(resultRenderCalls).toBe(callsBeforeEvict);
				expect(row.render(80).map(stripAnsi)).toEqual(renderedBefore);
				expect(resultRenderCalls).toBe(callsBeforeEvict + 1);
			}

			// Reopening the uncompacted session must keep older active entries dehydrated while
			// keeping the newest 64 hot.
			const sessionFile = sm.getSessionFile();
			expect(sessionFile).toBeTruthy();
			const reopened = SessionManager.open(sessionFile!, dir);
			expect(reopened.getColdEntryCount()).toBeGreaterThan(0);
			const reopenedFirst = reopened.getEntry(firstToolId);
			expect(reopenedFirst?.type).toBe("message");
			if (reopenedFirst?.type === "message" && reopenedFirst.message.role === "toolResult") {
				expect(typeof Object.getOwnPropertyDescriptor(reopenedFirst.message, "details")?.get).toBe("function");
				const details = reopenedFirst.message.details as { diffs: Array<{ oldText: string; newText: string }> };
				expect(details.diffs[0]?.oldText).toBe(bigOldText);
			}
			// Explicit deep-idle dehydration shrinks the hot window further without losing data.
			const newlyDehydrated = reopened.dehydrateOlderActiveEntries(16);
			expect(newlyDehydrated).toBeGreaterThan(0);
			reopened.releaseIdleCaches();

			// AssistantMessageComponent.evictRenderCache() drops Markdown children and rebuilds identically on render().
			const assistant = new AssistantMessageComponent(fauxAssistantMessage("hello **world**\n\n- item 1"));
			const assistantBefore = assistant.render(80).map(stripAnsi);
			assistant.evictRenderCache();
			expect(assistant.render(80).map(stripAnsi)).toEqual(assistantBefore);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exports prepareCompaction from the package root", () => {
		expect(publicPrepareCompaction).toBe(corePrepareCompaction);
	});

	it("re-reads cold payloads after releasing the idle cold-entry caches", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-idle-cache-"));
		try {
			const sm = SessionManager.create(dir, dir);
			const payload = "x".repeat(20_000);
			const firstUser = sm.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
			sm.appendMessage(fauxAssistantMessage("old answer"));
			const bigTool = sm.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: payload }],
				isError: false,
				timestamp: 3,
			});
			const kept = sm.appendMessage({ role: "user", content: "recent prompt", timestamp: 4 });
			sm.appendCompaction("summary", kept, 5000);

			const file = sm.getSessionFile();
			if (!file) throw new Error("session file was not created");
			const reopened = SessionManager.open(file);
			expect(reopened.getColdEntryCount()).toBeGreaterThan(0);
			expect(firstToolResultText(reopened.getEntry(bigTool))).toBe(payload);
			reopened.releaseIdleCaches();
			expect(firstToolResultText(reopened.getEntry(bigTool))).toBe(payload);
			expect(reopened.getEntry(firstUser)?.type).toBe("message");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ToolExecutionComponent setters skip the renderers when the value is unchanged", () => {
		let callCount = 0;
		let resultCount = 0;
		const row = new ToolExecutionComponent(
			"custom_tool",
			"call-guard",
			{ q: 1 },
			{},
			{
				renderShell: "self",
				renderCall: () => {
					callCount += 1;
					return new Text("call", 0, 0);
				},
				renderResult: () => {
					resultCount += 1;
					return new Text("result", 0, 0);
				},
			},
			tui,
			"/",
		);
		row.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		const callsBefore = callCount;
		const resultsBefore = resultCount;

		// The constructor defaults: collapsed, images shown at 60 cells, output padding 1.
		row.setExpanded(false);
		row.setShowImages(true);
		row.setImageWidthCells(60);
		row.setOutputPad(1);
		expect(callCount).toBe(callsBefore);
		expect(resultCount).toBe(resultsBefore);

		row.setExpanded(true);
		expect(callCount).toBe(callsBefore + 1);
		expect(resultCount).toBe(resultsBefore + 1);
	});

	it("package manager exact-version fast path agrees with semver at its numeric limits", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-exact-semver-"));
		try {
			const manager = new DefaultPackageManager({
				cwd: dir,
				agentDir: dir,
				settingsManager: SettingsManager.inMemory(),
			});
			expect(parseNpmSource(manager, "npm:pkg@1.2.3")).toEqual({ pinned: true, range: "1.2.3" });
			expect(parseNpmSource(manager, "npm:pkg@^1.2.3")).toEqual({ pinned: false, range: ">=1.2.3 <2.0.0-0" });
			expect(parseNpmSource(manager, "npm:pkg@1.2.3-beta.1")).toEqual({ pinned: true, range: "1.2.3-beta.1" });
			// Number.MAX_SAFE_INTEGER is the largest component semver accepts.
			expect(parseNpmSource(manager, "npm:pkg@9007199254740991.0.0")).toEqual({
				pinned: true,
				range: "9007199254740991.0.0",
			});
			expect(parseNpmSource(manager, "npm:pkg@9007199254740992.0.0")).toEqual({ pinned: false, range: undefined });
			expect(parseNpmSource(manager, "npm:pkg@1.2.99999999999999999999")).toEqual({
				pinned: false,
				range: undefined,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// Last in this file: it enables every grammar for the rest of the module's lifetime.
	it("enables on-demand syntax-highlight grammars synchronously, with the same result as the async loader", async () => {
		expect(syntaxHighlight.supportsLanguage("dockerfile")).toBe(false);
		const eagerCount = syntaxHighlight.getHighlightLanguageCount();

		expect(syntaxHighlight.enableLazyHighlightLanguagesIfAvailable()).toBe(true);
		expect(syntaxHighlight.supportsLanguage("dockerfile")).toBe(true);
		const allCount = syntaxHighlight.getHighlightLanguageCount();
		expect(allCount).toBeGreaterThan(eagerCount);

		const theme = { keyword: (s: string) => `<kw>${s}</kw>` };
		const dockerfile = "FROM node:22\nRUN npm ci\n";
		const highlighted = syntaxHighlight.highlight(dockerfile, { language: "dockerfile", theme });
		expect(highlighted).toContain("<kw>FROM</kw>");

		// The async loader is a no-op afterwards and leaves the same grammars and output.
		await syntaxHighlight.loadAllHighlightLanguages();
		expect(syntaxHighlight.enableLazyHighlightLanguagesIfAvailable()).toBe(true);
		expect(syntaxHighlight.getHighlightLanguageCount()).toBe(allCount);
		expect(syntaxHighlight.highlight(dockerfile, { language: "dockerfile", theme })).toBe(highlighted);
	});
});
