import { parse as partialParse } from "partial-json";
import type { ToolCall } from "../types.ts";

function isValidJsonEscapeCode(code: number): boolean {
	return (
		code === 0x22 || // "
		code === 0x5c || // \
		code === 0x2f || // /
		code === 0x62 || // b
		code === 0x66 || // f
		code === 0x6e || // n
		code === 0x72 || // r
		code === 0x74 // t
	);
}

function isHexDigitCode(code: number): boolean {
	return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function escapeControlCharCode(code: number): string {
	switch (code) {
		case 0x08:
			return "\\b";
		case 0x0c:
			return "\\f";
		case 0x0a:
			return "\\n";
		case 0x0d:
			return "\\r";
		case 0x09:
			return "\\t";
		default:
			return `\\u${code.toString(16).padStart(4, "0")}`;
	}
}

/**
 * Repairs malformed JSON string literals by:
 * - escaping raw control characters inside strings
 * - doubling backslashes before invalid escape characters
 */
export function repairJson(json: string): string {
	const len = json.length;
	let inString = false;
	let parts: string[] | undefined;
	let flushFrom = 0;

	for (let index = 0; index < len; index++) {
		const code = json.charCodeAt(index);

		if (!inString) {
			if (code === 0x22) {
				inString = true;
			}
			continue;
		}

		if (code === 0x22) {
			inString = false;
			continue;
		}

		if (code === 0x5c) {
			if (index + 1 >= len) {
				parts ??= [];
				parts.push(json.slice(flushFrom, index), "\\\\");
				flushFrom = index + 1;
				continue;
			}

			const nextCode = json.charCodeAt(index + 1);
			if (nextCode === 0x75) {
				if (
					index + 5 < len &&
					isHexDigitCode(json.charCodeAt(index + 2)) &&
					isHexDigitCode(json.charCodeAt(index + 3)) &&
					isHexDigitCode(json.charCodeAt(index + 4)) &&
					isHexDigitCode(json.charCodeAt(index + 5))
				) {
					index += 5;
					continue;
				}
			} else if (isValidJsonEscapeCode(nextCode)) {
				index += 1;
				continue;
			}

			parts ??= [];
			parts.push(json.slice(flushFrom, index), "\\\\");
			flushFrom = index + 1;
			continue;
		}

		if (code <= 0x1f) {
			parts ??= [];
			parts.push(json.slice(flushFrom, index), escapeControlCharCode(code));
			flushFrom = index + 1;
		}
	}

	if (!parts) return json;
	if (flushFrom < len) parts.push(json.slice(flushFrom));
	return parts.join("");
}

function isTrimWhitespaceCode(code: number): boolean {
	if (code <= 0x20) {
		return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c;
	}
	if (code < 0xa0) return false;
	return (
		code === 0xa0 ||
		code === 0xfeff ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000
	);
}

/**
 * Counts consecutive backslashes immediately preceding `pos` (exclusive).
 */
function countPrecedingBackslashes(str: string, pos: number): number {
	let count = 0;
	let i = pos - 1;
	while (i >= 0 && str.charCodeAt(i) === 0x5c) {
		count++;
		i--;
	}
	return count;
}

/**
 * Computes the safe cut index for closing an unterminated JSON string literal at `end`,
 * matching `partial-json` when the tail ends mid-escape (`\` or `\u[0-9a-fA-F]{0,3}`).
 */
function findIncompleteStringCutEnd(str: string, start: number, end: number): number {
	// Case 1: trailing odd number of backslashes (unterminated escape at end of string).
	const trailingSlashes = countPrecedingBackslashes(str, end);
	if ((trailingSlashes & 1) === 1) {
		return end - 1;
	}
	// Case 2: trailing `\u` with 0..3 hex digits (incomplete unicode escape).
	let hexCount = 0;
	let pos = end - 1;
	while (hexCount < 3 && pos > start && isHexDigitCode(str.charCodeAt(pos))) {
		hexCount++;
		pos--;
	}
	if (pos > start && str.charCodeAt(pos) === 0x75 && str.charCodeAt(pos - 1) === 0x5c) {
		if ((countPrecedingBackslashes(str, pos - 1) & 1) === 0) {
			return pos - 1;
		}
	}
	return end;
}

export function parseJsonWithRepair<T>(json: string): T {
	try {
		return JSON.parse(json) as T;
	} catch (error) {
		const repairedJson = repairJson(json);
		if (repairedJson !== json) {
			return JSON.parse(repairedJson) as T;
		}
		throw error;
	}
}

/**
 * Parses the model's complete arguments text of a finished tool call.
 *
 * Unlike {@link parseStreamingJson}, this never keeps a partially parsed prefix: once the call is
 * finished, text that is not a valid JSON object means the model sent malformed arguments. In that
 * case `arguments` is `{}` and `argumentsError` describes the problem, including the text the
 * model sent, so tool validation can report it back to the model.
 */
export function parseToolCallArguments(json: string | undefined): Pick<ToolCall, "arguments" | "argumentsError"> {
	if (!json?.trim()) return { arguments: {} };
	try {
		const parsed = parseJsonWithRepair<ToolCall["arguments"] | null>(json);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("Tool arguments must be a JSON object");
		}
		return { arguments: parsed };
	} catch (error) {
		return {
			arguments: {},
			argumentsError: `${error instanceof Error ? error.message : String(error)}\n\nReceived arguments:\n${json}`,
		};
	}
}

