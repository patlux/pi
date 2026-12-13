/**
 * Extension loader - loads TypeScript extension modules using jiti.
 *
 */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type { KeyId } from "@earendil-works/pi-tui";
import type { createJiti } from "jiti";
import { CONFIG_DIR_NAME, getAgentDir, getPackageDir, isBunBinary, isBundledNode, isBunRuntime } from "../../config.ts";
import { canonicalizePath, pathsEqual, resolvePath } from "../../utils/paths.ts";
import { createEventBus, type EventBus } from "../event-bus.ts";
import type { ExecOptions } from "../exec.ts";
import { execCommand } from "../exec.ts";
import { type McpServerConfig, McpServerRegistry, validateMcpServerConfig } from "../mcp-servers.ts";
import { readPiManifest } from "../pi-manifest.ts";
import {
	createSyntheticSourceInfo,
	getResourcePathKey,
	getSyntheticPathSource,
	isSyntheticPath,
} from "../source-info.ts";
import { time } from "../timings.ts";
import type { ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";
import type {
	EntryRenderer,
	Extension,
	ExtensionAPI,
	ExtensionFactory,
	ExtensionRuntime,
	ExtensionVirtualModel,
	LoadExtensionsResult,
	MarkdownMessageType,
	MarkdownTransformer,
	MarkdownTransformerOptions,
	MessageRenderer,
	PendingNamespace,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
	ToolNamespace,
	ToolRendererResolver,
	UsageRecord,
} from "./types.ts";

const require = createRequire(import.meta.url);

const isNodeSeaBinary =
	("sea" in process.features && process.features.sea === true) ||
	process.getBuiltinModule("node:sea")?.isSea() === true;
const isTypeScriptSourceRuntime = !isBunBinary && path.extname(fileURLToPath(import.meta.url)) === ".ts";
const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode;

let createJitiPromise: Promise<typeof createJiti> | undefined;

function getCreateJiti(): Promise<typeof createJiti> {
	createJitiPromise ??= (usesEmbeddedModules ? import("./jiti-static-loader.ts") : import("./jiti-loader.ts")).then(
		(module) => module.createJiti,
	);
	return createJitiPromise;
}

let virtualModulesPromise: Promise<Record<string, unknown>> | undefined;

function getVirtualModules(): Promise<Record<string, unknown>> {
	virtualModulesPromise ??= import("./virtual-modules.ts").then((module) => module.VIRTUAL_MODULES);
	return virtualModulesPromise;
}

interface BunPluginBuild {
	module(specifier: string, callback: () => { exports: unknown; loader: "object" }): void;
}

interface BunGlobalWithPlugin {
	plugin?: (plugin: { name: string; setup: (build: BunPluginBuild) => void }) => void;
}

let bunHostModulesRegistered = false;
const bunLoadedFiles = new Set<string>();
const bunLoadedRelativeDirs = new Set<string>();
const RELATIVE_IMPORT_RE = /(?:from\s*["']\.|import\s*\(\s*["']\.|require\s*\(\s*["']\.|import\s*["']\.)/;

function createLazyHostModuleLoaders(): ReadonlyArray<readonly [string, () => unknown]> {
	const makeCachedLoader = (resolvedPath: string): (() => unknown) => {
		let cached: unknown;
		let loaded = false;
		return () => {
			if (!loaded) {
				cached = require(resolvedPath);
				loaded = true;
			}
			return cached;
		};
	};

	if (isBundledNode) {
		// In the esbuild code-split bundle, load each host module from its dedicated
		// bundle facade so extensions share exact chunk singletons and class identities
		// with cli-runtime while staying strictly lazy per imported specifier.
		const bundleDir = path.join(getPackageDir(), "dist", "bundle");
		const loadTypebox = makeCachedLoader(path.join(bundleDir, "vm-typebox.js"));
		const loadTypeboxCompile = makeCachedLoader(path.join(bundleDir, "vm-typebox-compile.js"));
		const loadTypeboxValue = makeCachedLoader(path.join(bundleDir, "vm-typebox-value.js"));
		const loadPiAgentCore = makeCachedLoader(path.join(bundleDir, "vm-pi-agent-core.js"));
		const loadPiTui = makeCachedLoader(path.join(bundleDir, "vm-pi-tui.js"));
		const loadPiAiExtensionView = makeCachedLoader(path.join(bundleDir, "vm-pi-ai.js"));
		const loadPiAiModels = makeCachedLoader(path.join(bundleDir, "vm-pi-ai-models.js"));
		const loadPiAiOauth = makeCachedLoader(path.join(bundleDir, "vm-pi-ai-oauth.js"));
		const loadPiAiProviders = makeCachedLoader(path.join(bundleDir, "vm-pi-ai-providers.js"));
		const loadPiCodingAgent = makeCachedLoader(path.join(bundleDir, "index.js"));
		return [
			["typebox", loadTypebox],
			["typebox/compile", loadTypeboxCompile],
			["typebox/value", loadTypeboxValue],
			["@sinclair/typebox", loadTypebox],
			["@sinclair/typebox/compile", loadTypeboxCompile],
			["@sinclair/typebox/value", loadTypeboxValue],
			["@earendil-works/pi-agent-core", loadPiAgentCore],
			["@earendil-works/pi-tui", loadPiTui],
			["@earendil-works/pi-ai", loadPiAiExtensionView],
			["@earendil-works/pi-ai/compat", loadPiAiExtensionView],
			["@earendil-works/pi-ai/models", loadPiAiModels],
			["@earendil-works/pi-ai/oauth", loadPiAiOauth],
			["@earendil-works/pi-ai/providers/all", loadPiAiProviders],
			["@earendil-works/pi-coding-agent", loadPiCodingAgent],
			["@mariozechner/pi-agent-core", loadPiAgentCore],
			["@mariozechner/pi-tui", loadPiTui],
			["@mariozechner/pi-ai", loadPiAiExtensionView],
			["@mariozechner/pi-ai/compat", loadPiAiExtensionView],
			["@mariozechner/pi-ai/models", loadPiAiModels],
			["@mariozechner/pi-ai/oauth", loadPiAiOauth],
			["@mariozechner/pi-ai/providers/all", loadPiAiProviders],
			["@mariozechner/pi-coding-agent", loadPiCodingAgent],
		];
	}

	// Resolve BEFORE Bun.plugin registers bare-specifier `build.module` hooks so Bun
	// returns real on-disk paths and lazy synchronous `require(resolved)` never
	// recurses or deadlocks on mutual module evaluation. Use `Bun.resolveSync` so
	// ESM-only `"exports"` maps resolve cleanly in installed npm/Nix layouts too.
	const loaderDir = path.dirname(fileURLToPath(import.meta.url));
	const bunGlobal = (globalThis as { Bun?: { resolveSync?: (specifier: string, parent: string) => string } }).Bun;
	const resolveHost = (specifier: string): string =>
		typeof bunGlobal?.resolveSync === "function"
			? bunGlobal.resolveSync(specifier, loaderDir)
			: require.resolve(specifier);
	const typeboxPath = resolveHost("typebox");
	const typeboxCompilePath = resolveHost("typebox/compile");
	const typeboxValuePath = resolveHost("typebox/value");
	const piAgentCorePath = resolveHost("@earendil-works/pi-agent-core");
	const piTuiPath = resolveHost("@earendil-works/pi-tui");
	const piAiCompatPath = resolveHost("@earendil-works/pi-ai/compat");
	const piAiModelsPath = resolveHost("@earendil-works/pi-ai/models");
	const piAiOauthPath = resolveHost("@earendil-works/pi-ai/oauth");
	const piAiProvidersPath = resolveHost("@earendil-works/pi-ai/providers/all");
	const piCodingAgentPath = path.resolve(loaderDir, "..", "..", "index.js");

	const loadTypebox = makeCachedLoader(typeboxPath);
	const loadTypeboxCompile = makeCachedLoader(typeboxCompilePath);
	const loadTypeboxValue = makeCachedLoader(typeboxValuePath);
	const loadPiAgentCore = makeCachedLoader(piAgentCorePath);
	const loadPiTui = makeCachedLoader(piTuiPath);
	const loadPiAiCompat = makeCachedLoader(piAiCompatPath);
	let piAiExtensionViewCached: Record<string, unknown> | undefined;
	const loadPiAiExtensionView = (): Record<string, unknown> => {
		if (!piAiExtensionViewCached) {
			const compat = loadPiAiCompat() as Record<string, unknown>;
			const tb = loadTypebox() as { Type: { Unsafe: (schema: Record<string, unknown>) => unknown } };
			const StringEnum = (values: readonly string[], options?: { description?: string; default?: string }) =>
				tb.Type.Unsafe({
					type: "string",
					enum: values,
					...(options?.description && { description: options.description }),
					...(options?.default && { default: options.default }),
				});
			piAiExtensionViewCached = { ...compat, Type: tb.Type, StringEnum };
		}
		return piAiExtensionViewCached;
	};
	const loadPiAiModels = makeCachedLoader(piAiModelsPath);
	const loadPiAiOauth = makeCachedLoader(piAiOauthPath);
	const loadPiAiProviders = makeCachedLoader(piAiProvidersPath);
	const loadPiCodingAgent = makeCachedLoader(piCodingAgentPath);

	return [
		["typebox", loadTypebox],
		["typebox/compile", loadTypeboxCompile],
		["typebox/value", loadTypeboxValue],
		["@sinclair/typebox", loadTypebox],
		["@sinclair/typebox/compile", loadTypeboxCompile],
		["@sinclair/typebox/value", loadTypeboxValue],
		["@earendil-works/pi-agent-core", loadPiAgentCore],
		["@earendil-works/pi-tui", loadPiTui],
		["@earendil-works/pi-ai", loadPiAiExtensionView],
		["@earendil-works/pi-ai/compat", loadPiAiExtensionView],
		["@earendil-works/pi-ai/models", loadPiAiModels],
		["@earendil-works/pi-ai/oauth", loadPiAiOauth],
		["@earendil-works/pi-ai/providers/all", loadPiAiProviders],
		["@earendil-works/pi-coding-agent", loadPiCodingAgent],
		["@mariozechner/pi-agent-core", loadPiAgentCore],
		["@mariozechner/pi-tui", loadPiTui],
		["@mariozechner/pi-ai", loadPiAiExtensionView],
		["@mariozechner/pi-ai/compat", loadPiAiExtensionView],
		["@mariozechner/pi-ai/models", loadPiAiModels],
		["@mariozechner/pi-ai/oauth", loadPiAiOauth],
		["@mariozechner/pi-ai/providers/all", loadPiAiProviders],
		["@mariozechner/pi-coding-agent", loadPiCodingAgent],
	];
}

function getBunPluginApi(): BunGlobalWithPlugin["plugin"] | undefined {
	if (!isBunRuntime || isBunBinary || isNodeSeaBinary || isTypeScriptSourceRuntime) return undefined;
	const bun = (globalThis as { Bun?: BunGlobalWithPlugin }).Bun;
	return typeof bun?.plugin === "function" ? bun.plugin.bind(bun) : undefined;
}

async function ensureBunHostModulesPlugin(): Promise<boolean> {
	if (bunHostModulesRegistered) return true;
	const registerPlugin = getBunPluginApi();
	if (!registerPlugin) return false;
	const loaders = createLazyHostModuleLoaders();
	registerPlugin({
		name: "pi-extension-host-modules",
		setup(build) {
			for (const [specifier, load] of loaders) {
				build.module(specifier, () => ({ exports: load(), loader: "object" }));
			}
		},
	});
	bunHostModulesRegistered = true;
	return true;
}

function fileHasRelativeImports(filePath: string): boolean {
	try {
		return RELATIVE_IMPORT_RE.test(fs.readFileSync(filePath, "utf8"));
	} catch {
		return true;
	}
}

/**
 * Get aliases for jiti (used in built Node.js mode).
 * In compiled binary mode, virtualModules is used instead.
 */
let _aliases: Record<string, string> | null = null;

function getAliases(): Record<string, string> {
	if (_aliases) return _aliases;

	const __dirname = path.dirname(fileURLToPath(import.meta.url));
	const packageIndex = path.resolve(__dirname, "../..", "index.js");

	const typeboxEntry = require.resolve("typebox");
	const typeboxCompileEntry = require.resolve("typebox/compile");
	const typeboxValueEntry = require.resolve("typebox/value");

	const packagesRoot = path.resolve(__dirname, "../../../../");
	const resolveWorkspaceOrImport = (workspaceRelativePath: string, specifier: string): string => {
		const workspacePath = path.join(packagesRoot, workspaceRelativePath);
		if (fs.existsSync(workspacePath)) {
			return workspacePath;
		}
		return fileURLToPath(import.meta.resolve(specifier));
	};

	const piCodingAgentEntry = packageIndex;
	const piAgentCoreEntry = resolveWorkspaceOrImport("agent/dist/index.js", "@earendil-works/pi-agent-core");
	const piTuiEntry = resolveWorkspaceOrImport("tui/dist/index.js", "@earendil-works/pi-tui");
	// Extensions resolve the pi-ai root to the extension view: the compat
	// entrypoint (a strict superset of the core entrypoint) plus TypeBox's Type,
	// Static and TSchema, so extensions using the old global API and pi-ai's
	// former TypeBox re-exports keep working.
	const piAiCompatEntry = path.resolve(__dirname, "pi-ai-extension-view.js");
	const piAiModelsEntry = resolveWorkspaceOrImport("ai/dist/models.js", "@earendil-works/pi-ai/models");
	const piAiOauthEntry = resolveWorkspaceOrImport("ai/dist/oauth.js", "@earendil-works/pi-ai/oauth");
	const piAiProvidersEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/all.js",
		"@earendil-works/pi-ai/providers/all",
	);

	_aliases = {
		"@earendil-works/pi-coding-agent": piCodingAgentEntry,
		"@earendil-works/pi-agent-core": piAgentCoreEntry,
		"@earendil-works/pi-tui": piTuiEntry,
		"@earendil-works/pi-ai/providers/all": piAiProvidersEntry,
		"@earendil-works/pi-ai/compat": piAiCompatEntry,
		"@earendil-works/pi-ai/models": piAiModelsEntry,
		"@earendil-works/pi-ai/oauth": piAiOauthEntry,
		"@earendil-works/pi-ai": piAiCompatEntry,
		"@mariozechner/pi-coding-agent": piCodingAgentEntry,
		"@mariozechner/pi-agent-core": piAgentCoreEntry,
		"@mariozechner/pi-tui": piTuiEntry,
		"@mariozechner/pi-ai/providers/all": piAiProvidersEntry,
		"@mariozechner/pi-ai/compat": piAiCompatEntry,
		"@mariozechner/pi-ai/models": piAiModelsEntry,
		"@mariozechner/pi-ai/oauth": piAiOauthEntry,
		"@mariozechner/pi-ai": piAiCompatEntry,
		typebox: typeboxEntry,
		"typebox/compile": typeboxCompileEntry,
		"typebox/value": typeboxValueEntry,
		"@sinclair/typebox": typeboxEntry,
		"@sinclair/typebox/compile": typeboxCompileEntry,
		"@sinclair/typebox/value": typeboxValueEntry,
	};

	return _aliases;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

let extensionCacheCwd: string | undefined;
let extensionCacheGeneration = 0;
const extensionCache = new Map<string, ExtensionFactory>();

interface ExtensionCacheToken {
	cwd: string;
	generation: number;
}

export function clearExtensionCache(): void {
	extensionCache.clear();
	extensionCacheCwd = undefined;
	extensionCacheGeneration++;
}

function useExtensionCacheCwd(cwd: string): ExtensionCacheToken {
	const resolvedCwd = resolvePath(cwd);
	if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
		clearExtensionCache();
	}
	extensionCacheCwd = resolvedCwd;
	return { cwd: resolvedCwd, generation: extensionCacheGeneration };
}

/**
 * Create a runtime with throwing stubs for action methods.
 * Runner.bindCore() replaces these with real implementations.
 */
export function createExtensionRuntime(): ExtensionRuntime {
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const eventBusUnsubscribers = new Set<() => void>();
	const assertActive = () => {
		if (state.staleMessage) {
			throw new Error(state.staleMessage);
		}
	};

	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		appendUsage: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		getSettings: notInitialized,
		setActiveTools: notInitialized,
		// registerTool() is valid during extension load; refresh is only needed post-bind.
		refreshTools: () => {},
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		flagValues: new Map(),
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		mcpServers: new McpServerRegistry(),
		pendingNamespaces: new Map(),
		pendingVirtualModelRegistrations: [],
		createContext: notInitialized,
		assertActive,
		invalidate: (message) => {
			if (state.staleMessage) return;
			state.staleMessage =
				message ??
				"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
			for (const unsubscribe of eventBusUnsubscribers) unsubscribe();
			eventBusUnsubscribers.clear();
		},
		trackEventBusSubscription: (unsubscribe) => {
			let active = true;
			const trackedUnsubscribe = () => {
				if (!active) return;
				active = false;
				eventBusUnsubscribers.delete(trackedUnsubscribe);
				unsubscribe();
			};
			eventBusUnsubscribers.add(trackedUnsubscribe);
			return trackedUnsubscribe;
		},
		// Nothing can show an error yet. The runner replaces this when it is created.
		reportError: () => {},
		// Pre-bind: queue registrations so bindCore() can flush them once the
		// model registry is available. bindCore() replaces both with direct calls.
		registerProvider: (name, config, extensionPath = "<unknown>") => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath });
		},
		registerNativeProvider: (provider, extensionPath = "<unknown>") => {
			runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath });
		},
		unregisterProvider: (name) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);
			runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
				(r) => r.provider.id !== name,
			);
		},
		registerVirtualModel: (definition, extensionPath = "<unknown>") => {
			runtime.pendingVirtualModelRegistrations.push({ definition, extensionPath });
		},
		unregisterVirtualModel: (provider, id) => {
			runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter(
				({ definition }) => definition.provider !== provider || definition.id !== id,
			);
		},
	};

	return runtime;
}

