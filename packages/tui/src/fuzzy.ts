/**
 * Fuzzy matching utilities.
 * Matches if all query characters appear in order (not necessarily consecutive).
 * Lower score = better match.
 */

export interface FuzzyMatch {
	matches: boolean;
	score: number;
}

const NON_ASCII_WS_RE = /\s/;

// Matches /[\s\-_./:]/ for all ASCII code points (0..127).
const ASCII_WORD_BOUNDARY = new Uint8Array(128);
for (const code of [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x2d, 0x2e, 0x2f, 0x3a, 0x5f]) {
	ASCII_WORD_BOUNDARY[code] = 1;
}

function isWordBoundaryCode(code: number): boolean {
	if (code <= 0x7f) {
		return ASCII_WORD_BOUNDARY[code] === 1;
	}
	return NON_ASCII_WS_RE.test(String.fromCharCode(code));
}

/**
 * True when an ASCII lowercase character cannot be produced by `.toLowerCase()`
 * of any non-ASCII code point (exhaustively across U+0080..U+10FFFF, only
 * U+0130 'İ' -> 'i\u0307' and U+212A 'K' -> 'k' produce ASCII characters).
 */
function isRawFilterSafeAsciiChar(ch: string): boolean {
	const c = ch.charCodeAt(0);
	return c < 0x80 && c !== 0x69 && c !== 0x6b;
}

/** Swap `letters+digits` <-> `digits+letters` without RegExp allocations. */
function computeSwappedQuery(queryLower: string): string {
	const len = queryLower.length;
	if (len < 2) return "";
	const c0 = queryLower.charCodeAt(0);
	if (c0 >= 0x61 && c0 <= 0x7a) {
		let i = 1;
		while (i < len) {
			const c = queryLower.charCodeAt(i);
			if (c < 0x61 || c > 0x7a) break;
			i++;
		}
		if (i === len) return "";
		let j = i;
		while (j < len) {
			const c = queryLower.charCodeAt(j);
			if (c < 0x30 || c > 0x39) return "";
			j++;
		}
		return queryLower.slice(i) + queryLower.slice(0, i);
	}
	if (c0 >= 0x30 && c0 <= 0x39) {
		let i = 1;
		while (i < len) {
			const c = queryLower.charCodeAt(i);
			if (c < 0x30 || c > 0x39) break;
			i++;
		}
		if (i === len) return "";
		let j = i;
		while (j < len) {
			const c = queryLower.charCodeAt(j);
			if (c < 0x61 || c > 0x7a) return "";
			j++;
		}
		return queryLower.slice(i) + queryLower.slice(0, i);
	}
	return "";
}

function scoreContiguousRun(textLower: string, start: number, qLen: number): number {
	let score = 0;
	let consecutiveMatches = 0;
	for (let k = 0; k < qLen; k++) {
		const i = start + k;
		// Original scorePositions initializes lastMatchIndex = -1, so start === 0 triggers
		// the consecutive-match bonus on k === 0 as well.
		if (k > 0 || start === 0) {
			consecutiveMatches++;
			score -= consecutiveMatches * 5;
		}
		if (i === 0 || isWordBoundaryCode(textLower.charCodeAt(i - 1))) {
			score -= 10;
		}
		score += i * 0.1;
	}
	return score;
}

interface PreparedFuzzyToken {
	queryLower: string;
	chars: string[];
	swappedQuery: string;
	swappedChars: string[] | null;
	// Adaptive raw-string pre-filter: rejects items without calling `.toLowerCase()`.
	rawFailLower: string;
	rawFailUpper: string;
	rawPassStreak: number;
}

function canSubseqMatchLower(chars: readonly string[], textLower: string, token: PreparedFuzzyToken): boolean {
	const qLen = chars.length;
	if (qLen === 0) return true;
	if (qLen > textLower.length) return false;
	let pos = 0;
	for (let k = 0; k < qLen; k++) {
		const ch = chars[k]!;
		const idx = textLower.indexOf(ch, pos);
		if (idx === -1) {
			if (token.rawFailLower === "" && isRawFilterSafeAsciiChar(ch) && (pos === 0 || textLower.indexOf(ch) === -1)) {
				token.rawFailLower = ch;
				token.rawFailUpper = ch.toUpperCase();
				token.rawPassStreak = 0;
			}
			return false;
		}
		pos = idx + 1;
	}
	return true;
}

