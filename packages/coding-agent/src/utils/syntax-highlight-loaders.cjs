// Lazy CommonJS thunks so unbundled Node/Bun, esbuild, and compiled Bun binaries
// all statically bundle highlight.js without executing any grammar at startup.
const loadHljsCore = () => require("highlight.js/lib/core.js");

const EAGER_LANGUAGE_LOADERS = {
	python: () => require("highlight.js/lib/languages/python.js"),
	java: () => require("highlight.js/lib/languages/java.js"),
	go: () => require("highlight.js/lib/languages/go.js"),
	javascript: () => require("highlight.js/lib/languages/javascript.js"),
	json: () => require("highlight.js/lib/languages/json.js"),
	cpp: () => require("highlight.js/lib/languages/cpp.js"),
	typescript: () => require("highlight.js/lib/languages/typescript.js"),
	php: () => require("highlight.js/lib/languages/php.js"),
	ruby: () => require("highlight.js/lib/languages/ruby.js"),
	c: () => require("highlight.js/lib/languages/c.js"),
	csharp: () => require("highlight.js/lib/languages/csharp.js"),
	nix: () => require("highlight.js/lib/languages/nix.js"),
	bash: () => require("highlight.js/lib/languages/bash.js"),
	rust: () => require("highlight.js/lib/languages/rust.js"),
	scala: () => require("highlight.js/lib/languages/scala.js"),
	kotlin: () => require("highlight.js/lib/languages/kotlin.js"),
	swift: () => require("highlight.js/lib/languages/swift.js"),
	dart: () => require("highlight.js/lib/languages/dart.js"),
	groovy: () => require("highlight.js/lib/languages/groovy.js"),
	perl: () => require("highlight.js/lib/languages/perl.js"),
	lua: () => require("highlight.js/lib/languages/lua.js"),
};

module.exports = { loadHljsCore, EAGER_LANGUAGE_LOADERS };
