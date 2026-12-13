#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentDir = join(repoRoot, "packages", "coding-agent");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const codingAgentDistDir = join(codingAgentDir, "dist");
const bundleDir = join(codingAgentDistDir, "bundle");
const banner = {
	js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
};
const allowedExternalPackages = new Set([
	"@silvia-odwyer/photon-node",
	"jiti",
	// Optional native accelerators. Their callers fall back to JavaScript when absent.
	"bufferutil",
	"utf-8-validate",
	// Optional native proxy authentication. Its caller reports an install hint when absent.
	"kerberos",
	// Optional debug output coloring.
	"supports-color",
]);

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(build) {
		build.onResolve({ filter: /^jiti\/static$/ }, () => ({
			namespace: "lazy-jiti",
			path: "jiti/static",
		}));
		build.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

const httpsProxyAgentNamedExportPlugin = {
	name: "https-proxy-agent-named-export",
	setup(build) {
		build.onResolve({ filter: /^https-proxy-agent$/ }, (args) => {
			if (args.kind !== "dynamic-import") return undefined;
			return {
				namespace: "https-proxy-agent-named-export",
				path: args.path,
			};
		});
		build.onLoad(
			{
				filter: /^https-proxy-agent$/,
				namespace: "https-proxy-agent-named-export",
			},
			() => ({
				contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
				loader: "js",
				resolveDir: repoRoot,
			}),
		);
	},
};

const bundleHostModulesPlugin = {
	name: "bundle-host-modules",
	setup(build) {
		const targets = {
			"vm-typebox": 'export * from "typebox";',
			"vm-typebox-compile": 'export * from "typebox/compile";',
			"vm-typebox-value": 'export * from "typebox/value";',
			"vm-pi-agent-core": 'export * from "@earendil-works/pi-agent-core";',
			"vm-pi-tui": 'export * from "@earendil-works/pi-tui";',
			"vm-pi-ai": 'export * from "./packages/coding-agent/dist/core/extensions/pi-ai-extension-view.js";',
			"vm-pi-ai-models": 'export * from "@earendil-works/pi-ai/models";',
			"vm-pi-ai-oauth": 'export * from "@earendil-works/pi-ai/oauth";',
			"vm-pi-ai-providers": 'export * from "@earendil-works/pi-ai/providers/all";',
		};
		build.onResolve({ filter: /^pi-vm:/ }, (args) => ({
			namespace: "pi-vm",
			path: args.path.slice("pi-vm:".length),
		}));
		build.onLoad({ filter: /.*/, namespace: "pi-vm" }, (args) => ({
			contents: targets[args.path],
			loader: "js",
			resolveDir: repoRoot,
		}));
	},
};

function toSingleQuotedJsString(text) {
	// JSON strings are full of double quotes (`"`). Using a single-quoted JS string literal avoids
	// backslash-escaping every JSON key/value quote (~200 KB smaller across provider catalogs).
	return `'${text
		.replaceAll("\\", "\\\\")
		.replaceAll("'", "\\'")
		.replaceAll("\n", "\\n")
		.replaceAll("\r", "\\r")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029")}'`;
}

const PROVIDER_DATA_FILTER = /[\\/]packages[\\/]ai[\\/]dist[\\/]providers[\\/]data[\\/][^/\\]+\.json$/;

const jsonParseProviderDataPlugin = {
	name: "json-parse-provider-data",
	setup(build) {
		// Fallback for single-file builds (lazy entries): V8 and JSC parse JSON.parse('...')
		// ~2x faster than equivalent JS object literals.
		build.onLoad({ filter: PROVIDER_DATA_FILTER }, (args) => {
			const raw = readFileSync(args.path, "utf8");
			const compact = JSON.stringify(JSON.parse(raw));
			return {
				contents: `export default JSON.parse(${toSingleQuotedJsString(compact)});`,
				loader: "js",
			};
		});
	},
};

function createExternalProviderCatalogsPlugin() {
	const catalogs = new Map();
	return {
		catalogs,
		plugin: {
			name: "external-provider-catalogs",
			setup(build) {
				build.onResolve({ filter: /^pi-provider-catalogs:loader$/ }, () => ({
					namespace: "pi-provider-catalogs",
					path: "loader",
				}));
				build.onLoad({ filter: /^loader$/, namespace: "pi-provider-catalogs" }, () => ({
					contents: `
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

let loadedCatalogs;

export function getProviderCatalog(name) {
	if (!loadedCatalogs) {
		const catalogPath = fileURLToPath(new URL("./provider-catalogs.json", import.meta.url));
		loadedCatalogs = JSON.parse(readFileSync(catalogPath, "utf8"));
	}
	return loadedCatalogs[name];
}
`,
					loader: "js",
				}));
				build.onLoad({ filter: PROVIDER_DATA_FILTER }, (args) => {
					const name = basename(args.path, ".json");
					const parsed = JSON.parse(readFileSync(args.path, "utf8"));
					catalogs.set(name, parsed);
					return {
						contents: `import { getProviderCatalog } from "pi-provider-catalogs:loader";\nexport default getProviderCatalog(${JSON.stringify(name)});\n`,
						loader: "js",
					};
				});
			},
		},
	};
}

const EAGER_HIGHLIGHT_LANGUAGES = [
	"python",
	"java",
	"go",
	"javascript",
	"json",
	"cpp",
	"typescript",
	"php",
	"ruby",
	"c",
	"csharp",
	"nix",
	"bash",
	"rust",
	"scala",
	"kotlin",
	"swift",
	"dart",
	"groovy",
	"perl",
	"lua",
];

// Keep heavy synchronous lazy-loaded libraries (lovely-mermaid ~113 KB, highlight.js core + 22
// languages ~109 KB) out of the eager startup chunks in the code-split bundle by redirecting their
// CJS loader thunks to sibling lazy CJS bundles emitted beside the chunks.
const lazySyncLoadersPlugin = {
	name: "lazy-sync-bundle-loaders",
	setup(build) {
		build.onLoad({ filter: /[\\/]mermaid-loader\.cjs$/ }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let mermaidMod;

export function loadLovelyMermaid() {
	mermaidMod ??= require("./lovely-mermaid-bundle.cjs").loadLovelyMermaid();
	return mermaidMod;
}
`,
			loader: "js",
		}));
		build.onLoad({ filter: /[\\/]syntax-highlight-loaders\.cjs$/ }, () => {
			const loaderEntries = EAGER_HIGHLIGHT_LANGUAGES.map(
				(lang) => `\t${JSON.stringify(lang)}: () => loadHljsBundle().EAGER_LANGUAGE_LOADERS[${JSON.stringify(lang)}](),`,
			).join("\n");
			return {
				contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let hljsBundle;

function loadHljsBundle() {
	hljsBundle ??= require("./syntax-highlight-eager.cjs");
	return hljsBundle;
}

export function loadHljsCore() {
	return loadHljsBundle().loadHljsCore();
}

export const EAGER_LANGUAGE_LOADERS = {
${loaderEntries}
};
`,
				loader: "js",
			};
		});
	},
};