/**
 * Attempts to parse potentially incomplete JSON during streaming.
 * Always returns a valid object, even if the JSON is incomplete.
 *
 * @param partialJson The partial JSON string from streaming
 * @returns Parsed object or empty object if parsing fails
 */
export function parseStreamingJson<T = Record<string, unknown>>(partialJson: string | undefined): T {
	if (!partialJson) {
		return {} as T;
	}
	const len = partialJson.length;
	let start = 0;
	while (start < len && isTrimWhitespaceCode(partialJson.charCodeAt(start))) start++;
	if (start === len) {
		return {} as T;
	}
	let end = len;
	while (end > start && isTrimWhitespaceCode(partialJson.charCodeAt(end - 1))) end--;

	const firstCode = partialJson.charCodeAt(start);
	const lastCode = partialJson.charCodeAt(end - 1);

	// Fast path 1: potentially complete JSON value (object ending in `}`, array ending in `]`,
	// or scalar not starting with `{`/`[`).
	if (
		(firstCode === 0x7b && lastCode === 0x7d) ||
		(firstCode === 0x5b && lastCode === 0x5d) ||
		(firstCode !== 0x7b && firstCode !== 0x5b)
	) {
		try {
			return parseJsonWithRepair<T>(partialJson);
		} catch {
			// Fall through to partial parsing below.
		}
	}

	// Fast path 2: top-level streaming object (`{...`) where the current token is an unterminated
	// string value (99% of large streaming tool-call chunks like `write`/`edit`/`bash`) or a
	// completed value missing only the closing `}`. Closing the suffix and delegating to native
	// C++ `JSON.parse` avoids O(N) char-by-char JS parsing and repair scans on every delta.
	if (firstCode === 0x7b) {
		const cutEnd = findIncompleteStringCutEnd(partialJson, start, end);
		const prefix = start === 0 && cutEnd === len ? partialJson : partialJson.slice(start, cutEnd);
		try {
			return JSON.parse(`${prefix}"}`) as T;
		} catch {
			if (lastCode !== 0x2c && lastCode !== 0x3a) {
				const trimmed = start === 0 && end === len ? partialJson : partialJson.slice(start, end);
				try {
					return JSON.parse(`${trimmed}}`) as T;
				} catch {
					// Fall through to partial-json for nested containers, incomplete keys/literals, or repairs.
				}
			}
		}
	}

	try {
		const result = partialParse(partialJson);
		return (result ?? {}) as T;
	} catch {
		try {
			const repaired = repairJson(partialJson);
			if (repaired !== partialJson) {
				const result = partialParse(repaired);
				return (result ?? {}) as T;
			}
		} catch {
			// Ignore and return empty object below.
		}
		return {} as T;
	}
}
