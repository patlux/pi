import { eastAsianWidth } from "get-east-asian-width";

// segmenters (shared instance)
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * Get the shared grapheme segmenter instance.
 */
export function getGraphemeSegmenter(): Intl.Segmenter {
	return graphemeSegmenter;
}

/**
 * Get the shared word segmenter instance.
 */
export function getWordSegmenter(): Intl.Segmenter {
	return wordSegmenter;
}

/**
 * Check if a grapheme cluster (after segmentation) could possibly be an RGI emoji.
 * This is a fast heuristic to avoid the expensive rgiEmojiRegex test.
 * The tested Unicode blocks are deliberately broad to account for future
 * Unicode additions.
 */
function couldBeEmoji(segment: string): boolean {
	const cp = segment.codePointAt(0)!;
	return (
		(cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji and Pictograph
		(cp >= 0x2300 && cp <= 0x23ff) || // Misc technical
		(cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols, dingbats
		(cp >= 0x2b50 && cp <= 0x2b55) || // Specific stars/circles
		segment.includes("\uFE0F") || // Contains VS16 (emoji presentation selector)
		segment.length > 2 // Multi-codepoint sequences (ZWJ, skin tones, etc.)
	);
}

// Regexes for character classification (same as string-width library)
const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;
const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;
const nonPrintingCharRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$/v;
const markCharRegex = /^\p{Mark}$/v;
// Marks that terminals allocate cells for when attached to a base character.
// This includes Unicode spacing marks and non-spacing exceptions in legacy wcwidth tables.
const terminalSpacingMarkRegex =
	/^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;
let rgiEmojiRegex: RegExp | undefined;
function getRgiEmojiRegex(): RegExp {
	rgiEmojiRegex ??= /^\p{RGI_Emoji}$/v;
	return rgiEmojiRegex;
}

// Cache for non-ASCII strings
const WIDTH_CACHE_SIZE = 512;
const widthCache = new Map<string, number>();

export const cjkBreakRegex =
	/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

// CJK letters remain part of words and paths; only punctuation can separate prose from completions.
export const cjkPunctuationRegex = new RegExp(
	`(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
	"u",
);
export const autocompleteSeparatorRegex = new RegExp(`(?:\\s|${cjkPunctuationRegex.source})`, "u");
export const autocompleteBoundaryRegex = new RegExp(`(?:^|${autocompleteSeparatorRegex.source})`, "u");

function isPrintableAscii(str: string): boolean {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return false;
		}
	}
	return true;
}

function isPrintableAsciiRange(str: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return false;
		}
	}
	return true;
}

/** Find the start index of the next valid ANSI/OSC/APC escape sequence at or after `from`, or `str.length`. */
function findNextAnsiStart(str: string, from: number): number {
	let idx = str.indexOf("\x1b", from);
	while (idx !== -1) {
		if (ansiCodeLength(str, idx) > 0) return idx;
		idx = str.indexOf("\x1b", idx + 1);
	}
	return str.length;
}

/** Find the end of a non-tab, non-ANSI text run starting at `from`. */
function findNextAnsiOrTab(str: string, from: number): number {
	const len = str.length;
	for (let i = from; i < len; i++) {
		const code = str.charCodeAt(i);
		if (code === 0x09) return i;
		if (code === 0x1b && ansiCodeLength(str, i) > 0) return i;
	}
	return len;
}

function truncateFragmentToWidth(text: string, maxWidth: number): { text: string; width: number } {
	if (maxWidth <= 0 || text.length === 0) {
		return { text: "", width: 0 };
	}

	if (isPrintableAscii(text)) {
		const clipped = text.slice(0, maxWidth);
		return { text: clipped, width: clipped.length };
	}

	const hasAnsi = text.includes("\x1b");
	const hasTabs = text.includes("\t");
	if (!hasAnsi && !hasTabs) {
		let result = "";
		let width = 0;
		for (const segment of graphemesOf(text)) {
			const w = graphemeWidth(segment);
			if (width + w > maxWidth) {
				break;
			}
			result += segment;
			width += w;
		}
		return { text: result, width };
	}

	let result = "";
	let width = 0;
	let i = 0;
	let pendingAnsi = "";

	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			const ansiLen = ansiCodeLength(text, i);
			if (ansiLen > 0) {
				pendingAnsi += text.slice(i, i + ansiLen);
				i += ansiLen;
				continue;
			}
		}

		if (code === 0x09) {
			if (width + 3 > maxWidth) {
				break;
			}
			if (pendingAnsi) {
				result += pendingAnsi;
				pendingAnsi = "";
			}
			result += "\t";
			width += 3;
			i++;
			continue;
		}

		const end = findNextAnsiOrTab(text, i);
		if (isPrintableAsciiRange(text, i, end)) {
			const avail = maxWidth - width;
			const runLen = end - i;
			if (runLen <= avail) {
				if (pendingAnsi) {
					result += pendingAnsi;
					pendingAnsi = "";
				}
				result += text.slice(i, end);
				width += runLen;
				i = end;
				continue;
			}
			if (avail > 0) {
				if (pendingAnsi) {
					result += pendingAnsi;
					pendingAnsi = "";
				}
				result += text.slice(i, i + avail);
				width += avail;
			}
			return { text: result, width };
		}

		for (const segment of graphemesOf(text.slice(i, end))) {
			const w = graphemeWidth(segment);
			if (width + w > maxWidth) {
				return { text: result, width };
			}
			if (pendingAnsi) {
				result += pendingAnsi;
				pendingAnsi = "";
			}
			result += segment;
			width += w;
		}
		i = end;
	}

	return { text: result, width };
}

function finalizeTruncatedResult(
	prefix: string,
	prefixWidth: number,
	ellipsis: string,
	ellipsisWidth: number,
	maxWidth: number,
	pad: boolean,
): string {
	const reset = "\x1b[0m";
	const hyperlinkClose = getActiveOsc8Close(prefix);
	const visibleWidth = prefixWidth + ellipsisWidth;
	let result: string;

	if (ellipsis.length > 0) {
		result = `${prefix}${hyperlinkClose}${reset}${ellipsis}${reset}`;
	} else {
		result = `${prefix}${hyperlinkClose}${reset}`;
	}

	return pad ? result + " ".repeat(Math.max(0, maxWidth - visibleWidth)) : result;
}

/**
 * Whether a UTF-16 unit always forms a grapheme cluster on its own: printable ASCII, Latin, Greek,
 * Cyrillic, punctuation, arrows, box drawing, symbols, kana, CJK ideographs and fullwidth forms. These ranges
 * hold no combining marks, joiners, variation selectors, Hangul jamo or surrogates, so no Unicode
 * grapheme rule can join two of them.
 */
function isStandaloneGraphemeUnit(code: number): boolean {
	if (code >= 0x20 && code <= 0x7e) return true;
	if (code >= 0xa0 && code <= 0x2ff) return code !== 0xad;
	// Greek and Cyrillic, without the Cyrillic combining marks U+0483..U+0489.
	if (code >= 0x370 && code <= 0x52f) return code < 0x483 || code > 0x489;
	if (code >= 0x2010 && code <= 0x2bff) {
		// Line and bidi controls, invisible operators and combining marks for symbols.
		return (
			!(code >= 0x2028 && code <= 0x202e) &&
			!(code >= 0x2060 && code <= 0x206f) &&
			!(code >= 0x20d0 && code <= 0x20ff)
		);
	}
	return (
		(code >= 0x3040 && code <= 0x3096) ||
		(code >= 0x30a0 && code <= 0x30ff) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xff01 && code <= 0xff60)
	);
}

function isStandaloneGraphemeRun(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (!isStandaloneGraphemeUnit(text.charCodeAt(i))) return false;
	}
	return true;
}

/**
 * Segment a run that contains complex units without JS generator overhead.
 * A standalone unit whose neighbours are standalone too is its own cluster, since no grapheme rule
 * joins two standalone units. Only the stretches between such units go through Intl.Segmenter.
 */
function segmentGraphemes(text: string): string[] {
	const len = text.length;
	const result: string[] = [];
	let complexStart = -1;
	let prevStandalone = true;
	let currStandalone = len === 0 ? true : isStandaloneGraphemeUnit(text.charCodeAt(0));
	for (let i = 0; i < len; i++) {
		const nextStandalone = i + 1 >= len ? true : isStandaloneGraphemeUnit(text.charCodeAt(i + 1));
		if (currStandalone && prevStandalone && nextStandalone) {
			if (complexStart >= 0) {
				for (const { segment } of graphemeSegmenter.segment(text.slice(complexStart, i))) {
					result.push(segment);
				}
				complexStart = -1;
			}
			result.push(text[i]!);
		} else if (complexStart < 0) {
			complexStart = i;
		}
		prevStandalone = currStandalone;
		currStandalone = nextStandalone;
	}
	if (complexStart >= 0) {
		for (const { segment } of graphemeSegmenter.segment(text.slice(complexStart))) {
			result.push(segment);
		}
	}
	return result;
}

/**
 * Grapheme clusters of a text run without ANSI codes. Standalone units are split per character:
 * Intl.Segmenter costs about 15x more than the slicing it serves, which made one non-ASCII
 * character slow down every row of a fullscreen frame.
 */
function graphemesOf(text: string): Iterable<string> {
	return isStandaloneGraphemeRun(text) ? text : segmentGraphemes(text);
}

// Widths of single non-ASCII BMP characters (bounded by 64K code units), standalone surrogate-pair emojis,
// and multi-unit clusters (e.g. ZWJ / VS16 emoji sequences).
const singleUnitWidths = new Map<number, number>();
const surrogatePairWidths = new Map<number, number>();
const MULTI_UNIT_WIDTH_CACHE_SIZE = 512;
const multiUnitWidths = new Map<string, number>();

/**
 * Whether `str[i..i+1]` is a Plane-1 standalone emoji surrogate pair (U+1F300..U+1FAFF excluding
 * Fitzpatrick skin-tone modifiers U+1F3FB..U+1F3FF and regional indicators U+1F1E6..U+1F1FF).
 * By UAX #29 these never join backward with standalone units, and never join forward when the
 * following unit is a standalone unit, emoji pair, tab, ANSI escape, or end-of-string.
 */
function isStandaloneEmojiPairAt(str: string, i: number, len: number): boolean {
	if (i + 1 >= len) return false;
	const hi = str.charCodeAt(i);
	if (hi === 0xd83d) {
		const lo = str.charCodeAt(i + 1);
		return lo >= 0xdc00 && lo <= 0xdfff;
	}
	if (hi === 0xd83c) {
		const lo = str.charCodeAt(i + 1);
		return lo >= 0xdf00 && lo <= 0xdffa;
	}
	if (hi === 0xd83e) {
		const lo = str.charCodeAt(i + 1);
		return lo >= 0xdc00 && lo <= 0xdeff;
	}
	return false;
}

function getSurrogatePairWidth(str: string, i: number): number {
	const key = (str.charCodeAt(i) << 16) | str.charCodeAt(i + 1);
	let width = surrogatePairWidths.get(key);
	if (width === undefined) {
		width = clusterWidth(str.slice(i, i + 2));
		surrogatePairWidths.set(key, width);
	}
	return width;
}

function isFastCjkBreakCode(code: number): boolean {
	return (
		(code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3041 && code <= 0x3096) || (code >= 0x30a0 && code <= 0x30ff)
	);
}

function getSingleUnitWidth(code: number): number {
	if (code >= 0x20 && code <= 0x7e) return 1;
	if (code >= 0xa1 && code <= 0x2ff && code !== 0xad) return 1;
	if (code === 0x09) return 3;
	if (isFastCjkBreakCode(code)) return 2;
	let width = singleUnitWidths.get(code);
	if (width === undefined) {
		width = clusterWidth(String.fromCharCode(code));
		singleUnitWidths.set(code, width);
	}
	return width;
}

/**
 * Calculate the terminal width of a single grapheme cluster.
 * Based on code from the string-width library, but includes a possible-emoji
 * check to avoid running the RGI_Emoji regex unnecessarily.
 */
function graphemeWidth(segment: string): number {
	if (segment.length === 1) {
		return getSingleUnitWidth(segment.charCodeAt(0));
	}
	let width = multiUnitWidths.get(segment);
	if (width === undefined) {
		width = clusterWidth(segment);
		if (multiUnitWidths.size >= MULTI_UNIT_WIDTH_CACHE_SIZE) {
			const firstKey = multiUnitWidths.keys().next().value;
			if (firstKey !== undefined) {
				multiUnitWidths.delete(firstKey);
			}
		}
		multiUnitWidths.set(segment, width);
	}
	return width;
}

function clusterWidth(segment: string): number {
	// Some marks occupy cells even without a base character.
	if (terminalSpacingMarkRegex.test(segment)) {
		return [...segment].length;
	}

	// Zero-width clusters
	if (zeroWidthRegex.test(segment)) {
		return 0;
	}

	// Emoji check with pre-filter
	if (couldBeEmoji(segment) && getRgiEmojiRegex().test(segment)) {
		return 2;
	}

	// Get base visible codepoint
	const base = segment.replace(leadingNonPrintingRegex, "");
	const cp = base.codePointAt(0);
	if (cp === undefined) {
		return 0;
	}

	// Regional indicator symbols (U+1F1E6..U+1F1FF) are often rendered as
	// full-width emoji in terminals, even when isolated during streaming.
	// Keep width conservative (2) to avoid terminal auto-wrap drift artifacts.
	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
		return 2;
	}

	let width = eastAsianWidth(cp);

	// Intl.Segmenter can group multiple terminal-spacing code points into one
	// grapheme. Count trailing visible code points that terminals may allocate
	// cells for: Indic consonants after marks, halfwidth/fullwidth forms, and
	// Thai/Lao AM vowels.
	let followsMark = false;
	const chars = [...base];
	for (const char of chars.slice(1)) {
		if (terminalSpacingMarkRegex.test(char)) {
			width += 1;
			followsMark = false;
		} else if (markCharRegex.test(char)) {
			followsMark = true;
		} else if (!nonPrintingCharRegex.test(char)) {
			const c = char.codePointAt(0)!;
			if (followsMark || (c >= 0xff00 && c <= 0xffef)) {
				// halfwidth + fullwidth forms
				width += eastAsianWidth(c);
			} else if (c === 0x0e33 || c === 0x0eb3) {
				width += 1;
			}
			followsMark = false;
		}
	}

	return width;
}

/**
 * Calculate the visible width of a string in terminal columns.
 */
export function visibleWidth(str: string): number {
	if (str.length === 0) {
		return 0;
	}

	// Fast path: printable ASCII, box drawing, block elements, tabs, and ANSI escape sequences.
	// Framed and styled lines avoid grapheme segmentation even when the whole-line cache misses.
	const simpleWidth = simpleVisibleWidth(str);
	if (simpleWidth !== -1) {
		return simpleWidth;
	}

	// Check cache
	const cached = widthCache.get(str);
	if (cached !== undefined) {
		return cached;
	}

	// Normalize: tabs to 3 spaces, strip ANSI escape codes
	let clean = str;
	if (str.includes("\t")) {
		clean = clean.replace(/\t/g, "   ");
	}
	let escapeIndex = clean.indexOf("\x1b");
	if (escapeIndex !== -1) {
		// Strip supported ANSI/OSC/APC escape sequences in one pass.
		// This covers CSI styling/cursor codes, OSC hyperlinks and prompt markers,
		// and APC sequences like CURSOR_MARKER.
		let stripped = "";
		let copyFrom = 0;
		while (escapeIndex !== -1) {
			const length = ansiCodeLength(clean, escapeIndex);
			if (length > 0) {
				stripped += clean.slice(copyFrom, escapeIndex);
				escapeIndex += length;
				copyFrom = escapeIndex;
			} else {
				escapeIndex++;
			}
			escapeIndex = clean.indexOf("\x1b", escapeIndex);
		}
		clean = stripped + clean.slice(copyFrom);
	}

	// Standalone units (Latin, arrows, box drawing, CJK, ...) skip Intl.Segmenter, so lines past the
	// cache size stay cheap; only stretches around marks, joiners and emoji are segmented.
	let width = 0;
	for (const segment of graphemesOf(clean)) {
		width += graphemeWidth(segment);
	}

	// Cache result
	if (widthCache.size >= WIDTH_CACHE_SIZE) {
		const firstKey = widthCache.keys().next().value;
		if (firstKey !== undefined) {
			widthCache.delete(firstKey);
		}
	}
	widthCache.set(str, width);

	return width;
}

/** Remove ANSI, OSC, and APC control sequences while preserving visible text. */
export function stripTerminalSequences(str: string): string {
	if (!str.includes("\x1b")) return str;
	let result = "";
	let i = 0;
	while (i < str.length) {
		const ansi = extractAnsiCode(str, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		result += str[i];
		i++;
	}
	return result;
}

function extractAnsiCodes(str: string): string {
	let result = "";
	let i = str.indexOf("\x1b");
	while (i !== -1) {
		const length = ansiCodeLength(str, i);
		if (length > 0) {
			result += str.substring(i, i + length);
			i += length;
		} else {
			i++;
		}
		i = str.indexOf("\x1b", i);
	}
	return result;
}

// Same character set as String.prototype.trim()
const WHITESPACE_REGEX = /\s/;

/**
 * Whether a token's visible text is only whitespace. Codes closing a styled word attach to the following space,
 * e.g. "\x1b[22m ", so they are skipped. Stops at the first visible non-whitespace text without allocating a
 * stripped copy, because styled words reach this check on every wrap.
 */
function isWhitespaceToken(token: string): boolean {
	let i = 0;
	while (i < token.length) {
		const code = token.charCodeAt(i);
		if (code === 0x1b) {
			const length = ansiCodeLength(token, i);
			if (length === 0) return false; // A lone ESC is visible text
			i += length;
		} else if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) {
			i++;
		} else if (code < 0x80 || !WHITESPACE_REGEX.test(token[i]!)) {
			return false;
		} else {
			i++;
		}
	}
	return true;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Replace each run of C0 and C1 control characters (ESC, BEL, newlines, ...) with one space. */
export function replaceControlCharacters(str: string): string {
	return str.replace(CONTROL_CHARACTERS, " ");
}

interface GraphemeCellRange {
	start: number;
	end: number;
}

/** Return the terminal-cell range occupied by the grapheme at a visible column. */
export function getGraphemeCellRange(line: string, column: number): GraphemeCellRange | undefined {
	let currentCol = 0;
	let i = 0;
	while (i < line.length) {
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		let textEnd = i;
		while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;
		const text = line.slice(i, textEnd);
		// Printable ASCII is one cell per character.
		if (isPrintableAscii(text)) {
			if (column >= currentCol && column < currentCol + text.length) return { start: column, end: column + 1 };
			currentCol += text.length;
			i = textEnd;
			continue;
		}
		for (const segment of graphemesOf(text)) {
			const width = graphemeWidth(segment);
			if (width > 0 && column >= currentCol && column < currentCol + width) {
				return { start: currentCol, end: currentCol + width };
			}
			currentCol += width;
		}
		i = textEnd;
	}
	return undefined;
}

/** Return the OSC 8 hyperlink covering a visible terminal column. */
export function getOsc8LinkAtColumn(line: string, column: number): string | undefined {
	let activeUrl: string | undefined;
	let currentCol = 0;
	let i = 0;
	while (i < line.length) {
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			const hyperlink = /^\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)$/.exec(ansi.code);
			if (hyperlink) activeUrl = hyperlink[1] || undefined;
			i += ansi.length;
			continue;
		}
		let textEnd = i;
		while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;
		for (const segment of graphemesOf(line.slice(i, textEnd))) {
			const width = segment === "\t" ? 3 : graphemeWidth(segment);
			if (column >= currentCol && column < currentCol + width) return activeUrl;
			currentCol += width;
		}
		i = textEnd;
	}
	return undefined;
}

/**
 * Normalize text for terminal output without changing logical editor content.
 * Some terminals render precomposed Thai/Lao AM vowels inconsistently during
 * differential repaint. Their compatibility decompositions have the same cell
 * width but avoid stale-cell artifacts in terminal renderers. Visible tabs are
 * expanded to the fixed width used by layout so terminal tab stops cannot wrap
 * a logical line, while tabs inside terminal string sequences stay untouched.
 */
const THAI_LAO_AM_REGEX = /[\u0e33\u0eb3]/;
const THAI_LAO_AM_GLOBAL_REGEX = /[\u0e33\u0eb3]/g;

export function normalizeTerminalOutput(str: string): string {
	let normalized = str;
	if (THAI_LAO_AM_REGEX.test(normalized)) {
		normalized = normalized.replace(THAI_LAO_AM_GLOBAL_REGEX, (char) =>
			char === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2",
		);
	}
	if (!normalized.includes("\t")) return normalized;

	let result = "";
	let i = 0;
	while (i < normalized.length) {
		const ansi = extractAnsiCode(normalized, i);
		if (ansi) {
			result += ansi.code;
			i += ansi.length;
			continue;
		}
		result += normalized[i] === "\t" ? "   " : normalized[i];
		i++;
	}
	return result;
}

/**
 * Extract ANSI escape sequences from a string at the given position.
 */
export function extractAnsiCode(str: string, pos: number): { code: string; length: number } | null {
	const length = ansiCodeLength(str, pos);
	return length > 0 ? { code: str.substring(pos, pos + length), length } : null;
}

/**
 * Width of printable ASCII, box drawing, block elements, other standalone BMP units, tabs, and ANSI
 * escape sequences, or -1 for anything else. Combining marks and joiners fall back to whole-string
 * grapheme segmentation. Matches `visibleWidth` for those strings without allocating.
 */
function simpleVisibleWidth(str: string): number {
	let width = 0;
	let i = 0;
	const len = str.length;
	while (i < len) {
		const code = str.charCodeAt(i);
		if ((code >= 0x20 && code <= 0x7e) || (code >= 0x2500 && code <= 0x259f)) {
			width++;
			i++;
		} else if (code === 0x1b) {
			const length = ansiCodeLength(str, i);
			if (length === 0) return -1;
			i += length;
		} else if (code === 0x09) {
			width += 3;
			i++;
		} else if (isStandaloneGraphemeUnit(code)) {
			width += getSingleUnitWidth(code);
			i++;
		} else if (isStandaloneEmojiPairAt(str, i, len) && isStandaloneOrBreakOrEmojiAt(str, i + 2, len)) {
			width += getSurrogatePairWidth(str, i);
			i += 2;
		} else {
			return -1;
		}
	}
	return width;
}

/** Length of the ANSI/OSC/APC escape sequence starting at `pos`, or 0 if there is none. */
function ansiCodeLength(str: string, pos: number): number {
	const len = str.length;
	if (pos + 1 >= len || str.charCodeAt(pos) !== 0x1b) return 0;

	const next = str.charCodeAt(pos + 1);

	// CSI sequence: ESC [ ... m/G/K/H/J
	if (next === 0x5b) {
		for (let j = pos + 2; j < len; j++) {
			const c = str.charCodeAt(j);
			// m, G, K, H, J
			if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) return j + 1 - pos;
		}
		return 0;
	}

	// OSC sequence: ESC ] ... BEL or ESC ] ... ST (ESC \)
	// Used for hyperlinks (OSC 8), window titles, etc.
	// APC sequence: ESC _ ... BEL or ESC _ ... ST (ESC \)
	// Used for cursor marker and application-specific commands
	if (next === 0x5d || next === 0x5f) {
		for (let j = pos + 2; j < len; j++) {
			const c = str.charCodeAt(j);
			if (c === 0x07) return j + 1 - pos;
			if (c === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2 - pos;
		}
		return 0;
	}

	return 0;
}

type Osc8Terminator = "\x07" | "\x1b\\";

interface ActiveHyperlink {
	params: string;
	url: string;
	terminator: Osc8Terminator;
}

function parseOsc8Hyperlink(ansiCode: string): ActiveHyperlink | null | undefined {
	if (!ansiCode.startsWith("\x1b]8;")) {
		return undefined;
	}

	const terminator: Osc8Terminator = ansiCode.endsWith("\x07") ? "\x07" : "\x1b\\";
	const body = ansiCode.slice(4, terminator === "\x07" ? -1 : -2);
	const separatorIndex = body.indexOf(";");
	if (separatorIndex === -1) {
		return undefined;
	}

	const params = body.slice(0, separatorIndex);
	const url = body.slice(separatorIndex + 1);
	if (!url) {
		return null;
	}
	return { params, url, terminator };
}

function formatOsc8Hyperlink(hyperlink: ActiveHyperlink): string {
	return `\x1b]8;${hyperlink.params};${hyperlink.url}${hyperlink.terminator}`;
}

function formatOsc8Close(terminator: Osc8Terminator): string {
	return `\x1b]8;;${terminator}`;
}

function getActiveOsc8Close(prefix: string): string {
	if (!prefix.includes("\x1b]8;")) {
		return "";
	}

	// Walk every escape code in order. An OSC 8 introducer inside another code is part of that code,
	// not a hyperlink: an unterminated CSI runs on to its next final byte and can swallow one.
	let activeHyperlink: ActiveHyperlink | null = null;
	let idx = prefix.indexOf("\x1b");
	while (idx !== -1) {
		const ansiLen = ansiCodeLength(prefix, idx);
		if (ansiLen > 0) {
			if (prefix.startsWith("\x1b]8;", idx)) {
				const hyperlink = parseOsc8Hyperlink(prefix.slice(idx, idx + ansiLen));
				if (hyperlink !== undefined) {
					activeHyperlink = hyperlink;
				}
			}
			idx = prefix.indexOf("\x1b", idx + ansiLen);
		} else {
			idx = prefix.indexOf("\x1b", idx + 1);
		}
	}
	return activeHyperlink ? formatOsc8Close(activeHyperlink.terminator) : "";
}

/**
 * Track active ANSI SGR codes to preserve styling across line breaks.
 */
const SGR_BOLD = 1 << 0;
const SGR_DIM = 1 << 1;
const SGR_ITALIC = 1 << 2;
const SGR_UNDERLINE = 1 << 3;
const SGR_BLINK = 1 << 4;
const SGR_INVERSE = 1 << 5;
const SGR_HIDDEN = 1 << 6;
const SGR_STRIKETHROUGH = 1 << 7;
const SGR_LINE_END_RESET_MASK = SGR_UNDERLINE | SGR_STRIKETHROUGH;

class AnsiCodeTracker {
	private attrs = 0;
	private fgColor: string | null = null; // Stores the full code like "31" or "38;5;240"
	private bgColor: string | null = null; // Stores the full code like "41" or "48;5;240"
	private activeHyperlink: ActiveHyperlink | null = null;

	process(ansiCode: string): void {
		this.processSlice(ansiCode, 0, ansiCode.length);
	}

	processSlice(str: string, start: number, len: number): void {
		if (len < 3 || str.charCodeAt(start) !== 0x1b) return;
		const second = str.charCodeAt(start + 1);

		// OSC 8 hyperlink: \x1b]8;;<url>\x1b\\ (open) or \x1b]8;;\x1b\\ (close).
		if (second === 0x5d) {
			// Zero-alloc fast path for standard OSC 8 close: `\x1b]8;;\x07` (len 6) or `\x1b]8;;\x1b\\` (len 7).
			// A length of 7 is also a one-character URL closed by BEL, so the terminator is checked.
			if (
				(len === 6 || (len === 7 && str.charCodeAt(start + 5) === 0x1b && str.charCodeAt(start + 6) === 0x5c)) &&
				str.charCodeAt(start + 2) === 0x38 &&
				str.charCodeAt(start + 3) === 0x3b &&
				str.charCodeAt(start + 4) === 0x3b
			) {
				this.activeHyperlink = null;
				return;
			}
			const hyperlink = parseOsc8Hyperlink(str.slice(start, start + len));
			if (hyperlink !== undefined) {
				this.activeHyperlink = hyperlink;
			}
			return;
		}

		const end = start + len - 1;
		if (second !== 0x5b || str.charCodeAt(end) !== 0x6d) {
			return;
		}

		// Fast path for full resets: "\x1b[m" or "\x1b[0m"
		if (len === 3 || (len === 4 && str.charCodeAt(start + 2) === 0x30)) {
			this.reset();
			return;
		}

		// Parse semicolon-separated SGR numeric parameters without regex or substring allocations.
		// Validate characters are strictly digits/semicolons (matches /\x1b\[([\d;]*)m/).
		for (let k = start + 2; k < end; k++) {
			const ch = str.charCodeAt(k);
			if (ch !== 0x3b && (ch < 0x30 || ch > 0x39)) {
				// An unterminated CSI runs on to the next final byte and can swallow a whole SGR code
				// (`\x1b[?25l…\x1b[1m`). The unanchored pattern finds that code, so take the same one.
				const embedded = /\x1b\[[\d;]*m/.exec(str.slice(start + 2, start + len));
				if (embedded) this.processSlice(embedded[0], 0, embedded[0].length);
				return;
			}
		}

		let pos = start + 2;
		while (pos < end) {
			const paramStart = pos;
			let code = 0;
			let hasDigits = false;
			while (pos < end) {
				const ch = str.charCodeAt(pos);
				if (ch === 0x3b) break;
				code = code * 10 + (ch - 0x30);
				hasDigits = true;
				pos++;
			}
			const nextSep = pos < end ? pos + 1 : end;
			if (!hasDigits) {
				pos = nextSep;
				continue;
			}

			// Handle 256-color and RGB codes which consume multiple parameters
			if ((code === 38 || code === 48) && pos < end) {
				const modeStart = pos + 1;
				let modeEnd = str.indexOf(";", modeStart);
				if (modeEnd === -1 || modeEnd > end) modeEnd = end;
				if (modeEnd === modeStart + 1) {
					const modeChar = str.charCodeAt(modeStart);
					if (modeChar === 0x35 && modeEnd < end) {
						// 256 color: 38;5;N or 48;5;N
						let nEnd = str.indexOf(";", modeEnd + 1);
						if (nEnd === -1 || nEnd > end) nEnd = end;
						const colorCode = str.slice(paramStart, nEnd);
						if (code === 38) this.fgColor = colorCode;
						else this.bgColor = colorCode;
						pos = nEnd < end ? nEnd + 1 : end;
						continue;
					}
					if (modeChar === 0x32 && modeEnd < end) {
						// RGB color: 38;2;R;G;B or 48;2;R;G;B
						const rEnd = str.indexOf(";", modeEnd + 1);
						if (rEnd !== -1 && rEnd < end) {
							const gEnd = str.indexOf(";", rEnd + 1);
							if (gEnd !== -1 && gEnd < end) {
								let bEnd = str.indexOf(";", gEnd + 1);
								if (bEnd === -1 || bEnd > end) bEnd = end;
								const colorCode = str.slice(paramStart, bEnd);
								if (code === 38) this.fgColor = colorCode;
								else this.bgColor = colorCode;
								pos = bEnd < end ? bEnd + 1 : end;
								continue;
							}
						}
					}
				}
			}

			// Standard SGR codes
			switch (code) {
				case 0:
					this.reset();
					break;
				case 1:
					this.attrs |= SGR_BOLD;
					break;
				case 2:
					this.attrs |= SGR_DIM;
					break;
				case 3:
					this.attrs |= SGR_ITALIC;
					break;
				case 4:
					this.attrs |= SGR_UNDERLINE;
					break;
				case 5:
					this.attrs |= SGR_BLINK;
					break;
				case 7:
					this.attrs |= SGR_INVERSE;
					break;
				case 8:
					this.attrs |= SGR_HIDDEN;
					break;
				case 9:
					this.attrs |= SGR_STRIKETHROUGH;
					break;
				case 21:
					this.attrs &= ~SGR_BOLD;
					break; // Some terminals
				case 22:
					this.attrs &= ~(SGR_BOLD | SGR_DIM);
					break;
				case 23:
					this.attrs &= ~SGR_ITALIC;
					break;
				case 24:
					this.attrs &= ~SGR_UNDERLINE;
					break;
				case 25:
					this.attrs &= ~SGR_BLINK;
					break;
				case 27:
					this.attrs &= ~SGR_INVERSE;
					break;
				case 28:
					this.attrs &= ~SGR_HIDDEN;
					break;
				case 29:
					this.attrs &= ~SGR_STRIKETHROUGH;
					break;
				case 39:
					this.fgColor = null;
					break; // Default fg
				case 49:
					this.bgColor = null;
					break; // Default bg
				default:
					// Standard foreground colors 30-37, 90-97
					if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
						this.fgColor = String(code);
					}
					// Standard background colors 40-47, 100-107
					else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
						this.bgColor = String(code);
					}
					break;
			}
			pos = nextSep;
		}
	}

	private reset(): void {
		this.attrs = 0;
		this.fgColor = null;
		this.bgColor = null;
		// SGR reset does not affect OSC 8 hyperlink state
	}

	/** Clear all state for reuse. */
	clear(): void {
		this.attrs = 0;
		this.fgColor = null;
		this.bgColor = null;
		this.activeHyperlink = null;
	}

	getActiveCodes(): string {
		const attrs = this.attrs;
		const fg = this.fgColor;
		const bg = this.bgColor;
		const link = this.activeHyperlink;
		if (attrs === 0 && fg === null && bg === null) {
			return link ? formatOsc8Hyperlink(link) : "";
		}
		// Fast paths for the common single-code cases (0 array allocations).
		if (attrs === 0 && bg === null && link === null) {
			return `\x1b[${fg}m`;
		}
		if (fg === null && bg === null && link === null) {
			if (attrs === SGR_BOLD) return "\x1b[1m";
			if (attrs === SGR_DIM) return "\x1b[2m";
			if (attrs === SGR_ITALIC) return "\x1b[3m";
		}
		let params = "";
		if (attrs !== 0) {
			if (attrs & SGR_BOLD) params = "1";
			if (attrs & SGR_DIM) params = params ? `${params};2` : "2";
			if (attrs & SGR_ITALIC) params = params ? `${params};3` : "3";
			if (attrs & SGR_UNDERLINE) params = params ? `${params};4` : "4";
			if (attrs & SGR_BLINK) params = params ? `${params};5` : "5";
			if (attrs & SGR_INVERSE) params = params ? `${params};7` : "7";
			if (attrs & SGR_HIDDEN) params = params ? `${params};8` : "8";
			if (attrs & SGR_STRIKETHROUGH) params = params ? `${params};9` : "9";
		}
		if (fg !== null) params = params ? `${params};${fg}` : fg;
		if (bg !== null) params = params ? `${params};${bg}` : bg;

		const sgr = params ? `\x1b[${params}m` : "";
		return link ? sgr + formatOsc8Hyperlink(link) : sgr;
	}

	getActiveBackgroundCode(): string {
		return this.bgColor ? `\x1b[${this.bgColor}m` : "";
	}

	hasActiveCodes(): boolean {
		return this.attrs !== 0 || this.fgColor !== null || this.bgColor !== null || this.activeHyperlink !== null;
	}

	/**
	 * Get reset codes for attributes that need to be turned off at line end.
	 * Underline and strikethrough must be closed to prevent bleeding into padding.
	 * Active OSC 8 hyperlinks must be closed and re-opened on the next line.
	 * Returns empty string if no attributes need closing.
	 */
	getLineEndReset(): string {
		const attrs = this.attrs;
		const link = this.activeHyperlink;
		if ((attrs & SGR_LINE_END_RESET_MASK) === 0 && link === null) {
			return "";
		}
		let result = "";
		if (attrs & SGR_UNDERLINE) {
			result += "\x1b[24m"; // Underline off only
		}
		if (attrs & SGR_STRIKETHROUGH) {
			result += "\x1b[29m"; // Strikethrough off only, re-opened at line start via getActiveCodes()
		}
		if (link !== null) {
			result += formatOsc8Close(link.terminator); // Re-opened at line start via getActiveCodes()
		}
		return result;
	}
}

function updateTrackerFromText(text: string, tracker: AnsiCodeTracker): void {
	let i = text.indexOf("\x1b");
	while (i !== -1) {
		const length = ansiCodeLength(text, i);
		if (length > 0) {
			tracker.processSlice(text, i, length);
			i += length;
		} else {
			i++;
		}
		i = text.indexOf("\x1b", i);
	}
}

/** Return only the background color active at the end of an ANSI-styled string. */
export function getActiveBackgroundAnsi(text: string): string {
	const tracker = new AnsiCodeTracker();
	updateTrackerFromText(text, tracker);
	return tracker.getActiveBackgroundCode();
}

/**
 * Split text into words while keeping ANSI codes attached.
 */
function splitIntoTokensWithAnsi(text: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let pendingAnsi = ""; // ANSI codes waiting to be attached to next visible content
	let currentKind: "space" | "word" | null = null;
	let i = 0;

	const flushCurrent = (): void => {
		if (!current) {
			return;
		}
		tokens.push(current);
		current = "";
		currentKind = null;
	};

	const len = text.length;
	while (i < len) {
		if (text.charCodeAt(i) === 0x1b) {
			const ansiLen = ansiCodeLength(text, i);
			if (ansiLen > 0) {
				// Hold ANSI codes separately - they'll be attached to the next visible char
				pendingAnsi += text.slice(i, i + ansiLen);
				i += ansiLen;
				continue;
			}
		}

		// Visible text runs up to the next escape sequence.
		const end = findNextAnsiStart(text, i + 1);

		// Fast path: printable ASCII run — slice whole space/word runs instead of per-character concat.
		if (isPrintableAsciiRange(text, i, end)) {
			let p = i;
			while (p < end) {
				const isSpace = text.charCodeAt(p) === 0x20;
				const runStart = p;
				p++;
				if (isSpace) {
					while (p < end && text.charCodeAt(p) === 0x20) p++;
				} else {
					while (p < end && text.charCodeAt(p) !== 0x20) p++;
				}
				const segmentKind = isSpace ? "space" : "word";
				if (current && currentKind !== segmentKind) {
					flushCurrent();
				}
				if (pendingAnsi) {
					current += pendingAnsi;
					pendingAnsi = "";
				}
				currentKind = segmentKind;
				current += text.slice(runStart, p);
			}
			i = end;
			continue;
		}

		const chunk = text.slice(i, end);
		for (const segment of graphemesOf(chunk)) {
			const segmentIsSpace = segment === " ";
			if (!segmentIsSpace && segment.charCodeAt(0) >= 0x1100 && cjkBreakRegex.test(segment)) {
				flushCurrent();
				const token = pendingAnsi + segment;
				pendingAnsi = "";
				tokens.push(token);
				continue;
			}

			const segmentKind = segmentIsSpace ? "space" : "word";
			if (current && currentKind !== segmentKind) {
				flushCurrent();
			}

			// Attach any pending ANSI codes to this visible character
			if (pendingAnsi) {
				current += pendingAnsi;
				pendingAnsi = "";
			}

			currentKind = segmentKind;
			current += segment;
		}

		i = end;
	}

	// Handle any remaining pending ANSI codes (attach to last token)
	if (pendingAnsi) {
		if (current) {
			current += pendingAnsi;
		} else if (tokens.length > 0) {
			tokens[tokens.length - 1] += pendingAnsi;
		} else {
			current = pendingAnsi;
		}
	}

	if (current) {
		tokens.push(current);
	}

	return tokens;
}

/**
 * Wrap text with ANSI codes preserved.
 *
 * ONLY does word wrapping - NO padding, NO background colors.
 * Returns lines where each line is <= width visible chars.
 * Active ANSI codes are preserved across line breaks.
 *
 * @param text - Text to wrap (may contain ANSI codes and newlines)
 * @param width - Maximum visible width per line
 * @returns Array of wrapped lines (NOT padded to width)
 */
/**
 * Flatten cached lines. V8 keeps a string built by concatenation as a tree of its parts until something reads it
 * whole, and a cached line kept as such a tree retains several times its own size. Converting a string to a number
 * reads it whole, so V8 flattens it in place; the strings' values do not change.
 */
export function flattenLines(lines: readonly string[]): void {
	for (const line of lines) Number(line);
}

export function wrapTextWithAnsi(text: string, width: number): string[] {
	if (!text) {
		return [""];
	}

	// Fast path: single-line input (no literal line breaks) avoids regex split & outer tracker.
	if (!text.includes("\n") && !text.includes("\r")) {
		return wrapSingleLine(text, width);
	}

	// Handle newlines by processing each line separately
	// Track ANSI state across lines so styles carry over after literal newlines
	const inputLines = text.split(/\r\n|\r|\n/);
	const result: string[] = [];
	const tracker = new AnsiCodeTracker();

	for (const inputLine of inputLines) {
		// Prepend active ANSI codes from previous lines (except for first line)
		const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
		const wrappedLines = wrapSingleLine(prefix + inputLine, width);
		for (const wrappedLine of wrappedLines) {
			result.push(wrappedLine);
		}
		// Update tracker with codes from this line for next iteration
		updateTrackerFromText(inputLine, tracker);
	}

	return result.length > 0 ? result : [""];
}

// Pooled tracker for wrapSingleLine (synchronous, non-reentrant).
const pooledWrapTracker = new AnsiCodeTracker();

/** Zero-allocation fast word wrapper for pure printable ASCII lines (width 1 per char, no ANSI). */
function wrapPrintableAsciiSingleLine(line: string, width: number): string[] {
	const len = line.length;
	const wrapped: string[] = [];
	let segStart = -1;
	let segEnd = -1;
	let currentLen = 0;
	let i = 0;

	while (i < len) {
		const isSpace = line.charCodeAt(i) === 0x20;
		const start = i;
		i++;
		if (isSpace) {
			while (i < len && line.charCodeAt(i) === 0x20) i++;
		} else {
			while (i < len && line.charCodeAt(i) !== 0x20) i++;
		}
		const tokenLen = i - start;

		if (!isSpace && tokenLen > width) {
			if (segStart !== -1) {
				wrapped.push(line.slice(segStart, segEnd).trimEnd());
				segStart = -1;
				segEnd = -1;
				currentLen = 0;
			}
			let pos = start;
			while (i - pos > width) {
				wrapped.push(line.slice(pos, pos + width));
				pos += width;
			}
			if (pos < i) {
				segStart = pos;
				segEnd = i;
				currentLen = i - pos;
			}
			continue;
		}

		if (currentLen + tokenLen > width && currentLen > 0) {
			wrapped.push(line.slice(segStart, segEnd).trimEnd());
			if (isSpace) {
				segStart = -1;
				segEnd = -1;
				currentLen = 0;
				continue;
			}
			segStart = start;
			segEnd = i;
			currentLen = tokenLen;
		} else {
			if (segStart === -1) {
				segStart = start;
			}
			segEnd = i;
			currentLen += tokenLen;
		}
	}

	if (segStart !== -1) {
		wrapped.push(line.slice(segStart, segEnd).trimEnd());
	}
	return wrapped.length > 0 ? wrapped : [""];
}

/**
 * Whether `str[pos]` starts a standalone grapheme unit, standalone Plane-1 emoji pair,
 * tab, valid ANSI escape, or end-of-string (meaning a preceding standalone unit or emoji pair
 * cannot combine with it under UAX #29).
 */
function isStandaloneOrBreakOrEmojiAt(str: string, pos: number, len: number): boolean {
	if (pos >= len) return true;
	const code = str.charCodeAt(pos);
	if (code >= 0x20 && code <= 0x7e) return true;
	if (code === 0x09) return true;
	if (code === 0x1b) return ansiCodeLength(str, pos) > 0;
	if (isStandaloneGraphemeUnit(code)) return true;
	return isStandaloneEmojiPairAt(str, pos, len);
}

/**
 * Exact visible width for strings consisting solely of standalone non-CJK BMP units
 * (printable ASCII, Latin-1/Extended excl. NBSP/SHY, punctuation/symbols/arrows/dingbats
 * 0x2010..0x2BFF excl. controls/whitespace/combining), standalone Plane-1 emoji pairs,
 * tabs (0x09, width 3), and valid ANSI/OSC/APC escape sequences, or -1 otherwise.
 */
function isFastWrapUnit(code: number): boolean {
	if (code >= 0x20 && code <= 0x7e) return true;
	if (code >= 0xa1 && code <= 0x2ff) return code !== 0xad;
	// Greek and Cyrillic, without the Cyrillic combining marks U+0483..U+0489 (see isStandaloneGraphemeUnit).
	if (code >= 0x370 && code <= 0x52f) return code < 0x483 || code > 0x489;
	if (code >= 0x2010 && code <= 0x2bff) {
		return (
			!(code >= 0x2028 && code <= 0x202f) &&
			!(code >= 0x205f && code <= 0x206f) &&
			!(code >= 0x20d0 && code <= 0x20ff)
		);
	}
	return false;
}

function asciiTabAnsiWidth(str: string): number {
	let width = 0;
	let i = 0;
	const len = str.length;
	while (i < len) {
		const c = str.charCodeAt(i);
		if (c >= 0x20 && c <= 0x7e) {
			width++;
			i++;
		} else if (c === 0x1b) {
			const ansiLen = ansiCodeLength(str, i);
			if (ansiLen === 0) return -1;
			i += ansiLen;
		} else if (c >= 0xa1 && c <= 0x2ff && c !== 0xad) {
			width++;
			i++;
		} else if (isFastCjkBreakCode(c)) {
			width += 2;
			i++;
		} else if (c === 0x09) {
			width += 3;
			i++;
		} else if (isFastWrapUnit(c)) {
			// Verify symbols/dingbats are not followed by VS16/ZWJ/combining mark.
			if (c >= 0x2010 && !isStandaloneOrBreakOrEmojiAt(str, i + 1, len)) return -1;
			width += getSingleUnitWidth(c);
			i++;
		} else if (isStandaloneEmojiPairAt(str, i, len) && isStandaloneOrBreakOrEmojiAt(str, i + 2, len)) {
			width += getSurrogatePairWidth(str, i);
			i += 2;
		} else {
			return -1;
		}
	}
	return width;
}

function extractAnsiCodesRange(str: string, start: number, end: number): string {
	let result = "";
	let i = str.indexOf("\x1b", start);
	while (i !== -1 && i < end) {
		const length = ansiCodeLength(str, i);
		if (length > 0 && i + length <= end) {
			result += str.substring(i, i + length);
			i += length;
		} else {
			i++;
		}
		i = str.indexOf("\x1b", i);
	}
	return result;
}

function updateTrackerFromRange(str: string, start: number, end: number, tracker: AnsiCodeTracker): void {
	let i = str.indexOf("\x1b", start);
	while (i !== -1 && i < end) {
		const length = ansiCodeLength(str, i);
		if (length > 0 && i + length <= end) {
			tracker.processSlice(str, i, length);
			i += length;
		} else {
			i++;
		}
		i = str.indexOf("\x1b", i);
	}
}

function breakLongWordAsciiRange(
	line: string,
	start: number,
	end: number,
	width: number,
	tracker: AnsiCodeTracker,
	wrapped: string[],
): { tail: string; tailWidth: number } {
	let currentLine = tracker.getActiveCodes();
	let currentWidth = 0;
	let segStart = -1;
	let i = start;

	while (i < end) {
		const c = line.charCodeAt(i);
		if (c === 0x1b) {
			const ansiLen = ansiCodeLength(line, i);
			if (segStart === -1) segStart = i;
			tracker.processSlice(line, i, ansiLen);
			i += ansiLen;
			continue;
		}
		let charWidth: number;
		let step = 1;
		if (c >= 0x20 && c <= 0x7e) {
			charWidth = 1;
		} else if (c === 0x09) {
			charWidth = 3;
		} else if (c >= 0xd800 && c <= 0xdbff) {
			charWidth = getSurrogatePairWidth(line, i);
			step = 2;
		} else {
			charWidth = getSingleUnitWidth(c);
		}
		if (currentWidth + charWidth > width) {
			if (segStart !== -1) {
				currentLine += line.slice(segStart, i);
				segStart = -1;
			}
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				currentLine += lineEndReset;
			}
			wrapped.push(currentLine);
			currentLine = tracker.getActiveCodes();
			currentWidth = 0;
		}
		if (segStart === -1) segStart = i;
		currentWidth += charWidth;
		i += step;
	}

	if (segStart !== -1) {
		currentLine += line.slice(segStart, end);
	}
	return { tail: currentLine, tailWidth: currentWidth };
}

/**
 * Single-pass word wrapper for lines containing only printable ASCII, standalone non-CJK BMP units,
 * standalone Plane-1 emoji pairs, tabs, and valid ANSI/OSC/APC sequences. Avoids allocating a
 * `tokens[]` array, avoids per-token `visibleWidth()`/`isWhitespaceToken()` scans, and slices
 * entire output lines directly from `line`.
 */
function wrapAsciiAnsiSingleLine(line: string, width: number): string[] {
	const len = line.length;
	const wrapped: string[] = [];
	const tracker = pooledWrapTracker;
	tracker.clear();

	let linePrefix = "";
	let segStart = -1;
	let segEnd = -1;
	let currentVisibleLength = 0;
	let i = 0;

	const materializeCurrent = (): string => {
		if (segStart === -1) return linePrefix;
		return linePrefix ? linePrefix + line.slice(segStart, segEnd) : line.slice(segStart, segEnd);
	};

	while (i < len) {
		const tokStart = i;
		let tokHasAnsi = false;
		while (i < len && line.charCodeAt(i) === 0x1b) {
			tokHasAnsi = true;
			i += ansiCodeLength(line, i);
		}
		if (i >= len) break;

		const firstCode = line.charCodeAt(i);
		const isSpaceKind = firstCode === 0x20;
		let tokWidth = 0;
		let allTabs = !isSpaceKind;
		let tokEnd = i;

		if (isFastCjkBreakCode(firstCode)) {
			tokWidth = 2;
			allTabs = false;
			i++;
			tokEnd = i;
			// Attach trailing ANSI sequences at end-of-line to this final token (matches splitIntoTokensWithAnsi).
			if (i < len && line.charCodeAt(i) === 0x1b) {
				let probe = i;
				while (probe < len && line.charCodeAt(probe) === 0x1b) {
					probe += ansiCodeLength(line, probe);
				}
				if (probe >= len) {
					tokHasAnsi = true;
					tokEnd = len;
					i = len;
				}
			}
		} else {
			while (i < len) {
				const c = line.charCodeAt(i);
				if (c === 0x1b) {
					const ansiStart = i;
					while (i < len && line.charCodeAt(i) === 0x1b) {
						i += ansiCodeLength(line, i);
					}
					if (i >= len) {
						tokHasAnsi = true;
						tokEnd = len;
						break;
					}
					const afterAnsi = line.charCodeAt(i);
					if (!isFastCjkBreakCode(afterAnsi) && (afterAnsi === 0x20) === isSpaceKind) {
						tokHasAnsi = true;
						continue;
					}
					i = ansiStart;
					break;
				}
				if (isSpaceKind) {
					if (c !== 0x20) break;
					tokWidth++;
					i++;
					tokEnd = i;
				} else {
					if (c === 0x20 || isFastCjkBreakCode(c)) break;
					if (c >= 0x21 && c <= 0x7e) {
						tokWidth++;
						allTabs = false;
						i++;
					} else if (c >= 0xa1 && c <= 0x2ff && c !== 0xad) {
						tokWidth++;
						allTabs = false;
						i++;
					} else if (c === 0x09) {
						tokWidth += 3;
						i++;
					} else if (c >= 0xd800 && c <= 0xdbff) {
						tokWidth += getSurrogatePairWidth(line, i);
						allTabs = false;
						i += 2;
					} else {
						tokWidth += getSingleUnitWidth(c);
						allTabs = false;
						i++;
					}
					tokEnd = i;
				}
			}
		}

		const isWhitespace = isSpaceKind || allTabs;

		if (tokWidth > width && !isWhitespace) {
			if (segStart !== -1 || linePrefix.length > 0) {
				let flushed = materializeCurrent().trimEnd();
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) flushed += lineEndReset;
				wrapped.push(flushed);
				linePrefix = "";
				segStart = -1;
				segEnd = -1;
				currentVisibleLength = 0;
			}
			const broken = breakLongWordAsciiRange(line, tokStart, tokEnd, width, tracker, wrapped);
			linePrefix = broken.tail;
			segStart = -1;
			segEnd = -1;
			currentVisibleLength = broken.tailWidth;
			continue;
		}

		const totalNeeded = currentVisibleLength + tokWidth;
		if (totalNeeded > width && currentVisibleLength > 0) {
			let lineToWrap = materializeCurrent().trimEnd();
			if (isWhitespace && tokHasAnsi) {
				lineToWrap += extractAnsiCodesRange(line, tokStart, tokEnd);
				updateTrackerFromRange(line, tokStart, tokEnd, tracker);
			}
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				lineToWrap += lineEndReset;
			}
			wrapped.push(lineToWrap);
			if (isWhitespace) {
				linePrefix = tracker.getActiveCodes();
				segStart = -1;
				segEnd = -1;
				currentVisibleLength = 0;
				continue;
			}
			linePrefix = tracker.getActiveCodes();
			segStart = tokStart;
			segEnd = tokEnd;
			currentVisibleLength = tokWidth;
		} else if (isWhitespace && totalNeeded > width && tokHasAnsi) {
			if (segStart !== -1) {
				linePrefix = materializeCurrent();
				segStart = -1;
				segEnd = -1;
			}
			linePrefix += extractAnsiCodesRange(line, tokStart, tokEnd);
		} else {
			if (segStart === -1) {
				segStart = tokStart;
				segEnd = tokEnd;
			} else if (segEnd === tokStart) {
				segEnd = tokEnd;
			} else {
				linePrefix = materializeCurrent();
				segStart = tokStart;
				segEnd = tokEnd;
			}
			currentVisibleLength += tokWidth;
		}

		if (tokHasAnsi) {
			updateTrackerFromRange(line, tokStart, tokEnd, tracker);
		}
	}

	if (segStart !== -1 || linePrefix.length > 0) {
		wrapped.push(materializeCurrent());
	}

	if (wrapped.length === 0) return [""];
	for (let k = 0; k < wrapped.length; k++) {
		wrapped[k] = wrapped[k]!.trimEnd();
	}
	return wrapped;
}

function wrapSingleLine(line: string, width: number): string[] {
	if (!line) {
		return [""];
	}

	const hasAnsi = line.includes("\x1b");
	if (!hasAnsi && isPrintableAscii(line)) {
		if (line.length <= width) {
			return [line];
		}
		if (width > 0) {
			return wrapPrintableAsciiSingleLine(line, width);
		}
	}

	if (width > 0) {
		const fastWidth = asciiTabAnsiWidth(line);
		if (fastWidth >= 0) {
			if (fastWidth <= width) {
				return [line];
			}
			return wrapAsciiAnsiSingleLine(line, width);
		}
	}

	const visibleLength = visibleWidth(line);
	if (visibleLength <= width) {
		return [line];
	}

	const wrapped: string[] = [];
	const tracker = pooledWrapTracker;
	tracker.clear();
	const tokens = splitIntoTokensWithAnsi(line);

	let currentLine = "";
	let currentVisibleLength = 0;

	for (let t = 0; t < tokens.length; t++) {
		const token = tokens[t]!;
		const tokenVisibleLength = visibleWidth(token);
		const firstCode = token.charCodeAt(0);
		const isWhitespace = firstCode >= 0x21 && firstCode <= 0x7e ? false : isWhitespaceToken(token);

		// Token itself is too long - break it character by character
		if (tokenVisibleLength > width && !isWhitespace) {
			if (currentLine) {
				// Trim before adding the reset, which would otherwise block the final trimEnd()
				currentLine = currentLine.trimEnd();
				// Add specific reset for underline only (preserves background)
				if (hasAnsi) {
					const lineEndReset = tracker.getLineEndReset();
					if (lineEndReset) {
						currentLine += lineEndReset;
					}
				}
				wrapped.push(currentLine);
				currentLine = "";
				currentVisibleLength = 0;
			}

			// Break long token - breakLongWord handles its own resets
			const broken = breakLongWord(token, width, tracker);
			for (let i = 0; i < broken.length - 1; i++) {
				wrapped.push(broken[i]!);
			}
			currentLine = broken[broken.length - 1];
			currentVisibleLength = visibleWidth(currentLine);
			continue;
		}

		// Check if adding this token would exceed width
		const totalNeeded = currentVisibleLength + tokenVisibleLength;

		if (totalNeeded > width && currentVisibleLength > 0) {
			// Trim trailing whitespace, then add underline reset (not full reset, to preserve background)
			let lineToWrap = currentLine.trimEnd();
			if (isWhitespace && hasAnsi && token.includes("\x1b")) {
				// The dropped space may carry codes (e.g. closing a styled word). Keep them on the wrapped line so
				// the style ends there and is not re-opened on the next line.
				lineToWrap += extractAnsiCodes(token);
				updateTrackerFromText(token, tracker);
			}
			if (hasAnsi) {
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) {
					lineToWrap += lineEndReset;
				}
			}
			wrapped.push(lineToWrap);
			if (isWhitespace) {
				// Don't start new line with whitespace
				currentLine = hasAnsi ? tracker.getActiveCodes() : "";
				currentVisibleLength = 0;
				continue;
			}
			currentLine = (hasAnsi ? tracker.getActiveCodes() : "") + token;
			currentVisibleLength = tokenVisibleLength;
		} else if (isWhitespace && totalNeeded > width && hasAnsi && token.includes("\x1b")) {
			// Whitespace wider than an empty line. Plain spaces are removed by the final trimEnd(), but codes after
			// them (e.g. a trailing reset) would block that and leave the line wider than width. Keep only the codes.
			currentLine += extractAnsiCodes(token);
		} else {
			// Add to current line
			currentLine += token;
			currentVisibleLength += tokenVisibleLength;
		}

		if (hasAnsi && token.includes("\x1b")) {
			updateTrackerFromText(token, tracker);
		}
	}

	if (currentLine) {
		// No reset at end of final line - let caller handle it
		wrapped.push(currentLine);
	}

	// Trailing whitespace can cause lines to exceed the requested width
	if (wrapped.length === 0) return [""];
	for (let i = 0; i < wrapped.length; i++) {
		wrapped[i] = wrapped[i]!.trimEnd();
	}
	return wrapped;
}

export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

/**
 * Check if a character is whitespace.
 */
export function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

/**
 * Check if a character is punctuation.
 */
export function isPunctuationChar(char: string): boolean {
	return PUNCTUATION_REGEX.test(char);
}

function breakLongWord(word: string, width: number, tracker: AnsiCodeTracker): string[] {
	const lines: string[] = [];
	let currentLine = tracker.getActiveCodes();
	let currentWidth = 0;

	// First, separate ANSI codes from visible content
	// We need to handle ANSI codes specially since they're not graphemes
	let i = 0;
	const segments: Array<{ type: "ansi" | "grapheme"; value: string }> = [];

	while (i < word.length) {
		const ansiResult = extractAnsiCode(word, i);
		if (ansiResult) {
			segments.push({ type: "ansi", value: ansiResult.code });
			i += ansiResult.length;
		} else {
			// Find the next ANSI code or end of string
			let end = i;
			while (end < word.length) {
				const nextAnsi = extractAnsiCode(word, end);
				if (nextAnsi) break;
				end++;
			}
			// Segment this non-ANSI portion into graphemes
			const textPortion = word.slice(i, end);
			for (const segment of graphemesOf(textPortion)) {
				segments.push({ type: "grapheme", value: segment });
			}
			i = end;
		}
	}

	// Now process segments
	for (const seg of segments) {
		if (seg.type === "ansi") {
			currentLine += seg.value;
			tracker.process(seg.value);
			continue;
		}

		const grapheme = seg.value;
		// Skip empty graphemes to avoid issues with string-width calculation
		if (!grapheme) continue;

		const graphemeWidth = visibleWidth(grapheme);

		if (currentWidth + graphemeWidth > width) {
			// Add specific reset for underline only (preserves background)
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				currentLine += lineEndReset;
			}
			lines.push(currentLine);
			currentLine = tracker.getActiveCodes();
			currentWidth = 0;
		}

		currentLine += grapheme;
		currentWidth += graphemeWidth;
	}

	if (currentLine) {
		// No reset at end of final segment - caller handles continuation
		lines.push(currentLine);
	}

	return lines.length > 0 ? lines : [""];
}

/**
 * Apply background color to a line, padding to full width.
 *
 * @param line - Line of text (may contain ANSI codes)
 * @param width - Total width to pad to
 * @param bgFn - Background color function
 * @returns Line with background applied and padded to width
 */
export function applyBackgroundToLine(line: string, width: number, bgFn: (text: string) => string): string {
	// Calculate padding needed
	const visibleLen = visibleWidth(line);
	const paddingNeeded = Math.max(0, width - visibleLen);
	const padding = " ".repeat(paddingNeeded);

	// Apply background to content + padding
	const withPadding = line + padding;
	return bgFn(withPadding);
}

/**
 * Truncate text to fit within a maximum visible width, adding ellipsis if needed.
 * Optionally pad with spaces to reach exactly maxWidth.
 * Properly handles ANSI escape codes (they don't count toward width).
 *
 * @param text - Text to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visible width
 * @param ellipsis - Ellipsis string to append when truncating (default: "...")
 * @param pad - If true, pad result with spaces to exactly maxWidth (default: false)
 * @returns Truncated text, optionally padded to exactly maxWidth
 */
function isStandaloneOrBreakAt(text: string, pos: number, len: number): boolean {
	if (pos >= len) return true;
	const code = text.charCodeAt(pos);
	if (code === 0x09) return true;
	if (code === 0x1b) return ansiCodeLength(text, pos) > 0;
	return isStandaloneGraphemeUnit(code);
}

/**
 * Single-pass truncate handling printable ASCII, tabs, standalone BMP units, ANSI escapes,
 * and isolated complex grapheme stretches (emoji/combining marks) without throwing away
 * prior work or allocating per-character segment arrays.
 */
function truncateUnifiedFast(
	text: string,
	maxWidth: number,
	targetWidth: number,
	ellipsis: string,
	ellipsisWidth: number,
	pad: boolean,
): string {
	const len = text.length;
	let visibleSoFar = 0;
	let keptWidth = 0;
	let cutIndex = 0;
	let keep = true;
	let i = 0;

	while (i < len) {
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			const ansiLen = ansiCodeLength(text, i);
			if (ansiLen > 0) {
				i += ansiLen;
				continue;
			}
		} else if (code === 0x09) {
			visibleSoFar += 3;
			if (keep) {
				if (keptWidth + 3 <= targetWidth) {
					keptWidth += 3;
					cutIndex = i + 1;
				} else {
					keep = false;
				}
			}
			if (visibleSoFar > maxWidth) {
				return finalizeTruncatedResult(text.slice(0, cutIndex), keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
			}
			i++;
			continue;
		} else if (code >= 0x20 && code <= 0x7e) {
			const nextIdx = i + 1;
			if (
				nextIdx >= len ||
				(text.charCodeAt(nextIdx) >= 0x20 && text.charCodeAt(nextIdx) <= 0x7e) ||
				isStandaloneOrBreakOrEmojiAt(text, nextIdx, len)
			) {
				visibleSoFar += 1;
				if (keep) {
					if (keptWidth + 1 <= targetWidth) {
						keptWidth += 1;
						cutIndex = nextIdx;
					} else {
						keep = false;
					}
				}
				if (visibleSoFar > maxWidth) {
					return finalizeTruncatedResult(
						text.slice(0, cutIndex),
						keptWidth,
						ellipsis,
						ellipsisWidth,
						maxWidth,
						pad,
					);
				}
				i = nextIdx;
				continue;
			}
		} else if (isStandaloneGraphemeUnit(code) && isStandaloneOrBreakOrEmojiAt(text, i + 1, len)) {
			const w = getSingleUnitWidth(code);
			visibleSoFar += w;
			if (keep) {
				if (keptWidth + w <= targetWidth) {
					keptWidth += w;
					cutIndex = i + 1;
				} else {
					keep = false;
				}
			}
			if (visibleSoFar > maxWidth) {
				return finalizeTruncatedResult(text.slice(0, cutIndex), keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
			}
			i++;
			continue;
		} else if (isStandaloneEmojiPairAt(text, i, len) && isStandaloneOrBreakOrEmojiAt(text, i + 2, len)) {
			const w = getSurrogatePairWidth(text, i);
			visibleSoFar += w;
			if (keep) {
				if (keptWidth + w <= targetWidth) {
					keptWidth += w;
					cutIndex = i + 2;
				} else {
					keep = false;
				}
			}
			if (visibleSoFar > maxWidth) {
				return finalizeTruncatedResult(text.slice(0, cutIndex), keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
			}
			i += 2;
			continue;
		}

		// Complex grapheme stretch (surrogate pair, combining mark, ZWJ, bare ESC, etc.):
		// span until a break (EOF, tab, valid ANSI) or a standalone unit whose neighbours are also standalone.
		const complexStart = i;
		let j = i + 1;
		let prevStandalone = isStandaloneGraphemeUnit(code);
		while (j < len) {
			const cj = text.charCodeAt(j);
			if (cj === 0x09 || (cj === 0x1b && ansiCodeLength(text, j) > 0)) {
				break;
			}
			const currStandalone = isStandaloneGraphemeUnit(cj);
			if (currStandalone && prevStandalone && isStandaloneOrBreakAt(text, j + 1, len)) {
				break;
			}
			prevStandalone = currStandalone;
			j++;
		}

		for (const seg of graphemeSegmenter.segment(text.slice(complexStart, j))) {
			const w = graphemeWidth(seg.segment);
			if (keep && keptWidth + w <= targetWidth) {
				keptWidth += w;
				cutIndex = complexStart + seg.index + seg.segment.length;
			} else {
				keep = false;
			}
			visibleSoFar += w;
			if (visibleSoFar > maxWidth) {
				return finalizeTruncatedResult(text.slice(0, cutIndex), keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
			}
		}
		i = j;
	}

	return pad ? text + " ".repeat(Math.max(0, maxWidth - visibleSoFar)) : text;
}

/** Fast 1-pass column slice for strings containing only printable ASCII, tabs, standalone BMP units, and ANSI escapes. Returns null if grapheme segmentation is required. */
function sliceStandaloneFast(
	line: string,
	startCol: number,
	endCol: number,
	strict: boolean,
): { text: string; width: number } | null {
	const len = line.length;
	let currentCol = 0;
	let resultWidth = 0;
	let pendingAnsi = "";
	let sliceStart = -1;
	let sliceEnd = -1;
	let i = 0;

	while (i < len) {
		const code = line.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7e) {
			if (currentCol >= startCol && currentCol < endCol) {
				if (sliceStart === -1) sliceStart = i;
				sliceEnd = i + 1;
				resultWidth += 1;
			}
			currentCol += 1;
			i++;
			if (currentCol >= endCol) break;
		} else if (code === 0x1b) {
			const ansiLen = ansiCodeLength(line, i);
			if (ansiLen === 0) return null;
			if (currentCol >= startCol && currentCol < endCol) {
				if (sliceStart === -1) sliceStart = i;
				sliceEnd = i + ansiLen;
			} else if (currentCol < startCol && line.charCodeAt(i + 1) !== 0x5f) {
				pendingAnsi += line.slice(i, i + ansiLen);
			}
			i += ansiLen;
		} else if (code === 0x09) {
			if (currentCol >= startCol && currentCol < endCol && (!strict || currentCol + 3 <= endCol)) {
				if (sliceStart === -1) sliceStart = i;
				sliceEnd = i + 1;
				resultWidth += 3;
			}
			currentCol += 3;
			i++;
			if (currentCol >= endCol) break;
		} else if (isStandaloneGraphemeUnit(code)) {
			const w = getSingleUnitWidth(code);
			if (currentCol >= startCol && currentCol < endCol && (!strict || currentCol + w <= endCol)) {
				if (sliceStart === -1) sliceStart = i;
				sliceEnd = i + 1;
				resultWidth += w;
			}
			currentCol += w;
			i++;
			if (currentCol >= endCol) break;
		} else if (isStandaloneEmojiPairAt(line, i, len) && isStandaloneOrBreakOrEmojiAt(line, i + 2, len)) {
			const w = getSurrogatePairWidth(line, i);
			if (currentCol >= startCol && currentCol < endCol && (!strict || currentCol + w <= endCol)) {
				if (sliceStart === -1) sliceStart = i;
				sliceEnd = i + 2;
				resultWidth += w;
			}
			currentCol += w;
			i += 2;
			if (currentCol >= endCol) break;
		} else {
			return null;
		}
	}

	// Only verify the remaining characters up to any combining-mark boundary: if we broke early
	// right before a combining mark/ZWJ/variation selector on the last sliced unit, fall back
	// to full grapheme segmentation so multi-codepoint clusters are never split.
	if (i < len && !isStandaloneOrBreakOrEmojiAt(line, i, len)) {
		return null;
	}

	if (sliceStart === -1) {
		return { text: "", width: 0 };
	}
	return {
		text: pendingAnsi ? pendingAnsi + line.slice(sliceStart, sliceEnd) : line.slice(sliceStart, sliceEnd),
		width: resultWidth,
	};
}

export function truncateToWidth(
	text: string,
	maxWidth: number,
	ellipsis: string = "...",
	pad: boolean = false,
): string {
	if (maxWidth <= 0) {
		return "";
	}

	if (text.length === 0) {
		return pad ? " ".repeat(maxWidth) : "";
	}

	const ellipsisWidth = ellipsis === "..." ? 3 : ellipsis === "" ? 0 : visibleWidth(ellipsis);
	if (ellipsisWidth >= maxWidth) {
		const textWidth = visibleWidth(text);
		if (textWidth <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - textWidth) : text;
		}

		const clippedEllipsis = truncateFragmentToWidth(ellipsis, maxWidth);
		if (clippedEllipsis.width === 0) {
			return pad ? " ".repeat(maxWidth) : "";
		}
		return finalizeTruncatedResult("", 0, clippedEllipsis.text, clippedEllipsis.width, maxWidth, pad);
	}

	const targetWidth = maxWidth - ellipsisWidth;
	return truncateUnifiedFast(text, maxWidth, targetWidth, ellipsis, ellipsisWidth, pad);
}

/**
 * Extract a range of visible columns from a line. Handles ANSI codes and wide chars.
 * @param strict - If true, exclude wide chars at boundary that would extend past the range
 */
export function sliceByColumn(line: string, startCol: number, length: number, strict = false): string {
	return sliceWithWidth(line, startCol, length, strict).text;
}

/** Like sliceByColumn but also returns the actual visible width of the result. */
export function sliceWithWidth(
	line: string,
	startCol: number,
	length: number,
	strict = false,
): { text: string; width: number } {
	if (length <= 0) return { text: "", width: 0 };
	const endCol = startCol + length;
	const len = line.length;

	const fast = sliceStandaloneFast(line, startCol, endCol, strict);
	if (fast !== null) {
		return fast;
	}

	let result = "",
		resultWidth = 0,
		currentCol = 0,
		i = 0,
		pendingAnsi = "";

	while (i < len) {
		if (line.charCodeAt(i) === 0x1b) {
			const ansiLen = ansiCodeLength(line, i);
			if (ansiLen > 0) {
				// APC sequences (cursor markers) are positional one-shot commands, not persistent style
				// state, so codes before the range carry over only when they are not APC.
				if (currentCol >= startCol && currentCol < endCol) {
					// Keep original order: codes from before the range must precede codes at the boundary
					result += pendingAnsi + line.slice(i, i + ansiLen);
					pendingAnsi = "";
				} else if (currentCol < startCol && line.charCodeAt(i + 1) !== 0x5f) {
					pendingAnsi += line.slice(i, i + ansiLen);
				}
				i += ansiLen;
				continue;
			}
		}

		const textEnd = findNextAnsiStart(line, i + 1);

		// Printable ASCII is one cell per character — slice directly without intermediate copy.
		if (isPrintableAsciiRange(line, i, textEnd)) {
			const runLen = textEnd - i;
			const from = Math.max(0, startCol - currentCol);
			const to = Math.min(runLen, endCol - currentCol);
			if (to > from) {
				result += pendingAnsi + line.slice(i + from, i + to);
				pendingAnsi = "";
				resultWidth += to - from;
			}
			currentCol += runLen;
			i = textEnd;
			if (currentCol >= endCol) break;
			continue;
		}

		for (const segment of graphemesOf(line.slice(i, textEnd))) {
			const w = graphemeWidth(segment);
			const inRange = currentCol >= startCol && currentCol < endCol;
			const fits = !strict || currentCol + w <= endCol;
			if (inRange && fits) {
				if (pendingAnsi) {
					result += pendingAnsi;
					pendingAnsi = "";
				}
				result += segment;
				resultWidth += w;
			}
			currentCol += w;
			if (currentCol >= endCol) break;
		}
		i = textEnd;
		if (currentCol >= endCol) break;
	}
	return { text: result, width: resultWidth };
}

// Pooled tracker instance for extractSegments (avoids allocation per call)
const pooledStyleTracker = new AnsiCodeTracker();

/**
 * Extract "before" and "after" segments from a line in a single pass.
 * Used for overlay compositing where we need content before and after the overlay region.
 * Preserves styling from before the overlay that should affect content after it.
 */
export function extractSegments(
	line: string,
	beforeEnd: number,
	afterStart: number,
	afterLen: number,
	strictAfter = false,
): { before: string; beforeWidth: number; after: string; afterWidth: number } {
	let before = "",
		beforeWidth = 0,
		after = "",
		afterWidth = 0;
	let currentCol = 0,
		i = 0;
	let pendingAnsiBefore = "";
	let afterStarted = false;
	const afterEnd = afterStart + afterLen;

	// Track styling state so "after" inherits styling from before the overlay
	pooledStyleTracker.clear();

	while (i < line.length) {
		if (line.charCodeAt(i) === 0x1b) {
			const ansiLen = ansiCodeLength(line, i);
			if (ansiLen > 0) {
				// Track all SGR codes to know styling state at afterStart
				pooledStyleTracker.processSlice(line, i, ansiLen);
				// Include ANSI codes in their respective segments
				if (currentCol < beforeEnd) {
					pendingAnsiBefore += line.slice(i, i + ansiLen);
				} else if (
					currentCol >= afterStart &&
					currentCol < afterEnd &&
					(afterStarted || line.charCodeAt(i + 1) === 0x5f)
				) {
					// SGR codes are only included after "after" started (styling already prepended). Zero-width APC
					// markers like CURSOR_MARKER are not tracked styling, so keep them at the boundary too.
					after += line.slice(i, i + ansiLen);
				}
				i += ansiLen;
				continue;
			}
		}

		const textEnd = findNextAnsiStart(line, i + 1);

		for (const segment of graphemesOf(line.slice(i, textEnd))) {
			const w = graphemeWidth(segment);

			if (currentCol < beforeEnd && currentCol + w <= beforeEnd) {
				if (pendingAnsiBefore) {
					before += pendingAnsiBefore;
					pendingAnsiBefore = "";
				}
				before += segment;
				beforeWidth += w;
			} else if (currentCol >= afterStart && currentCol < afterEnd) {
				const fits = !strictAfter || currentCol + w <= afterEnd;
				if (fits) {
					// On first "after" grapheme, prepend inherited styling from before overlay
					if (!afterStarted) {
						after += pooledStyleTracker.getActiveCodes();
						afterStarted = true;
					}
					after += segment;
					afterWidth += w;
				}
			}

			currentCol += w;
			// Early exit: done with "before" only, or done with both segments
			if (afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd) break;
		}
		i = textEnd;
		if (afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd) break;
	}

	return { before, beforeWidth, after, afterWidth };
}