/**
 * Create the ExtensionAPI for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
const DEFAULT_MARKDOWN_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];

function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
): { api: ExtensionAPI; commit: () => void; discard: () => void } {
	const pendingFlagValues = new Map<string, boolean | string>();
	const pendingRuntimeChanges: Array<() => void> = [];
	const loadingUnsubscribers: Array<() => void> = [];
	let state: "loading" | "active" | "failed" = "loading";
	const assertActive = () => {
		if (state === "failed") {
			throw new Error(`Extension "${extension.path}" failed to load and its API is no longer active.`);
		}
		runtime.assertActive();
	};
	const applyRuntimeChange = (change: () => void) => {
		if (state === "loading") pendingRuntimeChanges.push(change);
		else change();
	};
	const clearPending = () => {
		pendingFlagValues.clear();
		pendingRuntimeChanges.length = 0;
		loadingUnsubscribers.length = 0;
	};

	const api = {
		// Registration methods - write to extension
		on(event: string, handler: HandlerFn): () => void {
			assertActive();
			const registeredHandler: HandlerFn = (...args) => handler(...args);
			const list = extension.handlers.get(event) ?? [];
			list.push(registeredHandler);
			extension.handlers.set(event, list);

			return () => {
				const handlers = extension.handlers.get(event);
				if (!handlers) return;
				const handlerIndex = handlers.indexOf(registeredHandler);
				if (handlerIndex === -1) return;
				handlers.splice(handlerIndex, 1);
				if (handlers.length === 0) extension.handlers.delete(event);
			};
		},

		registerTool(tool: ToolDefinition): void {
			assertActive();
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			extension.tools.set(tool.name, {
				definition: tool,
				sourceInfo: extension.sourceInfo,
			});
			runtime.refreshTools();
		},

		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			assertActive();
			if (typeof name !== "string" || name.length === 0) {
				throw new Error(
					`Command registered by extension "${extension.path}" must have a non-empty string name. Use pi.registerCommand("name", { description, handler }).`,
				);
			}
			if (typeof options?.handler !== "function") {
				throw new Error(`Command "/${name}" registered by extension "${extension.path}" must define handler().`);
			}
			extension.commands.set(name, {
				name,
				sourceInfo: extension.sourceInfo,
				...options,
			});
		},

		registerShortcut(
			shortcut: KeyId,
			options: {
				description?: string;
				handler: (ctx: import("./types.ts").ExtensionContext) => Promise<void> | void;
			},
		): void {
			assertActive();
			extension.shortcuts.set(shortcut, { shortcut, extensionPath: extension.path, ...options });
		},

		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			assertActive();
			if (options.default !== undefined && typeof options.default !== options.type) {
				throw new Error(
					`Invalid default for flag "${name}": expected ${options.type}, got ${typeof options.default}`,
				);
			}
			extension.flags.set(name, { name, extensionPath: extension.path, ...options });
			if (options.default !== undefined && !runtime.flagValues.has(name)) {
				if (state === "loading") {
					if (!pendingFlagValues.has(name)) pendingFlagValues.set(name, options.default);
				} else {
					runtime.flagValues.set(name, options.default);
				}
			}
		},

		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			assertActive();
			extension.messageRenderers.set(customType, renderer as MessageRenderer);
		},

		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
			assertActive();
			extension.markdownTransformer = {
				transformer,
				messageTypes: new Set(options?.messageTypes ?? DEFAULT_MARKDOWN_MESSAGE_TYPES),
			};
		},

		registerEntryRenderer<T>(customType: string, renderer: EntryRenderer<T>): void {
			assertActive();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(customType, renderer as EntryRenderer);
		},

		registerToolRenderer(resolver: ToolRendererResolver): void {
			assertActive();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push(resolver);
		},

		// Flag access - checks extension registered it, reads from runtime
		getFlag(name: string): boolean | string | undefined {
			assertActive();
			if (!extension.flags.has(name)) return undefined;
			return runtime.flagValues.has(name) ? runtime.flagValues.get(name) : pendingFlagValues.get(name);
		},

		// Action methods - delegate to shared runtime
		sendMessage(message, options): void {
			assertActive();
			runtime.sendMessage(message, options);
		},

		sendUserMessage(content, options): void {
			assertActive();
			runtime.sendUserMessage(content, options);
		},

		appendEntry(customType: string, data?: unknown): void {
			assertActive();
			runtime.appendEntry(customType, data);
		},

		appendUsage(record: UsageRecord): void {
			assertActive();
			runtime.appendUsage(record);
		},

		setSessionName(name: string): void {
			assertActive();
			runtime.setSessionName(name);
		},

		getSessionName(): string | undefined {
			assertActive();
			return runtime.getSessionName();
		},

		setLabel(entryId: string, label: string | undefined): void {
			assertActive();
			runtime.setLabel(entryId, label);
		},

		exec(command: string, args: string[], options?: ExecOptions) {
			assertActive();
			return execCommand(command, args, options?.cwd ?? cwd, options);
		},

		getActiveTools(): string[] {
			assertActive();
			return runtime.getActiveTools();
		},

		getAllTools() {
			assertActive();
			return runtime.getAllTools();
		},

		registerPendingNamespace(namespace: ToolNamespace, ready: Promise<unknown>) {
			assertActive();
			const entry: PendingNamespace = { namespace, ready: ready.then(() => undefined) };
			runtime.pendingNamespaces.set(namespace.name, entry);
			// A later declaration of the name replaced this one; its end is the later one's. Readers see a failure.
			const end = () => {
				if (runtime.pendingNamespaces.get(namespace.name) === entry)
					runtime.pendingNamespaces.delete(namespace.name);
			};
			entry.ready.then(end, end);
		},

		getPendingNamespaces() {
			assertActive();
			return [...runtime.pendingNamespaces.values()];
		},

		getSettings() {
			assertActive();
			return runtime.getSettings();
		},

		setActiveTools(toolNames: string[]): void {
			assertActive();
			runtime.setActiveTools(toolNames);
		},

		getCommands() {
			assertActive();
			return runtime.getCommands();
		},

		setModel(model) {
			assertActive();
			return runtime.setModel(model);
		},

		getThinkingLevel() {
			assertActive();
			return runtime.getThinkingLevel();
		},

		setThinkingLevel(level) {
			assertActive();
			runtime.setThinkingLevel(level);
		},

		registerProvider(providerOrName: Provider | string, config?: ProviderConfig) {
			assertActive();
			if (typeof providerOrName === "string") {
				if (!config) throw new Error("Provider config is required when registering by name");
				applyRuntimeChange(() => runtime.registerProvider(providerOrName, config, extension.path));
				return;
			}
			applyRuntimeChange(() => runtime.registerNativeProvider(providerOrName, extension.path));
		},

		unregisterProvider(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterProvider(name, extension.path));
		},

		registerMcpServer(name: string, config: McpServerConfig) {
			assertActive();
			const validated = validateMcpServerConfig(name, config);
			if (typeof validated === "string") {
				throw new Error(`Invalid MCP server registered by extension "${extension.path}": ${validated}`);
			}
			const owner = runtime.mcpServers.get(name)?.extensionPath;
			if (owner !== undefined && owner !== extension.path) {
				throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
			}
			// Names that differ only in `-` and `_` would share a namespace.
			const clash = runtime.mcpServers
				.list()
				.find((server) => server.name !== name && mcpNamespace(server.name) === mcpNamespace(name));
			if (clash) throw new Error(`MCP server "${name}" conflicts with registered server "${clash.name}"`);
			const server = { name, config: structuredClone(validated), extensionPath: extension.path };
			applyRuntimeChange(() => runtime.mcpServers.register(server));
		},

		unregisterMcpServer(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.mcpServers.unregister(name, extension.path));
		},

		getMcpServers() {
			assertActive();
			return runtime.mcpServers.list();
		},

		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>) {
			assertActive();
			// Routing runs after the runner binds, so the context is created per request. The state
			// comes from the session branch that this router wrote.
			const definition: VirtualModelDefinition = {
				...model,
				route: (request) => model.route(request as ModelRouteRequest<TState>, runtime.createContext()),
			};
			applyRuntimeChange(() => runtime.registerVirtualModel(definition, extension.path));
		},

		unregisterVirtualModel(provider: string, id: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterVirtualModel(provider, id));
		},

		events: {
			emit(channel, data) {
				assertActive();
				eventBus.emit(channel, data);
			},
			on(channel, handler) {
				assertActive();
				// Report a throwing handler like other extension errors. The event bus would print it with
				// console.error, which draws over the interactive TUI (#11264).
				const reportingHandler = async (data: unknown) => {
					try {
						await handler(data);
					} catch (error) {
						runtime.reportError({
							extensionPath: extension.path,
							event: `events:${channel}`,
							error: error instanceof Error ? error.message : String(error),
							stack: error instanceof Error ? error.stack : undefined,
						});
					}
				};
				const unsubscribe = runtime.trackEventBusSubscription(eventBus.on(channel, reportingHandler));
				if (state === "loading") loadingUnsubscribers.push(unsubscribe);
				return unsubscribe;
			},
		},
	} as ExtensionAPI;

	return {
		api,
		commit: () => {
			if (state !== "loading") return;
			runtime.assertActive();
			for (const [name, value] of pendingFlagValues) {
				if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
			}
			for (const apply of pendingRuntimeChanges) apply();
			state = "active";
			clearPending();
		},
		discard: () => {
			if (state !== "loading") return;
			state = "failed";
			for (const unsubscribe of loadingUnsubscribers) unsubscribe();
			clearPending();
		},
	};
}

function isCurrentCacheToken(cacheToken: ExtensionCacheToken | undefined): cacheToken is ExtensionCacheToken {
	return (
		cacheToken !== undefined &&
		extensionCacheCwd === cacheToken.cwd &&
		extensionCacheGeneration === cacheToken.generation
	);
}

const NIX_STORE_PREFIX = "/nix/store/";

function getNixExtCacheRoot(): string {
	const xdgCache = process.env.XDG_CACHE_HOME?.trim();
	if (xdgCache) return path.join(xdgCache, "pi-nix-ext");
	return path.join(os.homedir(), ".cache", "pi-nix-ext");
}

function ensureDirsWritable(rootDir: string): void {
	const stack = [rootDir];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) continue;
		try {
			fs.chmodSync(current, 0o755);
		} catch {
			// Best-effort
		}
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isDirectory()) {
				stack.push(path.join(current, entry.name));
			}
		}
	}
}

/**
 * Mirror immutable `/nix/store/` extension targets into a local cache directory so Bun's native
 * loader avoids repeated cross-volume/store-root filesystem overhead on startup.
 * Preserves store-entry directory trees for multi-file packages and falls back to `canonical`
 * on any I/O error or when `PI_DISABLE_NIX_EXT_CACHE=1`.
 */