function matchLowerQueryScore(
	normalizedQuery: string,
	chars: readonly string[],
	textLower: string,
	token: PreparedFuzzyToken | null,
): number {
	const qLen = chars.length;
	if (qLen === 0) {
		return 0;
	}

	const tLen = textLower.length;
	if (qLen > tLen) {
		return Number.NaN;
	}

	// Single-pass greedy alignment + exact inline scoring using native SIMD indexOf.
	const ch0 = chars[0]!;
	const firstMatchIndex = textLower.indexOf(ch0, 0);
	if (firstMatchIndex === -1) {
		if (token !== null && token.rawFailLower === "" && isRawFilterSafeAsciiChar(ch0)) {
			token.rawFailLower = ch0;
			token.rawFailUpper = ch0.toUpperCase();
			token.rawPassStreak = 0;
		}
		return Number.NaN;
	}

	let score = 0;
	let consecutiveMatches = 0;
	if (firstMatchIndex === 0) {
		// lastMatchIndex (-1) === i - 1 (-1)
		consecutiveMatches = 1;
		score = -15;
	} else {
		if (isWordBoundaryCode(textLower.charCodeAt(firstMatchIndex - 1))) {
			score -= 10;
		}
		score += firstMatchIndex * 0.1;
	}

	let lastMatchIndex = firstMatchIndex;
	for (let queryIndex = 1; queryIndex < qLen; queryIndex++) {
		const ch = chars[queryIndex]!;
		const found = textLower.indexOf(ch, lastMatchIndex + 1);
		if (found === -1) {
			if (
				token !== null &&
				token.rawFailLower === "" &&
				isRawFilterSafeAsciiChar(ch) &&
				textLower.indexOf(ch) === -1
			) {
				token.rawFailLower = ch;
				token.rawFailUpper = ch.toUpperCase();
				token.rawPassStreak = 0;
			}
			return Number.NaN;
		}
		if (lastMatchIndex === found - 1) {
			consecutiveMatches++;
			score -= consecutiveMatches * 5;
		} else {
			consecutiveMatches = 0;
			score += (found - lastMatchIndex - 1) * 2;
		}
		if (isWordBoundaryCode(textLower.charCodeAt(found - 1))) {
			score -= 10;
		}
		score += found * 0.1;
		lastMatchIndex = found;
	}

	// The greedy alignment can scatter the query over an earlier, unrelated part of the text,
	// e.g. "opus" in "openrouter openrouter/anthropic/claude-opus" takes o, p, u from "openrouter".
	// Also score every contiguous occurrence and keep the best alignment.
	// When the greedy alignment is already contiguous at index 0, no later contiguous match can beat it.
	if (!(firstMatchIndex === 0 && lastMatchIndex === qLen - 1)) {
		for (
			let start = textLower.indexOf(normalizedQuery, firstMatchIndex);
			start !== -1;
			start = textLower.indexOf(normalizedQuery, start + 1)
		) {
			const cScore = scoreContiguousRun(textLower, start, qLen);
			if (cScore < score) score = cScore;
		}
	}

	if (qLen === tLen && normalizedQuery === textLower) {
		score -= 100;
	}

	return score;
}

function splitChars(str: string): string[] {
	const arr = new Array<string>(str.length);
	for (let i = 0; i < str.length; i++) {
		arr[i] = str[i]!;
	}
	return arr;
}

function pickInitialRawFilterChar(chars: readonly string[]): string {
	// Digits are single-case and highly selective in filenames/identifiers; prefer them first.
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]!;
		const c = ch.charCodeAt(0);
		if (c >= 0x30 && c <= 0x39) return ch;
	}
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]!;
		if (isRawFilterSafeAsciiChar(ch)) return ch;
	}
	return "";
}

function prepareFuzzyToken(token: string): PreparedFuzzyToken {
	const queryLower = token.toLowerCase();
	const chars = splitChars(queryLower);
	const swappedQuery = computeSwappedQuery(queryLower);
	const rawFailLower = pickInitialRawFilterChar(chars);
	return {
		queryLower,
		chars,
		swappedQuery,
		swappedChars: swappedQuery ? splitChars(swappedQuery) : null,
		rawFailLower,
		rawFailUpper: rawFailLower ? rawFailLower.toUpperCase() : "",
		rawPassStreak: 0,
	};
}

function passesRawFilter(token: PreparedFuzzyToken, text: string): boolean {
	const lo = token.rawFailLower;
	if (lo === "") return true;
	if (text.indexOf(lo) !== -1 || (token.rawFailUpper !== lo && text.indexOf(token.rawFailUpper) !== -1)) {
		if (++token.rawPassStreak >= 4) {
			token.rawFailLower = "";
		}
		return true;
	}
	token.rawPassStreak = 0;
	return false;
}

function canPreparedTokenMatch(prepared: PreparedFuzzyToken, textLower: string): boolean {
	if (canSubseqMatchLower(prepared.chars, textLower, prepared)) return true;
	if (prepared.swappedChars !== null && canSubseqMatchLower(prepared.swappedChars, textLower, prepared)) return true;
	return false;
}

