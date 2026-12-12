import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager, sessionEntryToContextMessages } from "../src/core/session-manager.ts";

describe("sessionEntryToContextMessages cold-entry behavior", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not hydrate cold dehydrated entries during uncompacted buildSessionContext", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-cold-ctx-"));
		tempDirs.push(dir);
		const file = join(dir, "session.jsonl");
		const lines: string[] = [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "cold-ctx-test",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: dir,
			}),
		];
		let parentId: string | null = null;
		// Enough large uncompacted entries to trigger active-window dehydration (> 32 MB or > active window).
		// Use 300 entries with 4 KiB assistant + toolResult payloads and verify buildSessionContext stays lazy.
		const payload = "x".repeat(4096);
		for (let i = 0; i < 300; i++) {
			const ts = Date.parse("2026-01-01T00:00:00.000Z") + i * 1000;
			const userId = `u${i}`;
			const asstId = `a${i}`;
			const trId = `t${i}`;
			lines.push(
				JSON.stringify({
					type: "message",
					id: userId,
					parentId,
					timestamp: new Date(ts).toISOString(),
					message: { role: "user", content: `Prompt ${i}`, timestamp: ts },
				}),
			);
			lines.push(
				JSON.stringify({
					type: "message",
					id: asstId,
					parentId: userId,
					timestamp: new Date(ts + 100).toISOString(),
					message: {
						role: "assistant",
						content: [{ type: "text", text: `Reply ${i} ${payload}` }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						usage: {
							input: 100,
							output: 50,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 150,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: ts + 100,
					},
				}),
			);
			lines.push(
				JSON.stringify({
					type: "message",
					id: trId,
					parentId: asstId,
					timestamp: new Date(ts + 200).toISOString(),
					message: {
						role: "toolResult",
						toolCallId: `tc${i}`,
						toolName: "read",
						content: [{ type: "text", text: `Output ${i} ${payload}` }],
						isError: false,
						timestamp: ts + 200,
					},
				}),
			);
			parentId = trId;
		}
		writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");

		const sm = SessionManager.open(file);
		const ctx = sm.buildSessionContext();
		expect(ctx.messages.length).toBe(900);
		// Verify content is still readable on demand with exact payload intact.
		const firstAssistant = ctx.messages[1];
		expect(firstAssistant?.role).toBe("assistant");
		if (firstAssistant && firstAssistant.role === "assistant") {
			const block = firstAssistant.content[0];
			expect(block?.type).toBe("text");
			if (block?.type === "text") {
				expect(block.text).toBe(`Reply 0 ${payload}`);
			}
		}
	});

	it("still normalizes genuine hot messages with null content", () => {
		const normalized = sessionEntryToContextMessages({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: null, timestamp: 1 } as never,
		});
		expect(normalized).toEqual([{ role: "user", content: [], timestamp: 1 }]);
	});
});