function commonBuildOptions(extraPlugins = [], { externalProviderCatalogs = false } = {}) {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		define: { PI_BUNDLED_NODE: "true" },
		external: ["@silvia-odwyer/photon-node"],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		// The source uses jiti/static so Bun embeds its Babel transform. The Node
		// package replaces it with a synchronous lazy require so jiti loads only
		// when importing an extension; Babel remains deferred until a cache miss
		// needs transformation.
		plugins: [
			lazyJitiPlugin,
			httpsProxyAgentNamedExportPlugin,
			bundleHostModulesPlugin,
			...(externalProviderCatalogs ? [] : [jsonParseProviderDataPlugin]),
			...extraPlugins,
		],
		sourcemap: false,
		target: "node22.19",
		// Do not apply the monorepo's source-oriented path aliases while bundling
		// compiled output. Release builds must resolve the same package entries as
		// an installed npm package.
		tsconfigRaw: { compilerOptions: {} },
	};
}

function validateExternalImports(metafiles) {
	const unexpected = new Set();
	for (const metafile of metafiles) {
		for (const input of Object.values(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path) || allowedExternalPackages.has(imported.path)) {
					continue;
				}
				unexpected.add(imported.path);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Bundle left unexpected external imports: ${Array.from(unexpected).sort().join(", ")}`);
	}
}

function findContainingOutput(metafile, inputSuffix) {
	const normalizedSuffix = inputSuffix.replaceAll("\\", "/");
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (Object.keys(output.inputs).some((inputPath) => inputPath.replaceAll("\\", "/").endsWith(normalizedSuffix))) {
			return resolve(repoRoot, outputPath);
		}
	}
	throw new Error(`Could not locate bundled output containing ${inputSuffix}`);
}

function outputBytes(metafiles) {
	return metafiles.reduce(
		(total, metafile) => total + Object.values(metafile.outputs).reduce((subtotal, output) => subtotal + output.bytes, 0),
		0,
	);
}

for (const entry of [
	join(codingAgentDistDir, "cli.js"),
	join(codingAgentDistDir, "index.js"),
	join(codingAgentDistDir, "rpc-entry.js"),
	join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	join(codingAgentDistDir, "extensions", "codemode", "worker.js"),
	join(aiDistDir, "api", "bedrock-converse-stream.js"),
	join(aiDistDir, "auth", "oauth", "anthropic.js"),
]) {
	if (!existsSync(entry)) {
		throw new Error(`Bundle input is missing: ${relative(repoRoot, entry)}. Build the workspace packages first.`);
	}
}

rmSync(bundleDir, { force: true, recursive: true });
mkdirSync(bundleDir, { recursive: true });

const externalProviderCatalogs = createExternalProviderCatalogsPlugin();

const mainResult = await build({
	...commonBuildOptions([externalProviderCatalogs.plugin, lazySyncLoadersPlugin], { externalProviderCatalogs: true }),
	entryNames: "[name]",
	entryPoints: {
		"cli-runtime": join(codingAgentDistDir, "cli.js"),
		index: join(codingAgentDistDir, "index.js"),
		"rpc-entry": join(codingAgentDistDir, "rpc-entry.js"),
		"vm-typebox": "pi-vm:vm-typebox",
		"vm-typebox-compile": "pi-vm:vm-typebox-compile",
		"vm-typebox-value": "pi-vm:vm-typebox-value",
		"vm-pi-agent-core": "pi-vm:vm-pi-agent-core",
		"vm-pi-tui": "pi-vm:vm-pi-tui",
		"vm-pi-ai": "pi-vm:vm-pi-ai",
		"vm-pi-ai-models": "pi-vm:vm-pi-ai-models",
		"vm-pi-ai-oauth": "pi-vm:vm-pi-ai-oauth",
		"vm-pi-ai-providers": "pi-vm:vm-pi-ai-providers",
	},
	outdir: bundleDir,
	chunkNames: "chunks/[name]-[hash]",
	splitting: true,
});

const bedrockLoaderOutput = findContainingOutput(mainResult.metafile, "packages/ai/dist/api/bedrock-converse-stream.lazy.js");
const oauthLoaderOutput = findContainingOutput(mainResult.metafile, "packages/ai/dist/auth/oauth/load.js");
const imageResizeOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/utils/image-resize.js");
const configOutput = findContainingOutput(mainResult.metafile, "packages/coding-agent/dist/config.js");
const providerCatalogLoaderOutput = findContainingOutput(mainResult.metafile, "pi-provider-catalogs:loader");
if (dirname(bedrockLoaderOutput) !== dirname(oauthLoaderOutput)) {
	throw new Error("Bedrock and OAuth lazy loaders were emitted into different directories");
}
if (dirname(providerCatalogLoaderOutput) !== dirname(bedrockLoaderOutput)) {
	throw new Error("Provider catalog loader was emitted into an unexpected directory");
}
if (externalProviderCatalogs.catalogs.size === 0) {
	throw new Error("Expected built-in provider catalogs to be collected during bundle build");
}
const sortedCatalogs = Object.fromEntries(
	Array.from(externalProviderCatalogs.catalogs.entries()).sort(([a], [b]) => a.localeCompare(b)),
);
const providerCatalogsJson = JSON.stringify(sortedCatalogs);
writeFileSync(join(dirname(providerCatalogLoaderOutput), "provider-catalogs.json"), providerCatalogsJson);

// These implementations are reached through variable-specifier imports or a
// worker URL, so the main bundle cannot follow them. Emit one self-contained
// file per implementation beside the code that resolves it.
const lazyEntryPoints = {
	anthropic: join(aiDistDir, "auth", "oauth", "anthropic.js"),
	"bedrock-converse-stream": join(aiDistDir, "api", "bedrock-converse-stream.js"),
	"github-copilot": join(aiDistDir, "auth", "oauth", "github-copilot.js"),
	"google-ai-ultra": join(aiDistDir, "auth", "oauth", "google-ai-ultra.js"),
	"image-resize-worker": join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	"kimi-coding": join(aiDistDir, "auth", "oauth", "kimi-coding.js"),
	meta: join(aiDistDir, "auth", "oauth", "meta.js"),
	"openai-chatgpt": join(aiDistDir, "auth", "oauth", "openai-chatgpt.js"),
	"openai-codex": join(aiDistDir, "auth", "oauth", "openai-codex.js"),
	openrouter: join(aiDistDir, "auth", "oauth", "openrouter.js"),
	radius: join(aiDistDir, "auth", "oauth", "radius.js"),
	xai: join(aiDistDir, "auth", "oauth", "xai.js"),
};

// Every OAuth flow loaded through importOAuthModule() must have a lazy entry,
// otherwise the flow fails at runtime with a missing module error.
const oauthLoadSource = readFileSync(join(repoRoot, "packages", "ai", "src", "auth", "oauth", "load.ts"), "utf8");
for (const match of oauthLoadSource.matchAll(/importOAuthModule\("\.\/([^"]+)\.ts"\)/g)) {
	if (!(match[1] in lazyEntryPoints)) {
		throw new Error(`OAuth flow "${match[1]}" is lazily imported but has no lazy bundle entry`);
	}
}

const lazyResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: lazyEntryPoints,
	outdir: dirname(bedrockLoaderOutput),
	splitting: false,
});

// Verify that mermaid-loader and syntax-highlight-loaders live in the same chunk directory
// where we emit their sibling lazy CJS bundles.
const mermaidOutput = findContainingOutput(
	mainResult.metafile,
	"packages/coding-agent/dist/modes/interactive/components/mermaid.js",
);
const syntaxHighlightOutput = findContainingOutput(
	mainResult.metafile,
	"packages/coding-agent/dist/utils/syntax-highlight.js",
);
if (dirname(mermaidOutput) !== dirname(bedrockLoaderOutput)) {
	throw new Error("Mermaid loader and lazy bundle directory mismatch");
}
if (dirname(syntaxHighlightOutput) !== dirname(bedrockLoaderOutput)) {
	throw new Error("Syntax highlight loader and lazy bundle directory mismatch");
}

const lazySyncCjsResult = await build({
	absWorkingDir: repoRoot,
	bundle: true,
	entryNames: "[name]",
	entryPoints: {
		"lovely-mermaid-bundle": join(codingAgentDistDir, "modes", "interactive", "components", "mermaid-loader.cjs"),
		"syntax-highlight-eager": join(codingAgentDistDir, "utils", "syntax-highlight-loaders.cjs"),
	},
	format: "cjs",
	legalComments: "none",
	logLevel: "warning",
	metafile: true,
	minifySyntax: true,
	minifyWhitespace: true,
	outExtension: { ".js": ".cjs" },
	outdir: dirname(bedrockLoaderOutput),
	platform: "node",
	sourcemap: false,
	splitting: false,
	target: "node22.19",
	tsconfigRaw: { compilerOptions: {} },
});

// getCodemodeWorkerSpecifier() in config.ts spawns the codemode worker from an in-memory data: URL
// so codemode survives an update that replaces or deletes the install (#10439). A data: URL module
// has no file location, so the worker must not use the createRequire(import.meta.url) banner,
// require(), or imports other than Node builtins.
const codemodeWorkerResult = await build({
	...commonBuildOptions(),
	banner: undefined,
	entryNames: "[name]",
	entryPoints: { "codemode-worker": join(codingAgentDistDir, "extensions", "codemode", "worker.js") },
	outdir: dirname(bedrockLoaderOutput),
	splitting: false,
});
for (const [outputPath, output] of Object.entries(codemodeWorkerResult.metafile.outputs)) {
	const invalid = output.imports.filter((imported) => imported.kind !== "import-statement" || !isBuiltin(imported.path));
	if (invalid.length > 0) {
		throw new Error(
			`Codemode worker must only import Node builtins: ${invalid.map((imported) => imported.path).join(", ")}`,
		);
	}
	if (readFileSync(resolve(repoRoot, outputPath), "utf8").includes("import.meta")) {
		throw new Error("Codemode worker must not use import.meta");
	}
}

const imageResizeWorkerOutput = resolve(dirname(bedrockLoaderOutput), "image-resize-worker.js");
if (dirname(imageResizeOutput) !== dirname(imageResizeWorkerOutput)) {
	throw new Error("Image resize implementation and worker were emitted into different directories");
}
// getCodemodeWorkerUrl() in config.ts resolves the worker next to its own chunk.
if (dirname(configOutput) !== dirname(bedrockLoaderOutput)) {
	throw new Error("config.ts and the codemode worker were emitted into different directories");
}

const metafiles = [mainResult.metafile, lazyResult.metafile, lazySyncCjsResult.metafile, codemodeWorkerResult.metafile];
validateExternalImports(metafiles);
const cliLauncher = `#!/usr/bin/env node
import { createRequire, enableCompileCache } from "node:module";

enableCompileCache();
createRequire(import.meta.url)("./cli-runtime.js");
`;
writeFileSync(join(bundleDir, "cli.js"), cliLauncher);
chmodSync(join(bundleDir, "cli.js"), 0o755);
chmodSync(join(bundleDir, "rpc-entry.js"), 0o755);

const files = new Set(metafiles.flatMap((metafile) => Object.keys(metafile.outputs))).size + 2;
const mib = (outputBytes(metafiles) + cliLauncher.length + Buffer.byteLength(providerCatalogsJson)) / (1024 * 1024);
console.log(`Built ${relative(repoRoot, bundleDir)} (${files} files, ${mib.toFixed(1)} MiB)`);
