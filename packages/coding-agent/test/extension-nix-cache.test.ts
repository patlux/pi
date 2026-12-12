import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBunNixExtensionImportTarget } from "../src/core/extensions/loader.ts";

describe("resolveBunNixExtensionImportTarget", () => {
	const tempDirs: string[] = [];

	function makeTempDir(prefix: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns paths outside the store prefix unchanged", () => {
		const cacheDir = makeTempDir("pi-nix-ext-cache-");
		const normalPath = "/tmp/extensions/sample.ts";
		expect(resolveBunNixExtensionImportTarget(normalPath, { cacheDir })).toBe(normalPath);
	});

	it("respects disabled opt-out", () => {
		const storeRoot = makeTempDir("pi-nix-store-");
		const cacheDir = makeTempDir("pi-nix-ext-cache-");
		const storePrefix = `${storeRoot}/`;
		const file = path.join(storeRoot, "abc123-ext.ts");
		fs.writeFileSync(file, "export default function() {}\n");

		expect(resolveBunNixExtensionImportTarget(file, { cacheDir, storePrefix, disabled: true })).toBe(file);
		expect(fs.readdirSync(cacheDir)).toEqual([]);
	});

	it("mirrors a single top-level store file and reuses the cached copy", () => {
		const storeRoot = makeTempDir("pi-nix-store-");
		const cacheDir = makeTempDir("pi-nix-ext-cache-");
		const storePrefix = `${storeRoot}/`;
		const file = path.join(storeRoot, "abc123-single-ext.ts");
		const source = "export default function() { return 42; }\n";
		fs.writeFileSync(file, source, { mode: 0o444 });

		const first = resolveBunNixExtensionImportTarget(file, { cacheDir, storePrefix });
		expect(first).toBe(path.join(cacheDir, "f-abc123-single-ext.ts"));
		expect(fs.readFileSync(first, "utf8")).toBe(source);

		const second = resolveBunNixExtensionImportTarget(file, { cacheDir, storePrefix });
		expect(second).toBe(first);
	});

	it("mirrors an enclosing store package directory with sibling modules preserved", () => {
		const storeRoot = makeTempDir("pi-nix-store-");
		const cacheDir = makeTempDir("pi-nix-ext-cache-");
		const storePrefix = `${storeRoot}/`;
		const pkgDir = path.join(storeRoot, "def456-my-plugin-1.0.0", "dist");
		fs.mkdirSync(pkgDir, { recursive: true });
		const entry = path.join(pkgDir, "index.mjs");
		const helper = path.join(pkgDir, "helper.mjs");
		fs.writeFileSync(entry, 'import { value } from "./helper.mjs"; export default () => value;\n');
		fs.writeFileSync(helper, "export const value = 'ok';\n");

		const mirroredEntry = resolveBunNixExtensionImportTarget(entry, { cacheDir, storePrefix });
		expect(mirroredEntry).toBe(path.join(cacheDir, "d-def456-my-plugin-1.0.0", "dist", "index.mjs"));
		expect(fs.existsSync(mirroredEntry)).toBe(true);
		expect(fs.readFileSync(path.join(path.dirname(mirroredEntry), "helper.mjs"), "utf8")).toContain("'ok'");

		// Second call hits the warm cache without re-copying.
		expect(resolveBunNixExtensionImportTarget(entry, { cacheDir, storePrefix })).toBe(mirroredEntry);
	});

	it("falls back to canonical path when source file does not exist", () => {
		const storeRoot = makeTempDir("pi-nix-store-");
		const cacheDir = makeTempDir("pi-nix-ext-cache-");
		const storePrefix = `${storeRoot}/`;
		const missing = path.join(storeRoot, "zzz999-missing.ts");

		expect(resolveBunNixExtensionImportTarget(missing, { cacheDir, storePrefix })).toBe(missing);
	});
});
