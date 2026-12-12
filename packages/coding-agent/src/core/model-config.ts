/** Immutable, credential-blind models.json snapshot. */

import { readFile } from "node:fs/promises";
import { ProviderCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import {
	ModelCostSchema,
	ModelInputLimitsSchema,
	ModelInputModalitySchema,
	ModelPromptCacheSchema,
	ThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import {
	arr,
	bool,
	compile,
	lit,
	map,
	num,
	obj,
	opt,
	type Schema,
	str,
	unknown,
	unsafe,
	type ValidationError,
	type Validator,
} from "@earendil-works/pi-schema";
import { stripJsonComments } from "../utils/json.ts";
import { normalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import type { ModelsJsonProvider } from "./model-config-schema.ts";

export type { ModelsJsonModel, ModelsJsonModelOverride, ModelsJsonProvider } from "./model-config-schema.ts";

interface ValidatedModelsConfig {
	$schema?: string;
	providers: Record<string, ModelsJsonProvider>;
}

function withoutRequired(schema: object): Schema<unknown> {
	const copy: Record<string, unknown> = { ...schema };
	delete copy.required;
	return unsafe<unknown>(copy);
}

let validateModelsConfig: Validator<ValidatedModelsConfig> | undefined;

function getValidateModelsConfig(): Validator<ValidatedModelsConfig> {
	if (!validateModelsConfig) {
		const samplingParamsSchema = map(unknown());
		const samplingParamsByThinkingLevelSchema = obj(
			{
				off: opt(samplingParamsSchema),
				minimal: opt(samplingParamsSchema),
				low: opt(samplingParamsSchema),
				medium: opt(samplingParamsSchema),
				high: opt(samplingParamsSchema),
				xhigh: opt(samplingParamsSchema),
				max: opt(samplingParamsSchema),
			},
			{ open: true },
		);
		const headersSchema = map(str());
		const partialModelCostSchema = withoutRequired(ModelCostSchema);

		const modelDefinitionSchema = obj(
			{
				id: str({ minLength: 1 }),
				name: opt(str({ minLength: 1 })),
				api: opt(str({ minLength: 1 })),
				baseUrl: opt(str({ minLength: 1 })),
				reasoning: opt(bool()),
				thinkingLevelMap: opt(ThinkingLevelMapSchema),
				input: opt(arr(ModelInputModalitySchema)),
				inputLimits: opt(ModelInputLimitsSchema),
				cost: opt(ModelCostSchema),
				promptCache: opt(ModelPromptCacheSchema),
				contextWindow: opt(num({ exclusiveMinimum: 0 })),
				maxTokens: opt(num({ exclusiveMinimum: 0 })),
				samplingParams: opt(samplingParamsSchema),
				samplingParamsByThinkingLevel: opt(samplingParamsByThinkingLevelSchema),
				headers: opt(headersSchema),
				compat: opt(ProviderCompatSchema),
			},
			{ open: true },
		);

		const modelOverrideSchema = obj(
			{
				name: opt(str({ minLength: 1 })),
				reasoning: opt(bool()),
				thinkingLevelMap: opt(ThinkingLevelMapSchema),
				input: opt(arr(ModelInputModalitySchema)),
				inputLimits: opt(ModelInputLimitsSchema),
				cost: opt(partialModelCostSchema),
				promptCache: opt(ModelPromptCacheSchema),
				contextWindow: opt(num({ exclusiveMinimum: 0 })),
				maxTokens: opt(num({ exclusiveMinimum: 0 })),
				samplingParams: opt(samplingParamsSchema),
				samplingParamsByThinkingLevel: opt(samplingParamsByThinkingLevelSchema),
				headers: opt(headersSchema),
				compat: opt(ProviderCompatSchema),
			},
			{ open: true },
		);

		const providerConfigSchema = obj(
			{
				name: opt(str({ minLength: 1 })),
				baseUrl: opt(str({ minLength: 1 })),
				apiKey: opt(str({ minLength: 1 })),
				api: opt(str({ minLength: 1 })),
				oauth: opt(lit("radius")),
				headers: opt(headersSchema),
				compat: opt(ProviderCompatSchema),
				authHeader: opt(bool()),
				models: opt(arr(modelDefinitionSchema)),
				modelOverrides: opt(map(modelOverrideSchema)),
			},
			{ open: true },
		);

		const modelsConfigSchema = unsafe<ValidatedModelsConfig>(
			obj(
				{
					$schema: opt(str()),
					providers: map(providerConfigSchema),
				},
				{ open: true },
			),
		);
		validateModelsConfig = compile(modelsConfigSchema);
	}
	return validateModelsConfig;
}

function formatValidationPath(error: ValidationError): string {
	const path = error.path.replace(/^\//, "").replace(/\//g, ".");
	return path || "root";
}

function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

/** One immutable load of models.json. */
export class ModelConfig {
	private readonly providers: ReadonlyMap<string, ModelsJsonProvider>;
	private readonly error: string | undefined;

	private constructor(providers: ReadonlyMap<string, ModelsJsonProvider>, error?: string) {
		this.providers = providers;
		this.error = error;
	}

	static async load(modelsJsonPath: string | undefined): Promise<ModelConfig> {
		if (!modelsJsonPath) return new ModelConfig(new Map());
		const path = normalizePath(modelsJsonPath);
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") {
				return new ModelConfig(new Map());
			}
			return new ModelConfig(
				new Map(),
				`Failed to load models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(stripJsonComments(stripBom(content)));
		} catch (error) {
			return new ModelConfig(
				new Map(),
				`Failed to parse models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		const validator = getValidateModelsConfig();
		if (!validator.check(parsed)) {
			const errors =
				validator
					.errors(parsed)
					.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
					.join("\n") || "Unknown schema error";
			return new ModelConfig(new Map(), `Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
		}

		const providers = new Map<string, ModelsJsonProvider>();
		for (const [providerId, provider] of Object.entries(parsed.providers)) {
			providers.set(providerId, deepFreeze(structuredClone(provider)));
		}
		return new ModelConfig(providers);
	}

	getProvider(providerId: string): ModelsJsonProvider | undefined {
		return this.providers.get(providerId);
	}

	getProviderIds(): readonly string[] {
		return [...this.providers.keys()];
	}

	getError(): string | undefined {
		return this.error;
	}
}
