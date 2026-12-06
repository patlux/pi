import { createRequire } from "node:module";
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

function loadDynamicLanguageFile(canonical: string): LanguageFn | undefined {
	// Keep dynamic specifier outside static esbuild analysis; only runs in unbundled ESM.
	const loader = createRequire(import.meta.url);
	try {
		return loader(`highlight.js/lib/languages/${canonical}.js`) as LanguageFn;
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
			} else if (!isBundledRuntime) {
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

export function loadAllHighlightLanguages(): Promise<void> {
	if (!allLanguagesPromise) {
		allLanguagesPromise = new Promise((resolve) => {
			setImmediate(() => {
				if (!isBundledRuntime) {
					// In unbundled installs, mark all 191 grammars available and load each file
					// synchronously on first highlight() call instead of loading ~15 MB eagerly.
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
const HIGHLIGHT_CLASS_PREFIX = "hljs-";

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
	const exact = theme[scope];
	if (exact) {
		return exact;
	}

	const dotIndex = scope.indexOf(".");
	if (dotIndex !== -1) {
		const prefixFormatter = theme[scope.slice(0, dotIndex)];
		if (prefixFormatter) {
			return prefixFormatter;
		}
	}

	const dashIndex = scope.indexOf("-");
	if (dashIndex !== -1) {
		const prefixFormatter = theme[scope.slice(0, dashIndex)];
		if (prefixFormatter) {
			return prefixFormatter;
		}
	}

	return undefined;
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
	const nextChar = html[index + "<span".length];
	return nextChar === ">" || nextChar === " " || nextChar === "\t" || nextChar === "\n" || nextChar === "\r";
}

export function renderHighlightedHtml(html: string, theme: HighlightTheme = {}): string {
	let output = "";
	let textBuffer = "";
	const scopes: Array<string | undefined> = [];

	const flushText = () => {
		if (!textBuffer) {
			return;
		}
		const formatter = getActiveFormatter(scopes, theme);
		output += formatter
			? textBuffer
					.split("\n")
					.map((line) => (line ? formatter(line) : line))
					.join("\n")
			: textBuffer;
		textBuffer = "";
	};

	let index = 0;
	while (index < html.length) {
		if (isSpanOpenTagStart(html, index)) {
			const tagEndIndex = html.indexOf(">", index + 5);
			if (tagEndIndex !== -1) {
				flushText();
				const tag = html.slice(index, tagEndIndex + 1);
				const scope = getScopeFromSpanTag(tag);
				scopes.push(scope);
				index = tagEndIndex + 1;
				continue;
			}
		}

		if (html.startsWith(SPAN_CLOSE, index)) {
			flushText();
			if (scopes.length > 0) {
				scopes.pop();
			}
			index += SPAN_CLOSE.length;
			continue;
		}

		if (html[index] === "&") {
			const decoded = decodeHtmlEntityAt(html, index);
			if (decoded) {
				textBuffer += decoded.text;
				index += decoded.length;
				continue;
			}
		}

		textBuffer += html[index];
		index++;
	}

	flushText();
	return output;
}

export function highlight(code: string, options: HighlightOptions = {}): string {
	const hljs = getHljs();
	let html: string;
	if (options.language) {
		const canonical = resolveCanonicalLanguage(options.language);
		if (canonical) {
			ensureLanguageRegistered(canonical);
		}
		html = hljs.highlight(code, {
			language: options.language,
			ignoreIllegals: options.ignoreIllegals,
		}).value;
	} else {
		ensureAllAvailableLanguagesForAuto(options.languageSubset);
		html = hljs.highlightAuto(code, options.languageSubset).value;
	}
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
