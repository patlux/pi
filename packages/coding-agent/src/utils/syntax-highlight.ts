import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isBunBinary, isBundledNode } from "../config.ts";
import { decodeHtmlEntityAt } from "./html.ts";
import { EAGER_LANGUAGE_LOADERS, type HLJSApi, type LanguageFn, loadHljsCore } from "./syntax-highlight-loaders.cjs";

const EAGER_LANGUAGE_ALIASES: Record<string, string> = {
	python: "python",
	py: "python",
	gyp: "python",
	ipython: "python",
	java: "java",
	jsp: "java",
	go: "go",
	golang: "go",
	javascript: "javascript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	cpp: "cpp",
	cc: "cpp",
	"c++": "cpp",
	"h++": "cpp",
	hpp: "cpp",
	hh: "cpp",
	hxx: "cpp",
	cxx: "cpp",
	typescript: "typescript",
	ts: "typescript",
	tsx: "typescript",
	php: "php",
	php3: "php",
	php4: "php",
	php5: "php",
	php6: "php",
	php7: "php",
	php8: "php",
	ruby: "ruby",
	rb: "ruby",
	gemspec: "ruby",
	podspec: "ruby",
	thor: "ruby",
	irb: "ruby",
	c: "c",
	h: "c",
	csharp: "csharp",
	cs: "csharp",
	"c#": "csharp",
	nix: "nix",
	nixos: "nix",
	bash: "bash",
	sh: "bash",
	zsh: "bash",
	rust: "rust",
	rs: "rust",
	scala: "scala",
	kotlin: "kotlin",
	kt: "kotlin",
	kts: "kotlin",
	swift: "swift",
	dart: "dart",
	groovy: "groovy",
	perl: "perl",
	pl: "perl",
	pm: "perl",
	lua: "lua",
};

const DEFERRED_LANGUAGE_NAMES = new Set<string>([
	"1c",
	"abnf",
	"accesslog",
	"actionscript",
	"ada",
	"angelscript",
	"apache",
	"applescript",
	"arcade",
	"arduino",
	"armasm",
	"xml",
	"asciidoc",
	"aspectj",
	"autohotkey",
	"autoit",
	"avrasm",
	"awk",
	"axapta",
	"basic",
	"bnf",
	"brainfuck",
	"c-like",
	"cal",
	"capnproto",
	"ceylon",
	"clean",
	"clojure",
	"clojure-repl",
	"cmake",
	"coffeescript",
	"coq",
	"cos",
	"crmsh",
	"crystal",
	"csp",
	"css",
	"d",
	"markdown",
	"delphi",
	"diff",
	"django",
	"dns",
	"dockerfile",
	"dos",
	"dsconfig",
	"dts",
	"dust",
	"ebnf",
	"elixir",
	"elm",
	"erb",
	"erlang-repl",
	"erlang",
	"excel",
	"fix",
	"flix",
	"fortran",
	"fsharp",
	"gams",
	"gauss",
	"gcode",
	"gherkin",
	"glsl",
	"gml",
	"golo",
	"gradle",
	"haml",
	"handlebars",
	"haskell",
	"haxe",
	"hsp",
	"htmlbars",
	"http",
	"hy",
	"inform7",
	"ini",
	"irpf90",
	"isbl",
	"jboss-cli",
	"julia",
	"julia-repl",
	"lasso",
	"latex",
	"ldif",
	"leaf",
	"less",
	"lisp",
	"livecodeserver",
	"livescript",
	"llvm",
	"lsl",
	"makefile",
	"mathematica",
	"matlab",
	"maxima",
	"mel",
	"mercury",
	"mipsasm",
	"mizar",
	"mojolicious",
	"monkey",
	"moonscript",
	"n1ql",
	"nginx",
	"nim",
	"node-repl",
	"nsis",
	"objectivec",
	"ocaml",
	"openscad",
	"oxygene",
	"parser3",
	"pf",
	"pgsql",
	"php-template",
	"plaintext",
	"pony",
	"powershell",
	"processing",
	"profile",
	"prolog",
	"properties",
	"protobuf",
	"puppet",
	"purebasic",
	"python-repl",
	"q",
	"qml",
	"r",
	"reasonml",
	"rib",
	"roboconf",
	"routeros",
	"rsl",
	"ruleslanguage",
	"sas",
	"scheme",
	"scilab",
	"scss",
	"shell",
	"smali",
	"smalltalk",
	"sml",
	"sqf",
	"sql_more",
	"sql",
	"stan",
	"stata",
	"step21",
	"stylus",
	"subunit",
	"taggerscript",
	"yaml",
	"tap",
	"tcl",
	"thrift",
	"tp",
	"twig",
	"vala",
	"vbnet",
	"vbscript",
	"vbscript-html",
	"verilog",
	"vhdl",
	"vim",
	"x86asm",
	"xl",
	"xquery",
	"zephir",
]);