export function resolveBunNixExtensionImportTarget(
	canonical: string,
	options?: { cacheDir?: string; storePrefix?: string; disabled?: boolean },
): string {
	const storePrefix = options?.storePrefix ?? NIX_STORE_PREFIX;
	const disabled = options?.disabled ?? process.env.PI_DISABLE_NIX_EXT_CACHE === "1";
	if (disabled || !canonical.startsWith(storePrefix)) {
		return canonical;
	}
	const rest = canonical.slice(storePrefix.length);
	if (!rest) return canonical;

	const cacheRoot = options?.cacheDir ?? getNixExtCacheRoot();
	const slashIndex = rest.indexOf("/");
	const uniqueSuffix = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

	if (slashIndex === -1) {
		const targetPath = path.join(cacheRoot, `f-${rest}`);
		if (fs.existsSync(targetPath)) return targetPath;
		const tmpPath = path.join(cacheRoot, `.tmp-f-${rest}-${uniqueSuffix}`);
		try {
			fs.mkdirSync(cacheRoot, { recursive: true });
			fs.copyFileSync(canonical, tmpPath);
			fs.chmodSync(tmpPath, 0o644);
			fs.renameSync(tmpPath, targetPath);
			return targetPath;
		} catch {
			try {
				fs.rmSync(tmpPath, { force: true });
			} catch {
				// Best-effort cleanup
			}
			return fs.existsSync(targetPath) ? targetPath : canonical;
		}
	}

	const storeEntry = rest.slice(0, slashIndex);
	const relativeSubpath = rest.slice(slashIndex + 1);
	if (!storeEntry || !relativeSubpath) return canonical;

	const storeDir = path.join(storePrefix, storeEntry);
	const targetDir = path.join(cacheRoot, `d-${storeEntry}`);
	const targetPath = path.join(targetDir, relativeSubpath);
	if (fs.existsSync(targetPath)) return targetPath;

	const tmpDir = path.join(cacheRoot, `.tmp-d-${storeEntry}-${uniqueSuffix}`);
	try {
		fs.mkdirSync(cacheRoot, { recursive: true });
		fs.cpSync(storeDir, tmpDir, { recursive: true });
		ensureDirsWritable(tmpDir);
		try {
			fs.renameSync(tmpDir, targetDir);
		} catch {
			// Another concurrent process may have published targetDir first.
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
		return fs.existsSync(targetPath) ? targetPath : canonical;
	} catch {
		try {
			ensureDirsWritable(tmpDir);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup
		}
		return fs.existsSync(targetPath) ? targetPath : canonical;
	}
}

function isTopLevelNixStoreFile(canonical: string): boolean {
	if (!canonical.startsWith(NIX_STORE_PREFIX)) return false;
	const rest = canonical.slice(NIX_STORE_PREFIX.length);
	return rest.length > 0 && !rest.includes("/");
}

function claimBunNativeLoad(canonical: string, importTarget?: string): boolean {
	if (bunLoadedFiles.has(canonical)) return false;
	// Standalone top-level /nix/store/<entry> files have no sibling relative modules in the store root.
	const hasRelative = isTopLevelNixStoreFile(canonical) ? false : fileHasRelativeImports(importTarget ?? canonical);
	const dir = path.dirname(canonical);
	if (hasRelative && bunLoadedRelativeDirs.has(dir)) return false;
	bunLoadedFiles.add(canonical);
	if (hasRelative) bunLoadedRelativeDirs.add(dir);
	return true;
}

interface PreclaimedBunNativePlan {
	canonical: string;
	importTarget?: string;
	useBunNative: boolean;
}

async function loadExtensionModule(
	extensionPath: string,
	cacheToken?: ExtensionCacheToken,
	preclaimed?: PreclaimedBunNativePlan,
) {
	if (isCurrentCacheToken(cacheToken)) {
		const cachedFactory = extensionCache.get(extensionPath);
		if (cachedFactory) {
			return cachedFactory;
		}
	}

	const canonical = preclaimed?.canonical ?? canonicalizePath(extensionPath);

	// Under Bun, register lazy host singletons via Bun.plugin(build.module) and load
	// first-time extensions with Bun's native Zig TS/JS loader, skipping jiti + Babel and
	// avoiding eager evaluation of unused host namespaces (e.g. typebox/compile, typebox/value).
	// Reloads of an already-loaded file and sibling files sharing relative local modules fall back
	// to jiti so moduleCache: false / extension-local isolation semantics remain identical.
	let useBunNative = preclaimed?.useBunNative;
	let importTarget = preclaimed?.importTarget;
	if (useBunNative === undefined && getBunPluginApi()) {
		if (await ensureBunHostModulesPlugin()) {
			importTarget = resolveBunNixExtensionImportTarget(canonical);
			useBunNative = claimBunNativeLoad(canonical, importTarget);
		}
	}
	if (useBunNative) {
		const target = importTarget ?? resolveBunNixExtensionImportTarget(canonical);
		const mod = (await import(pathToFileURL(target).href)) as { default?: unknown };
		const factory = (mod.default ?? mod) as ExtensionFactory;
		if (typeof factory !== "function") {
			return undefined;
		}
		if (isCurrentCacheToken(cacheToken)) {
			extensionCache.set(extensionPath, factory);
		}
		return factory;
	}

	const createJitiImpl = await getCreateJiti();
	// Compiled binaries and the bundled Node distribution use embedded modules.
	// Source TypeScript reuses host modules and root tsconfig paths. Unbundled
	// Node builds use dist aliases and do not need the bundled virtual modules.
	const resolutionOptions =
		usesEmbeddedModules || isBunRuntime
			? {
					virtualModules: await getVirtualModules(),
					tryNative: false,
					...(isTypeScriptSourceRuntime ? { tsconfigPaths: true } : {}),
				}
			: isTypeScriptSourceRuntime
				? { virtualModules: await getVirtualModules(), tsconfigPaths: true }
				: { alias: getAliases() };
	const jiti = createJitiImpl(import.meta.url, {
		moduleCache: false,
		...resolutionOptions,
	});

	const module = await jiti.import(canonical, { default: true });
	const factory = module as ExtensionFactory;
	if (typeof factory !== "function") {
		return undefined;
	}
	if (isCurrentCacheToken(cacheToken)) {
		extensionCache.set(extensionPath, factory);
	}
	return factory;
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source = getSyntheticPathSource(extensionPath) ?? "local";
	const baseDir = isSyntheticPath(extensionPath) ? undefined : path.dirname(resolvedPath);

	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSyntheticSourceInfo(extensionPath, { source, baseDir }),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

async function initializeExtension(
	factory: ExtensionFactory,
	extensionPath: string,
	resolvedPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
): Promise<Extension> {
	const extension = createExtension(extensionPath, resolvedPath);
	const load = createExtensionAPI(extension, runtime, cwd, eventBus);
	try {
		await factory(load.api);
		load.commit();
	} catch (error) {
		load.discard();
		throw error;
	}
	time(`${extensionPath} factory`, "extensions");
	return extension;
}

async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	cacheToken?: ExtensionCacheToken,
): Promise<{ extension: Extension | null; error: string | null }> {
	const resolvedPath = resolvePath(extensionPath, cwd, { normalizeUnicodeSpaces: true });

	try {
		const factory = await loadExtensionModule(resolvedPath, cacheToken);
		time(`${extensionPath} module import`, "extensions");
		if (!factory) {
			return { extension: null, error: `Extension does not export a valid factory function: ${extensionPath}` };
		}

		const extension = await initializeExtension(factory, extensionPath, resolvedPath, cwd, eventBus, runtime);

		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
): Promise<Extension> {
	const resolvedCwd = resolvePath(cwd);
	return initializeExtension(factory, extensionPath, extensionPath, resolvedCwd, eventBus, runtime);
}

/**
 * Load extensions from paths.
 */
async function loadExtensionsInternal(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	useCache = false,
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const warnings: Array<{ path: string; warning: string }> = [];
	const cacheToken = useCache ? useExtensionCacheCwd(cwd) : undefined;
	const resolvedCwd = cacheToken?.cwd ?? resolvePath(cwd);
	const resolvedEventBus = eventBus ?? createEventBus();
	const resolvedRuntime = runtime ?? createExtensionRuntime();

	if (paths.length <= 1) {
		for (const extPath of paths) {
			const { extension, error } = await loadExtension(
				extPath,
				resolvedCwd,
				resolvedEventBus,
				resolvedRuntime,
				cacheToken,
			);

			if (error) {
				errors.push({ path: extPath, error });
				continue;
			}

			if (extension) {
				extensions.push(extension);
			}
		}
	} else {
		// Import independent extension modules concurrently so disk I/O and TS transpilation overlap,
		// while preserving exact sequential order for bunLoaded* claims and factory initialization.
		const bunPluginReady = getBunPluginApi() ? await ensureBunHostModulesPlugin() : false;
		const importPlans = paths.map((extPath) => {
			const resolvedPath = resolvePath(extPath, resolvedCwd, { normalizeUnicodeSpaces: true });
			let preclaimed: PreclaimedBunNativePlan | undefined;
			if (bunPluginReady && !(isCurrentCacheToken(cacheToken) && extensionCache.has(resolvedPath))) {
				try {
					const canonical = canonicalizePath(resolvedPath);
					const importTarget = resolveBunNixExtensionImportTarget(canonical);
					const useBunNative = claimBunNativeLoad(canonical, importTarget);
					preclaimed = { canonical, importTarget, useBunNative };
				} catch {
					preclaimed = undefined;
				}
			}
			return { extPath, resolvedPath, preclaimed };
		});

		const importedModules = await Promise.all(
			importPlans.map(async (plan) => {
				try {
					const factory = await loadExtensionModule(plan.resolvedPath, cacheToken, plan.preclaimed);
					time(`${plan.extPath} module import`, "extensions");
					return { factory, error: null as string | null };
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					return { factory: undefined, error: `Failed to load extension: ${message}` };
				}
			}),
		);

		for (let i = 0; i < importPlans.length; i++) {
			const plan = importPlans[i]!;
			const imported = importedModules[i]!;
			if (imported.error) {
				errors.push({ path: plan.extPath, error: imported.error });
				continue;
			}
			if (!imported.factory) {
				errors.push({
					path: plan.extPath,
					error: `Extension does not export a valid factory function: ${plan.extPath}`,
				});
				continue;
			}
			try {
				const extension = await initializeExtension(
					imported.factory,
					plan.extPath,
					plan.resolvedPath,
					resolvedCwd,
					resolvedEventBus,
					resolvedRuntime,
				);
				extensions.push(extension);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				errors.push({ path: plan.extPath, error: `Failed to load extension: ${message}` });
			}
		}
	}

	return {
		extensions,
		errors,
		warnings,
		runtime: resolvedRuntime,
	};
}

export async function loadExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime);
}

export async function loadExtensionsCached(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime, true);
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
function resolveExtensionEntries(dir: string): string[] | null {
	// Check for package.json with "pi" field first
	const packageJsonPath = path.join(dir, "package.json");
	if (fs.existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolvedExtPath = path.resolve(dir, extPath);
				if (fs.existsSync(resolvedExtPath)) {
					entries.push(resolvedExtPath);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	// Check for index.ts or index.js
	const indexTs = path.join(dir, "index.ts");
	const indexJs = path.join(dir, "index.js");
	if (fs.existsSync(indexTs)) {
		return [indexTs];
	}
	if (fs.existsSync(indexJs)) {
		return [indexJs];
	}

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): string[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	const discovered: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push(entryPath);
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: string[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: string[]) => {
		for (const p of paths) {
			const pathKey = getResourcePathKey(p);
			if (!seen.has(pathKey)) {
				seen.add(pathKey);
				allPaths.push(p);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true });
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensions(allPaths, resolvedCwd, eventBus);
}
