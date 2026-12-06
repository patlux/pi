#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binaryArg = process.argv[2];
if (!binaryArg || process.argv.length !== 3) {
	console.error("Usage: node scripts/smoke-test-fork-binary.mjs <pi-binary>");
	process.exit(1);
}

const binary = resolve(binaryArg);
const tempDir = mkdtempSync(join(tmpdir(), "pi-fork-binary-smoke-"));

function createColdSessionFixture(sessionPath, cwd) {
	const coldPayload = `COLD_REHYDRATION_MARKER_${"x".repeat(320_000)}`;
	const lines = [
		{
			type: "session",
			version: 3,
			id: "01a20000-0000-7000-8000-000000000001",
			timestamp: "2026-12-06T00:00:00.000Z",
			cwd,
		},
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-06T00:00:01.000Z",
			message: { role: "user", content: "initial prompt", timestamp: 1_700_000_001_000 },
		},
		{
			type: "message",
			id: "t1",
			parentId: "u1",
			timestamp: "2026-12-06T00:00:02.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: coldPayload }],
				isError: false,
				timestamp: 1_700_000_002_000,
			},
		},
		{
			type: "message",
			id: "u2",
			parentId: "t1",
			timestamp: "2026-12-06T00:00:03.000Z",
			message: { role: "user", content: "active question", timestamp: 1_700_000_003_000 },
		},
		{
			type: "compaction",
			id: "c1",
			parentId: "u2",
			timestamp: "2026-12-06T00:00:04.000Z",
			summary: "Compacted earlier context",
			firstKeptEntryId: "u2",
			tokensBefore: 120_000,
		},
		{
			type: "message",
			id: "a2",
			parentId: "c1",
			timestamp: "2026-12-06T00:00:05.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ACTIVE_ANSWER_MARKER" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1_700_000_005_000,
			},
		},
	];
	writeFileSync(sessionPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

async function runRpcCheck(sessionPath, env, cwd, extraArgs = []) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(
			binary,
			["--mode", "rpc", "--session", sessionPath, "--no-skills", "--no-prompt-templates", "--no-themes", ...extraArgs],
			{ cwd, env, stdio: ["pipe", "pipe", "pipe"] },
		);

		let stdout = "";
		let stderr = "";
		const responses = new Map();
		const timeout = setTimeout(() => {
			child.kill();
			reject(new Error(`RPC smoke test timed out.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, 20_000);

		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
			for (const line of stdout.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed.startsWith("{")) continue;
				try {
					const parsed = JSON.parse(trimmed);
					if (parsed.type === "response" && parsed.id) {
						responses.set(parsed.id, parsed);
					}
				} catch {
					// Ignore partial lines.
				}
			}
			if (responses.has("state") && responses.has("messages")) {
				clearTimeout(timeout);
				child.stdin.end();
				child.kill();
				resolvePromise({ responses, stderr });
			}
		});

		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});

		child.on("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});

		child.on("close", (code) => {
			if (!responses.has("state") || !responses.has("messages")) {
				clearTimeout(timeout);
				reject(new Error(`RPC exited (${code}) before responding.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
			}
		});

		child.stdin.write(`${JSON.stringify({ id: "state", type: "get_state" })}\n`);
		child.stdin.write(`${JSON.stringify({ id: "messages", type: "get_messages" })}\n`);
	});
}

try {
	const homeDir = join(tempDir, "home");
	const workDir = join(tempDir, "work");
	const sessionPath = join(tempDir, "cold-session.jsonl");
	const htmlPath = join(tempDir, "exported.html");
	const extPath = join(tempDir, "highlight-smoke-ext.ts");

	mkdirSync(homeDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	createColdSessionFixture(sessionPath, workDir);

	const env = {
		...process.env,
		HOME: homeDir,
		USERPROFILE: homeDir,
		PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
		PI_OFFLINE: "1",
		PI_TELEMETRY: "0",
		PI_SKIP_VERSION_CHECK: "1",
		MIMALLOC_PURGE_DELAY: "0",
	};

	// 1. Verify lazy HTML export + cold entry rehydration inside standalone binary.
	execFileSync(binary, ["--export", sessionPath, htmlPath], { cwd: workDir, env, encoding: "utf8" });
	const exportedHtml = readFileSync(htmlPath, "utf8");
	const sessionDataMatch = exportedHtml.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
	if (!sessionDataMatch) {
		throw new Error("HTML export is missing the embedded session-data payload");
	}
	const decodedSessionJson = Buffer.from(sessionDataMatch[1], "base64").toString("utf8");
	if (
		!decodedSessionJson.includes("ACTIVE_ANSWER_MARKER") ||
		!decodedSessionJson.includes("COLD_REHYDRATION_MARKER_")
	) {
		throw new Error("HTML export did not preserve both active and cold-dehydrated session entries");
	}

	// 2. Verify RPC open of cold-dehydrated session + extension highlighting using bundled highlight.js.
	writeFileSync(
		extPath,
		[
			'import { highlightCode, initTheme } from "@earendil-works/pi-coding-agent";',
			"export default function () {",
			'\tinitTheme("dark");',
			'\tconst highlighted = highlightCode("export const answer = 42;", "typescript");',
			'\tif (!highlighted.join("\\n").includes("answer")) {',
			'\t\tthrow new Error("Bundled syntax highlighter returned unexpected output");',
			"\t}",
			"}",
			"",
		].join("\n"),
		"utf8",
	);

	const { responses } = await runRpcCheck(sessionPath, env, workDir, ["--no-extensions", "-e", extPath]);
	const stateResp = responses.get("state");
	const messagesResp = responses.get("messages");
	if (!stateResp?.success || !messagesResp?.success) {
		throw new Error(`RPC check failed: ${JSON.stringify({ stateResp, messagesResp })}`);
	}
	const serializedMessages = JSON.stringify(messagesResp.data);
	if (!serializedMessages.includes("ACTIVE_ANSWER_MARKER") || !serializedMessages.includes("Compacted earlier context")) {
		throw new Error(`RPC active messages missing expected entries: ${serializedMessages.slice(0, 300)}`);
	}

	console.log("PI_FORK_BINARY_SMOKE_OK");
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