const DEFERRED_LANGUAGE_ALIASES: Record<string, string> = {
	as: "actionscript",
	asc: "angelscript",
	apacheconf: "apache",
	osascript: "applescript",
	ino: "arduino",
	arm: "armasm",
	html: "xml",
	xhtml: "xml",
	rss: "xml",
	atom: "xml",
	xjb: "xml",
	xsd: "xml",
	xsl: "xml",
	plist: "xml",
	wsf: "xml",
	svg: "xml",
	adoc: "asciidoc",
	ahk: "autohotkey",
	"x++": "axapta",
	bf: "brainfuck",
	capnp: "capnproto",
	icl: "clean",
	dcl: "clean",
	clj: "clojure",
	"cmake.in": "cmake",
	coffee: "coffeescript",
	cson: "coffeescript",
	iced: "coffeescript",
	cls: "cos",
	crm: "crmsh",
	pcmk: "crmsh",
	cr: "crystal",
	md: "markdown",
	mkdown: "markdown",
	mkd: "markdown",
	dpr: "delphi",
	dfm: "delphi",
	pas: "delphi",
	pascal: "delphi",
	freepascal: "delphi",
	lazarus: "delphi",
	lpr: "delphi",
	lfm: "delphi",
	patch: "diff",
	jinja: "django",
	bind: "dns",
	zone: "dns",
	docker: "dockerfile",
	bat: "dos",
	cmd: "dos",
	dst: "dust",
	erl: "erlang",
	xlsx: "excel",
	xls: "excel",
	f90: "fortran",
	f95: "fortran",
	fs: "fsharp",
	gms: "gams",
	gss: "gauss",
	nc: "gcode",
	feature: "gherkin",
	hbs: "htmlbars",
	"html.hbs": "htmlbars",
	"html.handlebars": "htmlbars",
	htmlbars: "handlebars",
	hs: "haskell",
	hx: "haxe",
	https: "http",
	hylang: "hy",
	i7: "inform7",
	toml: "ini",
	"wildfly-cli": "jboss-cli",
	ls: "livescript",
	lassoscript: "lasso",
	tex: "latex",
	mk: "makefile",
	mak: "makefile",
	make: "makefile",
	mma: "mathematica",
	wl: "mathematica",
	m: "mercury",
	moo: "mercury",
	mips: "mipsasm",
	moon: "moonscript",
	nginxconf: "nginx",
	mm: "objectivec",
	objc: "objectivec",
	"obj-c": "objectivec",
	"obj-c++": "objectivec",
	"objective-c++": "objectivec",
	ml: "sml",
	scad: "openscad",
	"pf.conf": "pf",
	postgres: "pgsql",
	postgresql: "pgsql",
	text: "plaintext",
	txt: "plaintext",
	ps: "powershell",
	ps1: "powershell",
	pp: "puppet",
	pb: "purebasic",
	pbi: "purebasic",
	pycon: "python-repl",
	k: "q",
	kdb: "q",
	qt: "qml",
	re: "reasonml",
	graph: "roboconf",
	instances: "roboconf",
	mikrotik: "routeros",
	sci: "scilab",
	console: "shell",
	st: "smalltalk",
	mysql: "sql_more",
	oracle: "sql_more",
	stanfuncs: "stan",
	do: "stata",
	ado: "stata",
	p21: "step21",
	step: "step21",
	stp: "step21",
	styl: "stylus",
	yml: "yaml",
	tk: "tcl",
	craftcms: "twig",
	vb: "vbnet",
	vbs: "vbscript",
	v: "verilog",
	sv: "verilog",
	svh: "verilog",
	tao: "xl",
	xpath: "xquery",
	xq: "xquery",
	zep: "zephir",
};

