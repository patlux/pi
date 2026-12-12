import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { clearImageCache, Image, setImageTranscoder } from "../src/components/image.ts";
import { Markdown } from "../src/components/markdown.ts";
import { Spacer } from "../src/components/spacer.ts";
import { Text } from "../src/components/text.ts";
import { fuzzyFilter, fuzzyMatch } from "../src/fuzzy.ts";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image.ts";
import { Container, getChildLinesPrefixMeta, isImmutableChildLines } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const plainTheme = {
	heading: (s: string) => s,
	link: (s: string) => s,
	linkUrl: (s: string) => s,
	code: (s: string) => s,
	codeBlock: (s: string) => s,
	codeBlockBorder: (s: string) => s,
	quote: (s: string) => s,
	quoteBorder: (s: string) => s,
	hr: (s: string) => s,
	listBullet: (s: string) => s,
	bold: (s: string) => s,
	italic: (s: string) => s,
	strikethrough: (s: string) => s,
	underline: (s: string) => s,
};

/** The component lines of the frame a TuiMainScreen rendered last (a private field). */
function previousRawLinesOf(tui: TuiMainScreen): readonly string[] {
	const lines: unknown = Reflect.get(tui, "previousRawLines");
	assert.ok(Array.isArray(lines));
	return lines;
}

/** The terminal lines of the frame a TuiMainScreen rendered last (a private field). */
function previousLinesOf(tui: TuiMainScreen): readonly string[] {
	const lines: unknown = Reflect.get(tui, "previousLines");
	assert.ok(Array.isArray(lines));
	return lines;
}

/** How many leading rows the next frame of a TuiMainScreen takes from the last one without comparing them. */
function sharedRowsOfNextFrame(tui: TuiMainScreen, width: number, height: number): number {
	const prepareFrame: unknown = Reflect.get(tui, "prepareFrame");
	assert.ok(typeof prepareFrame === "function");
	const frame: unknown = Reflect.apply(prepareFrame, tui, [width, height]);
	assert.ok(typeof frame === "object" && frame !== null);
	const sharedRows: unknown = Reflect.get(frame, "sharedRows");
	assert.ok(typeof sharedRows === "number");
	return sharedRows;
}

