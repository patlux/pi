import { createRequire } from "node:module";
import { stripBom } from "./text.ts";

const require = createRequire(import.meta.url);
let yamlModule: typeof import("yaml") | undefined;
function parseYaml(yamlString: string): unknown {
	yamlModule ??= require("yaml") as typeof import("yaml");
	return yamlModule.parse(yamlString);
}

type ParsedFrontmatter<T extends Record<string, unknown>> = {
	frontmatter: T;
	body: string;
};

const SIMPLE_YAML_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const YAML_AMBIGUOUS_PLAIN_RE =
	/^(?:(?:null|~|true|false|yes|no|on|off|y|n|[-+]?\.(?:inf|nan))$|[+-]?(?:\d|\.\d)|0[xo]|\d{4}-\d{2})/i;
const YAML_PLAIN_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const YAML_PLAIN_INT_RE = /^(?:0|-?[1-9]\d{0,14})$/;
const YAML_PLAIN_START_FORBIDDEN = new Set([
	"-",
	"?",
	":",
	",",
	"[",
	"]",
	"{",
	"}",
	"#",
	"&",
	"*",
	"!",
	"|",
	">",
	"'",
	'"',
	"%",
	"@",
	"`",
]);

function parseSimpleScalar(rawVal: string): { ok: true; value: string | boolean | number } | { ok: false } {
	const ch0 = rawVal[0];
	if (ch0 === '"') {
		if (rawVal.length < 2 || rawVal[rawVal.length - 1] !== '"') return { ok: false };
		if (/\\[^"\\/bfnrtu]/.test(rawVal)) return { ok: false };
		try {
			const parsed = JSON.parse(rawVal);
			if (typeof parsed !== "string") return { ok: false };
			return { ok: true, value: parsed };
		} catch {
			return { ok: false };
		}
	}
	if (ch0 === "'") {
		if (rawVal.length < 2 || rawVal[rawVal.length - 1] !== "'") return { ok: false };
		const inner = rawVal.slice(1, -1);
		let unescaped = "";
		for (let i = 0; i < inner.length; i++) {
			if (inner[i] === "'") {
				if (inner[i + 1] === "'") {
					unescaped += "'";
					i++;
				} else {
					return { ok: false };
				}
			} else {
				unescaped += inner[i];
			}
		}
		return { ok: true, value: unescaped };
	}
	if (rawVal === "true") return { ok: true, value: true };
	if (rawVal === "false") return { ok: true, value: false };
	if (YAML_PLAIN_INT_RE.test(rawVal)) return { ok: true, value: Number(rawVal) };
	if (
		YAML_PLAIN_START_FORBIDDEN.has(ch0) ||
		rawVal.includes(": ") ||
		rawVal.includes(" #") ||
		rawVal.includes("\t") ||
		rawVal.endsWith(":") ||
		(YAML_AMBIGUOUS_PLAIN_RE.test(rawVal) && !YAML_PLAIN_SEMVER_RE.test(rawVal))
	) {
		return { ok: false };
	}
	return { ok: true, value: rawVal };
}

/**
 * Fast-path parser for common SKILL.md / prompt-template frontmatter (flat `key: value`,
 * `|` / `|-` / `>` / `>-` block scalars, and 1-level nested scalar maps) without loading the
 * 72-module `yaml` library. Returns null on any unsupported or ambiguous YAML construct so
 * full `yaml.parse()` handles it with exact fidelity.
 */
function tryParseSimpleFrontmatter(yamlString: string): Record<string, unknown> | null {
	const lines = yamlString.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		if (l.endsWith("\r")) lines[i] = l.slice(0, -1);
	}

	const result: Record<string, unknown> = {};
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		let firstNonSpace = 0;
		while (firstNonSpace < line.length && line.charCodeAt(firstNonSpace) === 0x20) firstNonSpace++;
		if (firstNonSpace === line.length || line.charCodeAt(firstNonSpace) === 0x23) {
			i++;
			continue;
		}
		if (firstNonSpace > 0 || line.charCodeAt(0) === 0x09) return null;

		const colon = line.indexOf(":");
		if (colon <= 0) return null;
		const key = line.slice(0, colon);
		if (!SIMPLE_YAML_KEY_RE.test(key) || Object.hasOwn(result, key)) return null;
		if (colon + 1 < line.length && line.charCodeAt(colon + 1) !== 0x20) return null;

		const rawVal = line.slice(colon + 1).trim();
		i++;

		// Block scalar: |, |-, >, >-
		if (rawVal === "|" || rawVal === "|-" || rawVal === ">" || rawVal === ">-") {
			const isFolded = rawVal[0] === ">";
			const stripTrailing = rawVal.length === 2;
			let blockIndent = -1;
			const blockLines: string[] = [];
			while (i < lines.length) {
				const bl = lines[i];
				let sp = 0;
				while (sp < bl.length && bl.charCodeAt(sp) === 0x20) sp++;
				if (sp === bl.length) {
					blockLines.push("");
					i++;
					continue;
				}
				if (bl.charCodeAt(0) === 0x09) return null;
				if (sp === 0) break;
				if (blockIndent === -1) blockIndent = sp;
				if (sp < blockIndent) return null;
				// More-indented lines inside folded scalars have subtle YAML folding rules -> fallback.
				if (isFolded && sp > blockIndent) return null;
				blockLines.push(bl.slice(blockIndent));
				i++;
			}
			if (blockIndent === -1) return null;
			// Count trailing empty lines: clip (`|` / `>`) keeps 1 final newline; strip (`|-` / `>-`) keeps 0.
			let end = blockLines.length;
			while (end > 0 && blockLines[end - 1] === "") end--;
			const bodyLines = blockLines.slice(0, end);
			let text: string;
			if (!isFolded) {
				text = bodyLines.join("\n");
			} else {
				// Fold single newlines between non-empty lines into spaces; preserve empty-line breaks.
				let out = "";
				let emptyRun = 0;
				for (let k = 0; k < bodyLines.length; k++) {
					const bl = bodyLines[k];
					if (bl === "") {
						emptyRun++;
					} else {
						if (out.length > 0) {
							out += emptyRun > 0 ? "\n".repeat(emptyRun) : " ";
						}
						emptyRun = 0;
						out += bl;
					}
				}
				text = out;
			}
			if (!stripTrailing && bodyLines.length > 0) text += "\n";
			result[key] = text;
			continue;
		}

		// Empty value followed by 1-level nested scalar mapping (e.g. `metadata:\n  author: ...`).
		if (rawVal.length === 0) {
			let mapIndent = -1;
			const nested: Record<string, unknown> = {};
			let nestedCount = 0;
			while (i < lines.length) {
				const nl = lines[i];
				let sp = 0;
				while (sp < nl.length && nl.charCodeAt(sp) === 0x20) sp++;
				if (sp === nl.length || nl.charCodeAt(sp) === 0x23) {
					i++;
					continue;
				}
				if (nl.charCodeAt(0) === 0x09) return null;
				if (sp === 0) break;
				if (mapIndent === -1) mapIndent = sp;
				if (sp !== mapIndent) return null;
				const sub = nl.slice(sp);
				const subColon = sub.indexOf(":");
				if (subColon <= 0) return null;
				const subKey = sub.slice(0, subColon);
				if (!SIMPLE_YAML_KEY_RE.test(subKey) || Object.hasOwn(nested, subKey)) return null;
				if (subColon + 1 < sub.length && sub.charCodeAt(subColon + 1) !== 0x20) return null;
				const subRaw = sub.slice(subColon + 1).trim();
				if (subRaw.length === 0) return null;
				const subParsed = parseSimpleScalar(subRaw);
				if (!subParsed.ok) return null;
				nested[subKey] = subParsed.value;
				nestedCount++;
				i++;
			}
			if (nestedCount === 0) return null;
			result[key] = nested;
			continue;
		}

		const parsed = parseSimpleScalar(rawVal);
		if (!parsed.ok) return null;
		result[key] = parsed.value;
	}
	return result;
}