// Grammars that embed sub-languages via highlight.js `subLanguage`.
const SUB_LANGUAGES: Record<string, readonly string[]> = {
	xml: ["css", "javascript", "handlebars"],
	asciidoc: ["xml"],
	"clojure-repl": ["clojure"],
	coffeescript: ["javascript"],
	cos: ["sql", "javascript", "xml"],
	markdown: ["xml"],
	dart: ["markdown"],
	django: ["xml"],
	dockerfile: ["bash"],
	dust: ["xml"],
	erb: ["xml", "ruby"],
	haml: ["ruby"],
	handlebars: ["xml"],
	htmlbars: ["xml"],
	javascript: ["xml", "css"],
	"julia-repl": ["julia"],
	livescript: ["javascript"],
	perl: ["mojolicious"],
	mojolicious: ["xml", "perl"],
	"node-repl": ["javascript"],
	parser3: ["xml"],
	pgsql: ["perl", "python", "tcl", "r", "lua", "java", "php", "ruby", "bash", "scheme", "xml", "json"],
	"php-template": ["xml", "php"],
	"python-repl": ["python"],
	qml: ["xml"],
	shell: ["bash"],
	yaml: ["ruby"],
	tap: ["yaml"],
	twig: ["xml"],
	typescript: ["xml", "css"],
	"vbscript-html": ["xml", "vbscript"],
};

const EAGER_LANGUAGE_COUNT = Object.keys(EAGER_LANGUAGE_LOADERS).length;
const TOTAL_LANGUAGE_COUNT = EAGER_LANGUAGE_COUNT + DEFERRED_LANGUAGE_NAMES.size;
const isBundledRuntime = isBundledNode || isBunBinary;

let hljsCore: HLJSApi | undefined;
let allLanguagesEnabled = false;
let allLanguagesMaterialized = false;
let deferredLanguageLoaders: Record<string, () => LanguageFn> | undefined;
const loadedLanguages = new Set<string>();
const loadedSubLanguages = new Set<string>();

function getHljs(): HLJSApi {
	if (!hljsCore) {
		hljsCore = loadHljsCore();
	}
	return hljsCore;
}

function resolveCanonicalLanguage(name: string): string | undefined {
	const key = name.toLowerCase();
	const eager = EAGER_LANGUAGE_ALIASES[key];
	if (eager) return eager;
	if (!allLanguagesEnabled) return undefined;
	if (DEFERRED_LANGUAGE_NAMES.has(key)) return key;
	return DEFERRED_LANGUAGE_ALIASES[key];
}

let dynamicLanguagesDir: string | null | undefined;

