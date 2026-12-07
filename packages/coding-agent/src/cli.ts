#!/usr/bin/env node
import { readFileSync } from "node:fs";

const cliArgs = process.argv.slice(2);

function tryPrintVersionFast(args: readonly string[]): boolean {
	if (args.length !== 1 || (args[0] !== "--version" && args[0] !== "-v")) {
		return false;
	}
	try {
		process.cwd();
		let raw: string | undefined;
		try {
			raw = readFileSync(new URL("../package.json", import.meta.url), "utf-8");
		} catch {
			try {
				raw = readFileSync(new URL("../../package.json", import.meta.url), "utf-8");
			} catch {
				raw = undefined;
			}
		}
		if (raw === undefined) return false;
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string") {
			console.log(parsed.version);
			return true;
		}
	} catch {
		return false;
	}
	return false;
}

if (tryPrintVersionFast(cliArgs)) {
	process.exit(0);
}

async function runCli(): Promise<void> {
	const [{ setupCli }, { main }] = await Promise.all([import("./cli/setup.ts"), import("./main.ts")]);
	setupCli();
	await main(cliArgs);
}

runCli();
