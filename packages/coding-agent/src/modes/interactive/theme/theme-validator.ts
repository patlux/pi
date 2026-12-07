/**
 * Zero-dependency runtime validator for user-authored theme JSON files.
 *
 * Matches `ThemeJsonSchema` in `./theme-schema.ts` without importing `typebox` or
 * `typebox/compile` on startup.
 */

import type { ValidatedThemeJson } from "./theme-schema.ts";
import { THEME_TOKENS } from "./theme-tokens.ts";

const THEME_NAME_RE = /^[^/]+$/;
const ROOT_KEYS = new Set(["$schema", "name", "appearance", "vars", "colors", "export"]);
const EXPORT_KEYS = new Set(["pageBg", "cardBg", "infoBg"]);
const REQUIRED_COLOR_KEYS: readonly string[] = Object.entries(THEME_TOKENS)
	.filter(([, descriptor]) => !("fallback" in descriptor) || descriptor.fallback === undefined)
	.map(([name]) => name);
const ALLOWED_COLOR_KEYS = new Set(Object.keys(THEME_TOKENS));

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isColorValue(value: unknown): boolean {
	if (typeof value === "string") return true;
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

/** Validate one theme document, throwing a message that names the offending tokens. */
export function validateThemeJson(label: string, json: unknown): ValidatedThemeJson {
	if (isRecord(json) && typeof json.name === "string" && json.name.includes("/")) {
		throw new Error(
			`Invalid theme name "${json.name}": theme names cannot contain "/" because it is reserved for automatic light/dark theme settings.`,
		);
	}

	const missingColors = new Set<string>();
	const otherErrors: string[] = [];

	if (!isRecord(json)) {
		otherErrors.push("  - /: expected object");
	} else {
		for (const key of Object.keys(json)) {
			if (!ROOT_KEYS.has(key)) {
				otherErrors.push(`  - /${key}: must NOT have additional properties`);
			}
		}

		if (json.$schema !== undefined && typeof json.$schema !== "string") {
			otherErrors.push("  - /$schema: expected string");
		}

		if (typeof json.name !== "string") {
			otherErrors.push("  - /name: expected required string");
		} else if (!THEME_NAME_RE.test(json.name)) {
			otherErrors.push('  - /name: must match pattern "^[^/]+$"');
		}

		if (json.appearance !== undefined && json.appearance !== "dark" && json.appearance !== "light") {
			otherErrors.push('  - /appearance: expected "dark" or "light"');
		}

		if (json.vars !== undefined) {
			if (!isRecord(json.vars)) {
				otherErrors.push("  - /vars: expected object");
			} else {
				for (const [varName, varValue] of Object.entries(json.vars)) {
					if (!isColorValue(varValue)) {
						otherErrors.push(`  - /vars/${varName}: expected string or integer 0-255`);
					}
				}
			}
		}

		if (!isRecord(json.colors)) {
			otherErrors.push("  - /colors: expected object");
		} else {
			for (const requiredKey of REQUIRED_COLOR_KEYS) {
				if (!Object.hasOwn(json.colors, requiredKey) || json.colors[requiredKey] === undefined) {
					missingColors.add(requiredKey);
				}
			}
			for (const [colorKey, colorValue] of Object.entries(json.colors)) {
				if (!ALLOWED_COLOR_KEYS.has(colorKey)) {
					otherErrors.push(`  - /colors/${colorKey}: must NOT have additional properties`);
				} else if (colorValue !== undefined && !isColorValue(colorValue)) {
					otherErrors.push(`  - /colors/${colorKey}: expected string or integer 0-255`);
				}
			}
		}

		if (json.export !== undefined) {
			if (!isRecord(json.export)) {
				otherErrors.push("  - /export: expected object");
			} else {
				for (const [exportKey, exportValue] of Object.entries(json.export)) {
					if (!EXPORT_KEYS.has(exportKey)) {
						otherErrors.push(`  - /export/${exportKey}: must NOT have additional properties`);
					} else if (exportValue !== undefined && !isColorValue(exportValue)) {
						otherErrors.push(`  - /export/${exportKey}: expected string or integer 0-255`);
					}
				}
			}
		}
	}

	if (missingColors.size > 0 || otherErrors.length > 0) {
		let errorMessage = `Invalid theme "${label}":\n`;
		if (missingColors.size > 0) {
			errorMessage += "\nMissing required color tokens:\n";
			errorMessage += Array.from(missingColors)
				.sort()
				.map((color) => `  - ${color}`)
				.join("\n");
			errorMessage += '\n\nPlease add these colors to your theme\'s "colors" object.';
			errorMessage += "\nSee the built-in themes (dark.json, light.json) for reference values.";
		}
		if (otherErrors.length > 0) {
			errorMessage += `\n\nOther errors:\n${otherErrors.join("\n")}`;
		}

		throw new Error(errorMessage);
	}

	return json as ValidatedThemeJson;
}