function findHighlightLanguagesDir(): string | null {
	if (dynamicLanguagesDir !== undefined) return dynamicLanguagesDir;
	if (isBunBinary) {
		dynamicLanguagesDir = null;
		return null;
	}
	// Probe ancestor node_modules and NODE_PATH directly with stat() instead of calling
	// require.resolve(), which on Bun can scan huge read-only store directories (~55 ms).
	const candidateRoots: string[] = [];
	try {
		let dir = path.dirname(fileURLToPath(import.meta.url));
		while (true) {
			candidateRoots.push(path.join(dir, "node_modules"));
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	} catch {
		// Fall through to NODE_PATH / loader.resolve fallback.
	}
	const nodePath = process.env.NODE_PATH;
	if (nodePath) {
		for (const entry of nodePath.split(path.delimiter)) {
			if (entry) candidateRoots.push(entry);
		}
	}
	for (const root of candidateRoots) {
		const languagesDir = path.join(root, "highlight.js", "lib", "languages");
		if (fs.existsSync(path.join(languagesDir, "yaml.js"))) {
			dynamicLanguagesDir = languagesDir;
			return languagesDir;
		}
	}
	if (!isBundledRuntime) {
		dynamicLanguagesDir = "";
		return "";
	}
	try {
		const loader = createRequire(import.meta.url);
		// Keep specifier dynamic so esbuild does not bundle individual grammars into dist/bundle.
		const probe = ["highlight.js", "lib", "languages", "yaml.js"].join("/");
		dynamicLanguagesDir = path.dirname(loader.resolve(probe));
		return dynamicLanguagesDir;
	} catch {
		dynamicLanguagesDir = null;
		return null;
	}
}

function canResolveIndividualLanguages(): boolean {
	return findHighlightLanguagesDir() !== null;
}

function loadDynamicLanguageFile(canonical: string): LanguageFn | undefined {
	// Keep dynamic specifier outside static esbuild analysis.
	const loader = createRequire(import.meta.url);
	try {
		const dir = findHighlightLanguagesDir();
		const target =
			dir && dir.length > 0
				? path.join(dir, `${canonical}.js`)
				: ["highlight.js", "lib", "languages", `${canonical}.js`].join("/");
		return loader(target) as LanguageFn;
	} catch {
		return undefined;
	}
}

function ensureLanguageRegistered(canonical: string, visited?: Set<string>): void {
	if (allLanguagesMaterialized) return;
	if (allLanguagesEnabled && loadedSubLanguages.has(canonical)) return;
	if (!allLanguagesEnabled && loadedLanguages.has(canonical)) return;
	const hljs = getHljs();
	if (!loadedLanguages.has(canonical)) {
		loadedLanguages.add(canonical);
		const eagerLoader = EAGER_LANGUAGE_LOADERS[canonical];
		let fn: LanguageFn | undefined;
		if (eagerLoader) {
			fn = eagerLoader();
		} else if (allLanguagesEnabled) {
			const deferredLoader = deferredLanguageLoaders?.[canonical];
			if (deferredLoader) {
				fn = deferredLoader();
			} else if (canResolveIndividualLanguages()) {
				fn = loadDynamicLanguageFile(canonical);
			}
		}
		if (fn) {
			hljs.registerLanguage(canonical, fn);
		}
	}
	// Load embedded sub-languages when deferred languages are enabled so nested blocks
	// (e.g. HTML/CSS inside JS template literals or Markdown) highlight identically.
	if (!allLanguagesEnabled) return;
	loadedSubLanguages.add(canonical);
	const subs = SUB_LANGUAGES[canonical];
	if (!subs) return;
	const seen = visited ?? new Set<string>([canonical]);
	for (const sub of subs) {
		if (seen.has(sub)) continue;
		seen.add(sub);
		ensureLanguageRegistered(sub, seen);
	}
}

function ensureAllAvailableLanguagesForAuto(subset?: string[]): void {
	if (subset && subset.length > 0) {
		for (const name of subset) {
			const canonical = resolveCanonicalLanguage(name);
			if (canonical) ensureLanguageRegistered(canonical);
		}
		return;
	}
	if (allLanguagesEnabled) {
		if (!allLanguagesMaterialized) {
			for (const canonical of Object.keys(EAGER_LANGUAGE_LOADERS)) {
				ensureLanguageRegistered(canonical);
			}
			for (const canonical of DEFERRED_LANGUAGE_NAMES) {
				ensureLanguageRegistered(canonical);
			}
			allLanguagesMaterialized = true;
		}
		return;
	}
	for (const canonical of Object.keys(EAGER_LANGUAGE_LOADERS)) {
		ensureLanguageRegistered(canonical);
	}
}

let allLanguagesPromise: Promise<void> | undefined;

/**
 * Synchronously marks all grammars available when individual language files can be resolved
 * on disk on demand. Returns false when they cannot, in which case callers load them with
 * `loadAllHighlightLanguages()`. Calling this before the first render avoids rendering code
 * blocks twice: once with the eager grammars and again after the remaining ones are enabled.
 */
export function enableLazyHighlightLanguagesIfAvailable(): boolean {
	if (allLanguagesEnabled) return true;
	if (!canResolveIndividualLanguages()) return false;
	allLanguagesEnabled = true;
	allLanguagesPromise = Promise.resolve();
	return true;
}

export function loadAllHighlightLanguages(): Promise<void> {
	if (!allLanguagesPromise) {
		allLanguagesPromise = new Promise((resolve) => {
			setImmediate(() => {
				if (canResolveIndividualLanguages()) {
					// When individual grammar files are resolvable on disk (unbundled or Node/Bun bundle
					// with node_modules), mark all 191 grammars available and load each synchronously on
					// first highlight() call instead of loading ~15 MB eagerly.
					allLanguagesEnabled = true;
					resolve();
					return;
				}
				import("./syntax-highlight-deferred.cjs").then(
					(mod) => {
						deferredLanguageLoaders = mod.DEFERRED_LANGUAGE_LOADERS;
						allLanguagesEnabled = true;
						resolve();
					},
					() => {
						// Eager languages and plaintext fallback remain available.
						resolve();
					},
				);
			});
		});
	}
	return allLanguagesPromise;
}

export type HighlightFormatter = (text: string) => string;
export type HighlightTheme = Partial<Record<string, HighlightFormatter>>;

export interface HighlightOptions {
	language?: string;
	ignoreIllegals?: boolean;
	languageSubset?: string[];
	theme?: HighlightTheme;
}

const SPAN_CLOSE = "</span>";
const SPAN_HLJS_FAST_PREFIX = '<span class="hljs-';
const HIGHLIGHT_CLASS_PREFIX = "hljs-";

const themeScopeFormatterCache = new WeakMap<HighlightTheme, Map<string, HighlightFormatter | undefined>>();

function getScopeFromSpanTag(tag: string): string | undefined {
	const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const classValue = match?.[1] ?? match?.[2];
	if (!classValue) {
		return undefined;
	}

	for (const className of classValue.split(/\s+/)) {
		if (className.startsWith(HIGHLIGHT_CLASS_PREFIX)) {
			return className.slice(HIGHLIGHT_CLASS_PREFIX.length);
		}
	}

	return undefined;
}

function getScopeFormatter(scope: string, theme: HighlightTheme): HighlightFormatter | undefined {
	let cache = themeScopeFormatterCache.get(theme);
	if (!cache) {
		cache = new Map();
		themeScopeFormatterCache.set(theme, cache);
	}
	if (cache.has(scope)) {
		return cache.get(scope);
	}
	let found = theme[scope];
	if (!found) {
		const dotIndex = scope.indexOf(".");
		if (dotIndex !== -1) {
			found = theme[scope.slice(0, dotIndex)];
		}
	}
	if (!found) {
		const dashIndex = scope.indexOf("-");
		if (dashIndex !== -1) {
			found = theme[scope.slice(0, dashIndex)];
		}
	}
	cache.set(scope, found);
	return found;
}

function getActiveFormatter(scopes: Array<string | undefined>, theme: HighlightTheme): HighlightFormatter | undefined {
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i];
		if (!scope) {
			continue;
		}
		const formatter = getScopeFormatter(scope, theme);
		if (formatter) {
			return formatter;
		}
	}
	return theme.default;
}