function scorePreparedTokenLower(prepared: PreparedFuzzyToken, textLower: string): number {
	const primary = matchLowerQueryScore(prepared.queryLower, prepared.chars, textLower, prepared);
	if (!Number.isNaN(primary)) {
		return primary;
	}
	if (prepared.swappedChars === null) {
		return Number.NaN;
	}
	const swapped = matchLowerQueryScore(prepared.swappedQuery, prepared.swappedChars, textLower, null);
	return Number.isNaN(swapped) ? Number.NaN : swapped + 5;
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
	const prepared = prepareFuzzyToken(query);
	if (!passesRawFilter(prepared, text)) {
		return { matches: false, score: 0 };
	}
	const score = scorePreparedTokenLower(prepared, text.toLowerCase());
	return Number.isNaN(score) ? { matches: false, score: 0 } : { matches: true, score };
}

/**
 * Filter and sort items by fuzzy match quality (best matches first).
 * Supports whitespace- and slash-separated tokens: all tokens must match.
 * `getPenalty` adds to an item's match score (lower is better), which demotes the item
 * among similar matches without hiding it.
 */
export function fuzzyFilter<T>(
	items: T[],
	query: string,
	getText: (item: T) => string,
	getPenalty?: (item: T) => number,
): T[] {
	const trimmed = query.trim();
	if (!trimmed) {
		return items;
	}

	const rawTokens = trimmed.split(/[\s/]+/);
	const preparedTokens: PreparedFuzzyToken[] = [];
	for (let i = 0; i < rawTokens.length; i++) {
		const t = rawTokens[i]!;
		if (t.length > 0) {
			preparedTokens.push(prepareFuzzyToken(t));
		}
	}

	if (preparedTokens.length === 0) {
		return items;
	}

	const hitItems: T[] = [];
	const hitScores: number[] = [];
	// A penalty may be any number, including NaN, so "already sorted" is only claimed
	// while every score compares >= its predecessor.
	let isSorted = true;
	let prevScore = Number.NEGATIVE_INFINITY;
	const tokenCount = preparedTokens.length;

	if (tokenCount === 1) {
		const token0 = preparedTokens[0]!;
		for (let idx = 0; idx < items.length; idx++) {
			const item = items[idx]!;
			const text = getText(item);
			if (!passesRawFilter(token0, text)) continue;
			let totalScore = scorePreparedTokenLower(token0, text.toLowerCase());
			if (Number.isNaN(totalScore)) continue;
			if (getPenalty) totalScore += getPenalty(item);
			if (!(totalScore >= prevScore)) isSorted = false;
			prevScore = totalScore;
			hitItems.push(item);
			hitScores.push(totalScore);
		}
	} else if (tokenCount === 2) {
		// IEEE-754 floating-point addition of two scores is exact-commutative (s0 + s1 === s1 + s0),
		// so evaluate the trailing (typically more selective) token first in a single pass.
		const token0 = preparedTokens[0]!;
		const token1 = preparedTokens[1]!;
		for (let idx = 0; idx < items.length; idx++) {
			const item = items[idx]!;
			const text = getText(item);
			if (!passesRawFilter(token1, text) || !passesRawFilter(token0, text)) continue;
			const textLower = text.toLowerCase();
			const s1 = scorePreparedTokenLower(token1, textLower);
			if (Number.isNaN(s1)) continue;
			const s0 = scorePreparedTokenLower(token0, textLower);
			if (Number.isNaN(s0)) continue;
			let totalScore = s0 + s1;
			if (getPenalty) totalScore += getPenalty(item);
			if (!(totalScore >= prevScore)) isSorted = false;
			prevScore = totalScore;
			hitItems.push(item);
			hitScores.push(totalScore);
		}
	} else {
		// For 3+ tokens, test from the last token backwards to reject non-matches before scoring
		// in original token order (preserving exact floating-point addition associativity).
		const lastIdx = tokenCount - 1;
		for (let idx = 0; idx < items.length; idx++) {
			const item = items[idx]!;
			const text = getText(item);
			let rawOk = true;
			for (let t = lastIdx; t >= 0; t--) {
				if (!passesRawFilter(preparedTokens[t]!, text)) {
					rawOk = false;
					break;
				}
			}
			if (!rawOk) continue;
			const textLower = text.toLowerCase();
			let ok = true;
			for (let t = lastIdx; t >= 0; t--) {
				if (!canPreparedTokenMatch(preparedTokens[t]!, textLower)) {
					ok = false;
					break;
				}
			}
			if (!ok) continue;
			let totalScore = 0;
			for (let t = 0; t < tokenCount; t++) {
				totalScore += scorePreparedTokenLower(preparedTokens[t]!, textLower);
			}
			if (getPenalty) totalScore += getPenalty(item);
			if (!(totalScore >= prevScore)) isSorted = false;
			prevScore = totalScore;
			hitItems.push(item);
			hitScores.push(totalScore);
		}
	}

	if (isSorted || hitItems.length <= 1) {
		return hitItems;
	}

	const count = hitItems.length;
	const order = new Array<number>(count);
	for (let i = 0; i < count; i++) order[i] = i;
	order.sort((a, b) => hitScores[a]! - hitScores[b]!);
	const out = new Array<T>(count);
	for (let i = 0; i < count; i++) {
		out[i] = hitItems[order[i]!]!;
	}
	return out;
}
