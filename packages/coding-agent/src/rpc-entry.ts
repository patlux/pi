#!/usr/bin/env node
import { APP_NAME } from "./config.ts";
import { configureHttpDispatcherLazy } from "./core/http-dispatcher-lazy.ts";
import { main } from "./main.ts";

process.title = `${APP_NAME}-rpc`;
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = "pi";
process.emitWarning = (() => {}) as typeof process.emitWarning;

configureHttpDispatcherLazy();

main(["--mode", "rpc", ...process.argv.slice(2)]);