function isSpanOpenTagStart(html: string, index: number): boolean {
	if (!html.startsWith("<span", index)) {
		return false;
	}
	const nextChar = html.charCodeAt(index + 5);
	return nextChar === 0x3e || nextChar === 0x20 || nextChar === 0x09 || nextChar === 0x0a || nextChar === 0x0d;
}

function formatTextWithNewlines(text: string, formatter: HighlightFormatter): string {
	const nl = text.indexOf("\n");
	if (nl === -1) {
		return formatter(text);
	}
	let out = "";
	let start = 0;
	let pos = nl;
	while (true) {
		if (pos > start) {
			out += formatter(text.slice(start, pos));
		}
		out += "\n";
		start = pos + 1;
		pos = text.indexOf("\n", start);
		if (pos === -1) {
			if (start < text.length) {
				out += formatter(text.slice(start));
			}
			break;
		}
	}
	return out;
}

export function renderHighlightedHtml(html: string, theme: HighlightTheme = {}): string {
	const len = html.length;
	if (len === 0) return "";
	let output = "";
	let textBuffer = "";
	const scopes: Array<string | undefined> = [];
	const formatterStack: Array<HighlightFormatter | undefined> = [];
	let activeFormatter: HighlightFormatter | undefined = theme.default;

	const flushText = (): void => {
		if (textBuffer.length === 0) return;
		output += activeFormatter ? formatTextWithNewlines(textBuffer, activeFormatter) : textBuffer;
		textBuffer = "";
	};

	let index = 0;
	while (index < len) {
		const ch = html.charCodeAt(index);
		if (ch === 0x3c) {
			// Fast path for standard highlight.js `<span class="hljs-...">` tags (avoids regex + split).
			if (html.startsWith(SPAN_HLJS_FAST_PREFIX, index)) {
				const tagEnd = html.indexOf(">", index + 18);
				if (tagEnd !== -1) {
					flushText();
					const scopeStart = index + 18;
					let scopeEnd = scopeStart;
					while (scopeEnd < tagEnd) {
						const c = html.charCodeAt(scopeEnd);
						if (c === 0x22 || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break;
						scopeEnd++;
					}
					const scope = scopeEnd > scopeStart ? html.slice(scopeStart, scopeEnd) : undefined;
					scopes.push(scope);
					formatterStack.push(activeFormatter);
					if (scope) {
						const nextFmt = getScopeFormatter(scope, theme);
						if (nextFmt) activeFormatter = nextFmt;
					}
					index = tagEnd + 1;
					continue;
				}
			}

			if (html.startsWith(SPAN_CLOSE, index)) {
				flushText();
				if (scopes.length > 0) {
					scopes.pop();
					activeFormatter = formatterStack.pop();
				}
				index += SPAN_CLOSE.length;
				continue;
			}

			if (isSpanOpenTagStart(html, index)) {
				const tagEndIndex = html.indexOf(">", index + 5);
				if (tagEndIndex !== -1) {
					flushText();
					const tag = html.slice(index, tagEndIndex + 1);
					const scope = getScopeFromSpanTag(tag);
					scopes.push(scope);
					formatterStack.push(activeFormatter);
					if (scope) {
						const nextFmt = getScopeFormatter(scope, theme);
						if (nextFmt) activeFormatter = nextFmt;
					} else {
						activeFormatter = getActiveFormatter(scopes, theme);
					}
					index = tagEndIndex + 1;
					continue;
				}
			}
		} else if (ch === 0x26) {
			const decoded = decodeHtmlEntityAt(html, index);
			if (decoded) {
				textBuffer += decoded.text;
				index += decoded.length;
				continue;
			}
		}

		// Bulk-scan plain text until the next `<` or `&`.
		const start = index;
		index++;
		while (index < len) {
			const c = html.charCodeAt(index);
			if (c === 0x3c || c === 0x26) break;
			index++;
		}
		textBuffer += html.slice(start, index);
	}

	flushText();
	return output;
}

// ============================================================================
// Incremental root-state checkpointing for streaming code blocks
// ============================================================================

const INCREMENTAL_MIN_CODE_CHARS = 384;
const INCREMENTAL_MIN_SEAL_CHUNK = 160;
const INCREMENTAL_CACHE_MAX = 8;

const BRACE_CHECKPOINT_LANGS = new Set([
	"c",
	"cpp",
	"rust",
	"go",
	"java",
	"csharp",
	"kotlin",
	"swift",
	"scala",
	"dart",
	"groovy",
]);
const BLANK_LINE_CHECKPOINT_LANGS = new Set(["python", "bash", "nix", "ruby", "lua", "perl"]);
const JSX_TAG_START_RE = /(?:^|[^\w$])<(?:[A-Za-z][\w.-]*|>)/;
const JS_START_ANCHORED_RE = /^\s*['"]use (?:strict|asm)['"]/;
const PYTHON_TOPLEVEL_START_RE = /^(?:def |async def |class |import |from )/;

interface StreamHighlightCacheEntry {
	canonical: string;
	language: string;
	ignoreIllegals: boolean | undefined;
	theme: HighlightTheme | undefined;
	langCount: number;
	sealedPrefix: string;
	sealedAnsi: string;
}

const rootTopCache = new Map<string, unknown>();
const streamHighlightCache: StreamHighlightCacheEntry[] = [];

function getLanguageRootTop(hljs: HLJSApi, language: string): unknown {
	const key = `${language}\0${allLanguagesMaterialized ? 1 : 0}\0${loadedSubLanguages.has(language) ? 1 : 0}`;
	if (rootTopCache.has(key)) return rootTopCache.get(key);
	const top = (hljs.highlight("", { language, ignoreIllegals: true }) as { top?: unknown }).top;
	rootTopCache.set(key, top);
	return top;
}

function isSafeCheckpointBeforeNl(code: string, nlIdx: number, canonical: string): boolean {
	let j = nlIdx - 1;
	while (j >= 0 && (code.charCodeAt(j) === 0x20 || code.charCodeAt(j) === 0x09)) j--;
	if (j < 0) return false;
	const ch = code.charCodeAt(j);

	if (canonical === "typescript" || canonical === "javascript") {
		// Only `}` (never `;`, which is in highlight.js RE_STARTERS_RE and consumes following whitespace/newlines).
		if (ch !== 0x7d) return false;
		// Guard against `^\s*['"]use (strict|asm)['"]` anchored to start-of-string in the tail.
		if (JS_START_ANCHORED_RE.test(code.slice(nlIdx + 1, nlIdx + 32))) return false;
		return true;
	}
	if (canonical === "json") {
		return ch === 0x7d || ch === 0x5d;
	}
	if (BRACE_CHECKPOINT_LANGS.has(canonical)) {
		return ch === 0x7d || ch === 0x3b;
	}
	if (canonical === "python") {
		if (ch === 0x0a) return true;
		// Column-0 `def`/`class`/`import`/`from` after a non-continuation, non-decorator line.
		if (ch === 0x5c || ch === 0x2c || ch === 0x28 || ch === 0x5b || ch === 0x7b) return false;
		const lineStart = code.lastIndexOf("\n", j) + 1;
		if (code.charCodeAt(lineStart) === 0x40) return false; // `@decorator`
		return PYTHON_TOPLEVEL_START_RE.test(code.slice(nlIdx + 1, nlIdx + 24));
	}
	if (BLANK_LINE_CHECKPOINT_LANGS.has(canonical)) {
		if (ch !== 0x0a) return false;
		if (canonical === "bash" && code.startsWith("#!", nlIdx + 1)) return false;
		return true;
	}
	return false;
}

function canUseIncrementalForLang(canonical: string): boolean {
	return (
		canonical === "typescript" ||
		canonical === "javascript" ||
		canonical === "json" ||
		BRACE_CHECKPOINT_LANGS.has(canonical) ||
		BLANK_LINE_CHECKPOINT_LANGS.has(canonical)
	);
}

function findMatchingStreamCache(
	code: string,
	canonical: string,
	language: string,
	ignoreIllegals: boolean | undefined,
	theme: HighlightTheme | undefined,
	langCount: number,
): StreamHighlightCacheEntry | undefined {
	let best: StreamHighlightCacheEntry | undefined;
	for (let i = streamHighlightCache.length - 1; i >= 0; i--) {
		const entry = streamHighlightCache[i]!;
		if (
			entry.canonical === canonical &&
			entry.language === language &&
			entry.ignoreIllegals === ignoreIllegals &&
			entry.theme === theme &&
			entry.langCount === langCount &&
			code.length > entry.sealedPrefix.length &&
			code.startsWith(entry.sealedPrefix)
		) {
			if (!best || entry.sealedPrefix.length > best.sealedPrefix.length) {
				best = entry;
			}
		}
	}
	return best;
}

function putStreamCache(entry: StreamHighlightCacheEntry): void {
	const existingIdx = streamHighlightCache.indexOf(entry);
	if (existingIdx !== -1) {
		if (existingIdx !== streamHighlightCache.length - 1) {
			streamHighlightCache.splice(existingIdx, 1);
			streamHighlightCache.push(entry);
		}
		return;
	}
	if (streamHighlightCache.length >= INCREMENTAL_CACHE_MAX) {
		streamHighlightCache.shift();
	}
	streamHighlightCache.push(entry);
}

function highlightWithIncrementalCheckpoint(
	hljs: HLJSApi,
	code: string,
	language: string,
	canonical: string,
	ignoreIllegals: boolean | undefined,
	theme: HighlightTheme | undefined,
): string | undefined {
	if (code.length < INCREMENTAL_MIN_CODE_CHARS || !canUseIncrementalForLang(canonical)) {
		return undefined;
	}
	const rootTop = getLanguageRootTop(hljs, language);
	if (!rootTop) return undefined;

	const langCount = getHighlightLanguageCount();
	let cached = findMatchingStreamCache(code, canonical, language, ignoreIllegals, theme, langCount);
	const sealedStart = cached ? cached.sealedPrefix.length : 0;

	// Locate the latest safe pre-newline checkpoint inside the unsealed suffix.
	let cut = -1;
	const minCut = sealedStart + INCREMENTAL_MIN_SEAL_CHUNK;
	for (let p = code.length - 1; p >= minCut; p--) {
		if (code.charCodeAt(p) === 0x0a && isSafeCheckpointBeforeNl(code, p, canonical)) {
			cut = p;
			break;
		}
	}

	if (cut >= minCut) {
		const candidate = code.slice(sealedStart, cut);
		// Skip checkpointing JS/TS chunks that may open a JSX tag whose closing tag arrives later.
		const mayHaveJsx =
			(canonical === "typescript" || canonical === "javascript") &&
			candidate.includes("<") &&
			JSX_TAG_START_RE.test(candidate);
		if (!mayHaveJsx) {
			const candRes = hljs.highlight(candidate, { language, ignoreIllegals }) as {
				value: string;
				top?: unknown;
				illegal?: boolean;
			};
			if (candRes.top === rootTop && !candRes.illegal) {
				const candAnsi = renderHighlightedHtml(candRes.value, theme);
				const nextSealedPrefix = code.slice(0, cut);
				const nextSealedAnsi = (cached ? cached.sealedAnsi : "") + candAnsi;
				if (cached) {
					cached.sealedPrefix = nextSealedPrefix;
					cached.sealedAnsi = nextSealedAnsi;
					putStreamCache(cached);
				} else {
					cached = {
						canonical,
						language,
						ignoreIllegals,
						theme,
						langCount,
						sealedPrefix: nextSealedPrefix,
						sealedAnsi: nextSealedAnsi,
					};
					putStreamCache(cached);
				}
			}
		}
	}

	if (!cached) return undefined;
	const tail = code.slice(cached.sealedPrefix.length);
	const tailHtml = hljs.highlight(tail, { language, ignoreIllegals }).value;
	return cached.sealedAnsi + renderHighlightedHtml(tailHtml, theme);
}

export function highlight(code: string, options: HighlightOptions = {}): string {
	const hljs = getHljs();
	if (options.language) {
		const canonical = resolveCanonicalLanguage(options.language);
		if (canonical) {
			ensureLanguageRegistered(canonical);
			const incremental = highlightWithIncrementalCheckpoint(
				hljs,
				code,
				options.language,
				canonical,
				options.ignoreIllegals,
				options.theme,
			);
			if (incremental !== undefined) {
				return incremental;
			}
		}
		const html = hljs.highlight(code, {
			language: options.language,
			ignoreIllegals: options.ignoreIllegals,
		}).value;
		return renderHighlightedHtml(html, options.theme);
	}
	ensureAllAvailableLanguagesForAuto(options.languageSubset);
	const html = hljs.highlightAuto(code, options.languageSubset).value;
	return renderHighlightedHtml(html, options.theme);
}

export function supportsLanguage(name: string): boolean {
	if (resolveCanonicalLanguage(name) !== undefined) {
		return true;
	}
	return hljsCore !== undefined && hljsCore.getLanguage(name) !== undefined;
}

/**
 * Number of registered grammars. It grows when the deferred grammars load, which can change the highlighting of
 * code that embeds another language, such as HTML in a JavaScript template literal.
 */
export function getHighlightLanguageCount(): number {
	return allLanguagesEnabled ? TOTAL_LANGUAGE_COUNT : EAGER_LANGUAGE_COUNT;
}
