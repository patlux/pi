import { APP_NAME } from "../config.ts";
import { configureHttpDispatcherLazy } from "../core/http-dispatcher-lazy.ts";

export function setupCli(): void {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	process.emitWarning = (() => {}) as typeof process.emitWarning;

	// Defer undici (~1 MB / 109 files) until the first fetch() request; settings
	// update the pending timeout once SettingsManager loads configuration.
	configureHttpDispatcherLazy();
}
