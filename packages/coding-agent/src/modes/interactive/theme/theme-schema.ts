/**
 * Theme JSON validation, kept out of `theme.ts` on purpose.
 *
 * Validating user-authored theme files needs typebox, which costs ~17 MB of module graph to import.
 * Palette lookup does not, so a presentation that only uses built-in themes should never pay for it.
 * `main.ts` installs this validator before runtime resource loading; other consumers can opt in with
 * `setThemeJsonValidator()`. Built-in themes do not need validation.
 */

import { type Static, type TProperties, Type } from "typebox";
import { THEME_TOKENS, type ThemeColorValues, type ThemeTokenDescriptors } from "./theme-tokens.ts";

export { validateThemeJson } from "./theme-validator.ts";

function colorValue(description?: string) {
	return Type.Union(
		[
			Type.String({
				description:
					"Hex color (#RGB or #RRGGBB), OKLCH or OKHSL color, variable reference, or empty string for terminal default",
			}),
			Type.Integer({
				minimum: 0,
				maximum: 255,
				description: "256-color palette index (0-255)",
			}),
		],
		description ? { description } : {},
	);
}

export const ColorValueSchema = colorValue();

export type ThemeColorValue = Static<typeof ColorValueSchema>;

function themeTokenProperties(tokens: ThemeTokenDescriptors): TProperties {
	const properties: TProperties = {};
	for (const [name, descriptor] of Object.entries(tokens)) {
		const schema = colorValue(descriptor.description);
		properties[name] = descriptor.fallback === undefined ? schema : Type.Optional(schema);
	}
	return properties;
}

const ThemeColorsSchema = Type.Unsafe<ThemeColorValues<ThemeColorValue>>(
	Type.Object(themeTokenProperties(THEME_TOKENS), {
		description:
			"Theme color definitions (scrollbar, thinkingMax, and search highlight colors are optional and use compatible fallbacks)",
		additionalProperties: false,
	}),
);

export const ThemeJsonSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String({ description: "JSON schema reference" })),
		name: Type.String({
			pattern: "^[^/]+$",
			description:
				"Theme name. Must not contain '/' because it is reserved for automatic light/dark theme settings.",
		}),
		appearance: Type.Optional(
			Type.Union([Type.Literal("dark"), Type.Literal("light")], {
				description: "Background the theme is designed for. Detected from the theme colors when omitted.",
			}),
		),
		vars: Type.Optional(
			Type.Record(Type.String(), ColorValueSchema, {
				description: "Reusable color variables",
			}),
		),
		colors: ThemeColorsSchema,
		export: Type.Optional(
			Type.Object(
				{
					pageBg: Type.Optional(colorValue("Page background color")),
					cardBg: Type.Optional(colorValue("Card/container background color")),
					infoBg: Type.Optional(colorValue("Info sections background (system prompt, notices)")),
				},
				{
					description: "Optional colors for HTML export (defaults derived from userMessageBg if not specified)",
					additionalProperties: false,
				},
			),
		),
	},
	{
		title: "Pi Coding Agent Theme",
		description: "Theme schema for Pi coding agent",
		additionalProperties: false,
	},
);

export type ValidatedThemeJson = Static<typeof ThemeJsonSchema>;