const normalizeNewlines = (value: string): string =>
	value.includes("\r") ? value.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : value;

const extractFrontmatter = (content: string): { yamlString: string | null; body: string } => {
	const normalized = normalizeNewlines(stripBom(content));

	if (!normalized.startsWith("---")) {
		return { yamlString: null, body: normalized };
	}

	const endIndex = normalized.indexOf("\n---", 3);
	if (endIndex === -1) {
		return { yamlString: null, body: normalized };
	}

	return {
		yamlString: normalized.slice(4, endIndex),
		body: normalized.slice(endIndex + 4).trim(),
	};
};

function parseYamlString<T extends Record<string, unknown>>(yamlString: string): T {
	const fast = tryParseSimpleFrontmatter(yamlString);
	if (fast !== null) {
		return fast as T;
	}
	const parsed = parseYaml(yamlString);
	return (parsed ?? {}) as T;
}

export const parseFrontmatter = <T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): ParsedFrontmatter<T> => {
	const { yamlString, body } = extractFrontmatter(content);
	if (!yamlString) {
		return { frontmatter: {} as T, body };
	}
	return { frontmatter: parseYamlString<T>(yamlString), body };
};

/** Parse only the YAML frontmatter without normalizing or allocating the markdown body. */
export const parseFrontmatterOnly = <T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): T => {
	const stripped = stripBom(content);
	if (!stripped.startsWith("---")) {
		return {} as T;
	}
	const search = stripped.includes("\r") ? stripped.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : stripped;
	const endIndex = search.indexOf("\n---", 3);
	if (endIndex === -1) {
		return {} as T;
	}
	const yamlString = search.slice(4, endIndex);
	if (!yamlString) {
		return {} as T;
	}
	return parseYamlString<T>(yamlString);
};

export const stripFrontmatter = (content: string): string => parseFrontmatter(content).body;