describe("TUI chat performance", () => {
	it("Markdown.setText keeps cached line array identity when text is unchanged", () => {
		const md = new Markdown("Hello **world**", 1, 0, plainTheme);
		const first = md.render(80);
		md.setText("Hello **world**");
		const second = md.render(80);
		assert.strictEqual(second, first);

		md.setText("Hello **updated**");
		const third = md.render(80);
		assert.notStrictEqual(third, first);
	});

	it("Markdown.setText still invalidates when a transform option is configured", () => {
		let suffix = " (streaming)";
		const md = new Markdown("Hello", 0, 0, plainTheme, undefined, {
			transform: (text) => text + suffix,
		});
		assert.ok(md.render(80).join("\n").includes("Hello (streaming)"));
		suffix = " (final)";
		md.setText("Hello");
		assert.ok(md.render(80).join("\n").includes("Hello (final)"));
	});

	it("visibleWidth still measures emoji accurately with lazy RGI emoji regex", () => {
		assert.strictEqual(visibleWidth("Hello"), 5);
		assert.strictEqual(visibleWidth("🚀"), 2);
		assert.strictEqual(visibleWidth("👨‍👩‍👧‍👦"), 2);
	});

	it("TuiMainScreen reuses unchanged scrollback lines across differential frames", async () => {
		const term = new VirtualTerminal(80, 10);
		const tui = new TuiMainScreen(term);
		const scrollback = new Text(Array.from({ length: 40 }, (_, i) => `scrollback line ${i}`).join("\n"), 0, 0);
		const tail = new Text("frame 0", 0, 0);
		tui.addChild(scrollback);
		tui.addChild(tail);

		tui.start();
		await term.waitForRender();
		assert.strictEqual(tui.fullRedraws, 1);

		const previousLinesBefore = (tui as unknown as { previousLines: string[] }).previousLines;
		const line0Before = previousLinesBefore[0];

		tail.setText("frame 1");
		tui.requestRender();
		await term.waitForRender();

		assert.strictEqual(tui.fullRedraws, 1);
		const previousLinesAfter = (tui as unknown as { previousLines: string[] }).previousLines;
		assert.strictEqual(previousLinesAfter[0], line0Before);
		assert.ok(term.getViewport().join("\n").includes("frame 1"));
		tui.stop();
	});

	it("Spacer caches rendered line array identity until invalidated or resized", () => {
		const spacer = new Spacer(2);
		const first = spacer.render(80);
		assert.deepStrictEqual(first, ["", ""]);
		assert.strictEqual(spacer.render(80), first);
		assert.strictEqual(spacer.render(120), first);

		spacer.setLines(2);
		assert.strictEqual(spacer.render(80), first);

		spacer.setLines(3);
		const resized = spacer.render(80);
		assert.deepStrictEqual(resized, ["", "", ""]);
		assert.notStrictEqual(resized, first);
		assert.strictEqual(spacer.render(80), resized);

		spacer.invalidate();
		const afterInvalidate = spacer.render(80);
		assert.notStrictEqual(afterInvalidate, resized);
		assert.deepStrictEqual(afterInvalidate, ["", "", ""]);
	});

	describe("Image cache clearing and byte bounds", () => {
		const pngHeader = Buffer.alloc(24);
		pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		pngHeader.writeUInt32BE(20, 16);
		pngHeader.writeUInt32BE(20, 20);
		const smallPng = pngHeader.toString("base64");

		beforeEach(() => {
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
			setCellDimensions({ widthPx: 10, heightPx: 10 });
		});

		afterEach(() => {
			setImageTranscoder(undefined);
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		});

		it("clearImageCache evicts cached transcoded PNGs", () => {
			let calls = 0;
			setImageTranscoder(() => {
				calls += 1;
				return smallPng;
			});

			new Image("source-jpeg-a", "image/jpeg", { fallbackColor: (s) => s }).render(80);
			new Image("source-jpeg-a", "image/jpeg", { fallbackColor: (s) => s }).render(80);
			assert.strictEqual(calls, 1);

			clearImageCache();
			new Image("source-jpeg-a", "image/jpeg", { fallbackColor: (s) => s }).render(80);
			assert.strictEqual(calls, 2);
		});

		it("evicts oldest cache entries when total cached PNG bytes exceed the budget", () => {
			const bigPng = `${smallPng}${"A".repeat(9 * 1024 * 1024)}`;
			const seen: string[] = [];
			setImageTranscoder((data) => {
				seen.push(data);
				return bigPng;
			});

			new Image("img-1", "image/jpeg", { fallbackColor: (s) => s }).render(80);
			new Image("img-2", "image/jpeg", { fallbackColor: (s) => s }).render(80);
			// img-1 + img-2 (~18 MiB) exceeds the 16 MiB cap, so img-1 was evicted.
			new Image("img-1", "image/jpeg", { fallbackColor: (s) => s }).render(80);
			assert.strictEqual(seen.filter((s) => s === "img-1").length, 2);
		});
	});

	it("Container cascades unchangedPrefixLines metadata across nested containers and TuiMainScreen diffs only past the shared prefix", async () => {
		const term = new VirtualTerminal(80, 10);
		const tui = new TuiMainScreen(term);
		const chat = new Container();
		for (let i = 0; i < 30; i++) {
			chat.addChild(new Text(`history row ${i}`, 0, 0));
		}
		const live = new Text("streaming v1", 0, 0);
		chat.addChild(live);
		tui.addChild(chat);

		tui.start();
		await term.waitForRender();
		const firstRaw = previousRawLinesOf(tui);
		const firstLines = previousLinesOf(tui);
		assert.ok(isImmutableChildLines(firstRaw));

		live.setText("streaming v2\nsecond line");
		tui.requestRender();
		await term.waitForRender();

		const secondRaw = previousRawLinesOf(tui);
		const secondLines = previousLinesOf(tui);
		const meta = getChildLinesPrefixMeta(secondRaw);
		assert.strictEqual(meta?.previousLinesRef, firstRaw);
		assert.strictEqual(meta?.unchangedPrefixLines, 30);
		assert.notStrictEqual(secondLines, firstLines);
		assert.strictEqual(tui.fullRedraws, 1);
		assert.ok(term.getViewport().join("\n").includes("second line"));

		// From the third frame on, a streaming frame is filled into the array of the frame before last: it
		// holds the shared rows already, so no array of the transcript's length is made or copied.
		live.setText("streaming v3\nsecond line\nthird line");
		tui.requestRender();
		await term.waitForRender();
		assert.strictEqual(previousLinesOf(tui), firstLines);
		assert.deepStrictEqual(previousLinesOf(tui).slice(0, 30), secondLines.slice(0, 30));
		live.setText("streaming v4\nsecond line");
		tui.requestRender();
		await term.waitForRender();
		assert.strictEqual(previousLinesOf(tui), secondLines);
		assert.strictEqual(previousLinesOf(tui).length, 32);
		assert.strictEqual(tui.fullRedraws, 1);
		assert.ok(term.getViewport().join("\n").includes("streaming v4"));

		// 32 lines on a 10-row screen leave 22 rows above it. The next frame shares its first 30 lines with this
		// one, so it takes those 22 rows from it and starts its diff below them.
		live.setText("streaming v5\nsecond line");
		assert.strictEqual(sharedRowsOfNextFrame(tui, 80, 10), 22);
		// Without a change the components return last frame's array: every row above the screen is shared.
		tui.requestRender();
		await term.waitForRender();
		assert.strictEqual(sharedRowsOfNextFrame(tui, 80, 10), 22);
		assert.strictEqual(tui.fullRedraws, 1);
		assert.ok(term.getViewport().join("\n").includes("streaming v5"));
		tui.stop();
	});

	it("renderChildLines preserves exact lines when a nested container updates inside a multi-child container", () => {
		const chat = new Container();

		const assistant = new Container();
		assistant.addChild(new Spacer(1));
		assistant.addChild(new Text("Thinking...", 1, 0));
		chat.addChild(assistant);

		const tool = new Container();
		tool.addChild(new Spacer(1));
		const box = new Box(1, 1, (s) => `[PENDING]${s}[/PENDING]`);
		const toolCall = new Text("plan Update plan (5/5 done)", 0, 0);
		const toolResult = new Text("Running...\nline 2", 0, 0);
		box.addChild(toolCall);
		box.addChild(toolResult);
		tool.addChild(box);
		chat.addChild(tool);

		const assertMatchesFresh = () => {
			const incremental = chat.render(48);
			const fresh = new Container();
			for (const child of chat.children) fresh.addChild(child);
			const expected = fresh.render(48);
			assert.deepStrictEqual(incremental, expected);
			return incremental;
		};

		// Frame 1: pending tool with streaming result.
		assertMatchesFresh();

		// Frame 2: tool completes (result clears, bg switches pending -> success).
		// Inner tool Container has unchangedPrefixLines = 1 (its Spacer(1)) while firstDiff > 0 in chat.
		box.removeChild(toolResult);
		box.setBgFn((s) => `[GREEN]${s}[/GREEN]`);
		const f2 = assertMatchesFresh();
		assert.strictEqual(getChildLinesPrefixMeta(f2)?.unchangedPrefixLines, 3);

		// Frame 3: subsequent entry (e.g. chat-timestamp) appended after the tool box.
		// Bottom green padding of the tool box must remain intact.
		const timestamp = new Container();
		timestamp.addChild(new Spacer(1));
		timestamp.addChild(new Text("Mo 07.12. 11:25 · Pi", 1, 0));
		chat.addChild(timestamp);
		const f3 = assertMatchesFresh();
		const greenRows = f3.filter((line) => line.startsWith("[GREEN]"));
		assert.strictEqual(greenRows.length, 3);

		// Multi-line unchanged prefix inside a nested container (K > 1) at index 0 and index > 0.
		const outer = new Container();
		const nested = new Container();
		nested.addChild(new Text("lead 1", 0, 0));
		nested.addChild(new Text("lead 2", 0, 0));
		const mutable = new Text("tail v1", 0, 0);
		nested.addChild(mutable);
		const footer = new Text("footer", 0, 0);
		outer.addChild(nested);
		outer.addChild(footer);

		const o1 = outer.render(40);
		assert.strictEqual(o1.length, 4);

		mutable.setText("tail v2\ntail v2b");
		const o2 = outer.render(40);
		const o2Fresh = new Container();
		o2Fresh.addChild(nested);
		o2Fresh.addChild(footer);
		assert.deepStrictEqual(o2, o2Fresh.render(40));
		assert.strictEqual(getChildLinesPrefixMeta(o2)?.unchangedPrefixLines, 2);

		// Appending another child after a multi-line nested update must keep every tail line intact.
		const extra = new Text("after", 0, 0);
		outer.addChild(extra);
		const o3 = outer.render(40);
		o2Fresh.addChild(extra);
		assert.deepStrictEqual(o3, o2Fresh.render(40));
	});

	it("renderChildLines drops superseded prefix metadata so animated widgets cannot form a WeakMap chain", async () => {
		const container = new Container();
		container.addChild(new Spacer(1));
		let tick = 0;
		container.addChild({
			render: () => [`spinner ${tick}`],
			invalidate: () => {},
		});

		const frame1 = container.render(80);
		tick = 1;
		const frame2 = container.render(80);
		tick = 2;
		const frame3 = container.render(80);

		const meta3 = getChildLinesPrefixMeta(frame3);
		assert.strictEqual(meta3?.unchangedPrefixLines, 1);
		assert.strictEqual(meta3?.previousLinesRef, frame2);
		// Superseded frame metadata must not chain back to older frames (O(N^2) WeakMap GC regression).
		assert.strictEqual(getChildLinesPrefixMeta(frame2), undefined);
		assert.strictEqual(getChildLinesPrefixMeta(frame1), undefined);

		// Multi-frame cascading through nested containers must keep working after earlier frames are dropped.
		const outer = new Container();
		const inner = new Container();
		inner.addChild(new Spacer(1));
		let innerTick = 0;
		inner.addChild({
			render: () => [`inner ${innerTick}`],
			invalidate: () => {},
		});
		outer.addChild(new Text("header", 0, 0));
		outer.addChild(inner);

		outer.render(80);
		innerTick = 1;
		const outer2 = outer.render(80);
		innerTick = 2;
		const outer3 = outer.render(80);
		assert.strictEqual(getChildLinesPrefixMeta(outer3)?.unchangedPrefixLines, 2);
		assert.strictEqual(getChildLinesPrefixMeta(outer3)?.previousLinesRef, outer2);
		assert.strictEqual(getChildLinesPrefixMeta(outer2), undefined);

		// Verify prior frames are actually collectable when a GC hook is exposed (Bun or node --expose-gc).
		const churn = new Container();
		churn.addChild(new Spacer(1));
		let churnTick = 0;
		churn.addChild({
			render: () => [`churn ${churnTick}`],
			invalidate: () => {},
		});
		const createWeakRefToFirstFrame = (): WeakRef<readonly string[]> => new WeakRef(churn.render(80));
		const firstFrameRef = createWeakRefToFirstFrame();
		for (let i = 1; i <= 20; i++) {
			churnTick = i;
			churn.render(80);
		}
		// ECMAScript WeakRef keeps targets alive until ClearKeptObjects runs at the end of the turn.
		await new Promise<void>((resolve) => setImmediate(resolve));
		const bunRuntime: unknown = Reflect.get(globalThis, "Bun");
		if (typeof bunRuntime === "object" && bunRuntime !== null) {
			const bunGc: unknown = Reflect.get(bunRuntime, "gc");
			if (typeof bunGc === "function") {
				bunGc.call(bunRuntime, true);
				assert.strictEqual(firstFrameRef.deref(), undefined);
			}
		} else {
			const nodeGc: unknown = Reflect.get(globalThis, "gc");
			if (typeof nodeGc === "function") {
				nodeGc();
				assert.strictEqual(firstFrameRef.deref(), undefined);
			}
		}
	});

	it("Markdown incremental sealed-prefix lexing matches fresh lexing across streaming edge cases", () => {
		const docs = [
			"Intro with [ref][1].\n\n## Middle\n\nBody text.\n\n[1]: https://example.com\n",
			"## Head\n\n- item 1\n- item 2\n\n- item 3\n\nAfter.\n",
			"Intro.\n\n````md\n```ts\nconst a = 1;\n```\n````\n\nAfter.\n",
			"Para 1.\n\n<!-- hidden\ncomment -->\n\nPara 2.\n",
			"Before.\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nAfter.\n",
			// An unclosed inline tag changes how later blocks lex, so no prefix may be sealed while one is open.
			"A <a href=x>open\n\nwww.example.com\n\n</a> www.example.org\n\nB <pre>raw\n\n*not em*\n\n</pre> *em*\n\nEnd.\n",
		];
		for (const doc of docs) {
			const incremental = new Markdown("", 1, 0, plainTheme);
			for (let i = 1; i <= doc.length; i += 2) {
				const slice = doc.slice(0, i);
				incremental.setText(slice);
				assert.deepStrictEqual(incremental.render(80), new Markdown(slice, 1, 0, plainTheme).render(80));
			}
			incremental.setText(doc);
			assert.deepStrictEqual(incremental.render(80), new Markdown(doc, 1, 0, plainTheme).render(80));
		}
	});

	// Expected values are upstream's output. An unterminated CSI runs on to its next final byte (m, G, K, H or J),
	// so it can swallow text and other codes; the fast paths must read such a code as upstream's scan does.
	it("utils fast paths track malformed escape sequences as upstream does", () => {
		// `\x1b[?25l wide \x1b[4m` is one code. It ends in an SGR that turns underline on.
		assert.deepStrictEqual(wrapTextWithAnsi("\x1b[?25l wide \x1b[4munder lined text", 6), [
			"\x1b[?25l wide \x1b[4munder\x1b[24m",
			"\x1b[4mlined\x1b[24m",
			"\x1b[4mtext",
		]);
		// A one-character URL closed by BEL has the length of a hyperlink close ended by ST.
		assert.deepStrictEqual(wrapTextWithAnsi("\x1b]8;;X\x07one two three\x1b]8;;\x07", 5), [
			"\x1b]8;;X\x07one\x1b]8;;\x07",
			"\x1b]8;;X\x07two\x1b]8;;\x07",
			"\x1b]8;;X\x07three\x1b]8;;\x07",
		]);
		// The hyperlink introducer is inside the unterminated CSI before it: no hyperlink is open at the cut.
		assert.strictEqual(
			truncateToWidth("ab\x1b[\x1b]8;;https://e.x\x1b\\\x1b[1mcdefgh", 4, "…"),
			"ab\x1b[\x1b]8;;https://e.x\x1b\\\x1b[1mc\x1b[0m…\x1b[0m",
		);
	});

	it("utils fast paths preserve exact ANSI, tab, umlaut, emoji, and combining-mark semantics", () => {
		const styled = "\x1b[38;2;130;170;255mexport\x1b[0m \x1b[2mäöüß•\x1b[0m\t🚀";
		assert.strictEqual(visibleWidth(styled), 17);
		assert.strictEqual(visibleWidth("a\u0301b"), 2);
		assert.strictEqual(truncateToWidth("\x1b[31mabcdef\x1b[32mghij\x1b[0m", 7), "\x1b[31mabcd\x1b[0m...\x1b[0m");
		assert.strictEqual(truncateToWidth("abcdefg\u0301hij", 8), "abcde\x1b[0m...\x1b[0m");
		assert.strictEqual(
			truncateToWidth("\x1b]8;;https://example.com\x07Click here\x1b]8;;\x07 — äöüß 🚀 CJK 日本語", 23),
			"\x1b]8;;https://example.com\x07Click here\x1b]8;;\x07 — äöüß 🚀\x1B[0m...\x1B[0m",
		);
		assert.strictEqual(sliceByColumn("\x1b[31mab\x1b[32mcd\x1b[0m", 1, 2), "\x1b[31mb\x1b[32mc");
		assert.strictEqual(sliceByColumn("a\x1b[32m中b", 2, 2, true), "\x1b[32mb");
		assert.deepStrictEqual(wrapTextWithAnsi("one two three four five", 9), ["one two", "three", "four five"]);
		// Styled ANSI + underline + OSC 8 + Latin/punctuation + tabs fast wrap
		assert.deepStrictEqual(wrapTextWithAnsi("\x1b[4mhello world\x1b[24m", 5), [
			"\x1b[4mhello\x1b[24m",
			"\x1b[4mworld\x1b[24m",
		]);
		assert.deepStrictEqual(wrapTextWithAnsi("\x1b]8;;https://a.b\x07foo bar\x1b]8;;\x07", 3), [
			"\x1b]8;;https://a.b\x07foo\x1b]8;;\x07",
			"\x1b]8;;https://a.b\x07bar\x1b]8;;\x07",
		]);
		assert.deepStrictEqual(wrapTextWithAnsi("\tindented\täöüß • text", 14), ["\tindented", "äöüß • text"]);
		// Width 0 must not loop infinitely
		assert.ok(Array.isArray(wrapTextWithAnsi("hello", 0)));
	});

	it("Markdown sealedRendered prefix cache reuses completed blocks across streaming, resize, and duplicate blocks", () => {
		let highlightCalls = 0;
		const refTheme = {
			...plainTheme,
			highlightCode: (code: string) => code.split("\n").map((l) => `[HL:${l}]`),
		};
		const hlTheme = {
			...plainTheme,
			highlightCode: (code: string) => {
				highlightCalls++;
				return code.split("\n").map((l) => `[HL:${l}]`);
			},
		};
		const md = new Markdown("", 1, 0, hlTheme);
		const prefix = "## Section 1\n\nRepeated paragraph.\n\n```ts\nconst x = 1;\n```\n\n";
		md.setText(`${prefix}Streaming tail a`);
		const r1 = md.render(80);
		assert.strictEqual(highlightCalls, 1);

		// Subsequent streaming deltas reuse the sealed rendered prefix without re-highlighting.
		md.setText(`${prefix}Streaming tail a b c`);
		const r2 = md.render(80);
		assert.strictEqual(highlightCalls, 1);
		assert.deepStrictEqual(r2, new Markdown(`${prefix}Streaming tail a b c`, 1, 0, refTheme).render(80));

		// Duplicate block in the suffix must match fresh render even with different nextTokenType.
		const withDup = `${prefix}Repeated paragraph.`;
		md.setText(withDup);
		assert.deepStrictEqual(md.render(80), new Markdown(withDup, 1, 0, refTheme).render(80));
		assert.strictEqual(highlightCalls, 1);

		// Resize preserves highlightedCode inside sealedRendered.blocks.
		const rResized = md.render(50);
		assert.strictEqual(highlightCalls, 1);
		assert.deepStrictEqual(rResized, new Markdown(withDup, 1, 0, refTheme).render(50));

		// invalidate() clears sealedRendered and forces fresh highlighting on next render.
		md.invalidate();
		md.render(50);
		assert.strictEqual(highlightCalls, 2);
		assert.ok(r1.length > 0);
	});

	it("fuzzyFilter orders penalized matches exactly like the reference algorithm", () => {
		interface Item {
			text: string;
			penalty: number;
		}

		// The straightforward algorithm: score every token in order, add the penalty, stable-sort by score.
		function referenceFilter(
			items: Item[],
			query: string,
			calls: string[],
			getPenalty?: (item: Item) => number,
		): Item[] {
			if (!query.trim()) return items;
			const tokens = query
				.trim()
				.split(/[\s/]+/)
				.filter((token) => token.length > 0);
			if (tokens.length === 0) return items;
			const results: { item: Item; totalScore: number }[] = [];
			for (const item of items) {
				calls.push(`text:${item.text}`);
				let totalScore = 0;
				let allMatch = true;
				for (const token of tokens) {
					const match = fuzzyMatch(token, item.text);
					if (!match.matches) {
						allMatch = false;
						break;
					}
					totalScore += match.score;
				}
				if (!allMatch) continue;
				if (getPenalty) {
					calls.push(`penalty:${item.text}`);
					totalScore += getPenalty(item);
				}
				results.push({ item, totalScore });
			}
			results.sort((a, b) => a.totalScore - b.totalScore);
			return results.map((result) => result.item);
		}

		const providers = ["openrouter", "anthropic", "github-copilot", "opencode-go", "llama"];
		const families = ["claude-opus-5", "gpt-6.1-terra", "qwen3.8-27b", "kimi-k3", "Gemini-3 Pro"];
		const penalties = [0, 40, -3.5, 20, Number.POSITIVE_INFINITY, 0.1, Number.NaN, Number.NEGATIVE_INFINITY];
		const items: Item[] = [];
		for (let i = 0; i < 160; i++) {
			const provider = providers[i % providers.length];
			const family = families[(i * 7) % families.length];
			items.push({ text: `${provider} ${provider}/${family}-${i % 13}`, penalty: (i * 37) % 50 });
		}

		const queries = ["opus", "3b", "qwen", "k3", "open opus", "claude 5", "gpt terra 6", "go/kimi k3 1", "zzz", " "];
		const penaltyKinds: Array<((item: Item, index: number) => number) | undefined> = [
			undefined,
			(item) => item.penalty,
			// Every tenth match gets a special value: an infinity or NaN must not change which path sorts.
			(item, index) =>
				index % 10 === 9 ? (penalties[Math.floor(index / 10) % penalties.length] ?? 0) : item.penalty,
		];

		for (const query of queries) {
			for (const penaltyKind of penaltyKinds) {
				let expectedIndex = 0;
				let actualIndex = 0;
				const expectedCalls: string[] = [];
				const actualCalls: string[] = [];
				const expected = referenceFilter(
					items,
					query,
					expectedCalls,
					penaltyKind ? (item) => penaltyKind(item, expectedIndex++) : undefined,
				);
				const actual = fuzzyFilter(
					items,
					query,
					(item) => {
						actualCalls.push(`text:${item.text}`);
						return item.text;
					},
					penaltyKind
						? (item) => {
								actualCalls.push(`penalty:${item.text}`);
								return penaltyKind(item, actualIndex++);
							}
						: undefined,
				);
				const label = `query ${JSON.stringify(query)}`;
				assert.deepStrictEqual(
					actual.map((item) => item.text),
					expected.map((item) => item.text),
					label,
				);
				// The penalty is read once per match, after that item's text and before the next item's.
				assert.deepStrictEqual(actualCalls, expectedCalls, label);
			}
		}

		// The filter uses NaN internally for "no match", so a NaN penalty must neither drop the item nor take
		// the "already sorted" shortcut: a NaN comparison leaves the order to the engine's sort (V8 keeps
		// these sequences, JavaScriptCore moves items), and the reference sorts in the same engine.
		const nan = Number.NaN;
		for (const sequence of [
			[5, nan, 3, nan, 1],
			[nan, 2, nan, 1, nan, 0],
			[1, nan, nan, 0, nan, -1, 4],
		]) {
			const sameText = sequence.map((penalty) => ({ text: "claude-opus", penalty }));
			const expected = referenceFilter(sameText, "opus", [], (item) => item.penalty);
			const actual = fuzzyFilter(
				sameText,
				"opus",
				(item) => item.text,
				(item) => item.penalty,
			);
			assert.strictEqual(actual.length, expected.length);
			for (let i = 0; i < expected.length; i++) {
				assert.strictEqual(actual[i], expected[i], `penalties ${sequence.join(",")} at ${i}`);
			}
		}
	});
});
