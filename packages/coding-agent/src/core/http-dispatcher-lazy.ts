import {
	DEFAULT_HTTP_IDLE_TIMEOUT_MS,
	getEagerHttpDispatcher,
	getInstalledGlobalFetch,
	getLazyGlobalFetch,
	getOriginalGlobalFetch,
	normalizeHttpIdleTimeoutMs,
	setLazyGlobalFetch,
} from "./http-dispatcher-config.ts";

let pendingTimeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS;
let pendingConfigurePromise: Promise<void> | undefined;
let configuredTimeoutMs: number | undefined;

function restoreIfLazyFetchInstalled(): void {
	const lazyFetch = getLazyGlobalFetch();
	if (lazyFetch !== undefined && globalThis.fetch === lazyFetch) {
		globalThis.fetch = getOriginalGlobalFetch();
	}
}

/**
 * Load undici and apply the pending HTTP dispatcher configuration if it has not been applied yet.
 * Safe to call multiple times concurrently; subsequent calls resolve immediately once configured.
 */
export async function ensureHttpDispatcherConfigured(): Promise<void> {
	const targetTimeoutMs = pendingTimeoutMs;
	const eager = getEagerHttpDispatcher();
	if (eager) {
		if (configuredTimeoutMs !== targetTimeoutMs) {
			restoreIfLazyFetchInstalled();
			eager(targetTimeoutMs);
			configuredTimeoutMs = targetTimeoutMs;
		}
		return;
	}
	if (!pendingConfigurePromise) {
		pendingConfigurePromise = import("./http-dispatcher.ts")
			.then((mod) => {
				const latestTimeoutMs = pendingTimeoutMs;
				restoreIfLazyFetchInstalled();
				mod.configureHttpDispatcher(latestTimeoutMs);
				configuredTimeoutMs = latestTimeoutMs;
			})
			.finally(() => {
				pendingConfigurePromise = undefined;
			});
	}
	await pendingConfigurePromise;
	// If timeoutMs was updated while undici was loading, apply the newer setting now.
	const loadedEager = getEagerHttpDispatcher();
	if (loadedEager && configuredTimeoutMs !== pendingTimeoutMs) {
		const latestTimeoutMs = pendingTimeoutMs;
		restoreIfLazyFetchInstalled();
		loadedEager(latestTimeoutMs);
		configuredTimeoutMs = latestTimeoutMs;
	}
}

/**
 * Defer importing `undici` (~1 MB / 109 files) until the first actual `fetch()` request.
 * Preserves deliberate caller overrides of `globalThis.fetch` and throws synchronously on invalid timeouts.
 */
export function configureHttpDispatcherLazy(timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS): void {
	const normalizedTimeoutMs = normalizeHttpIdleTimeoutMs(timeoutMs);
	pendingTimeoutMs = normalizedTimeoutMs;

	// If undici is already loaded, apply the updated dispatcher immediately.
	const eager = getEagerHttpDispatcher();
	if (eager) {
		restoreIfLazyFetchInstalled();
		eager(normalizedTimeoutMs);
		configuredTimeoutMs = normalizedTimeoutMs;
		return;
	}

	const existingLazy = getLazyGlobalFetch();
	const originalFetch = getOriginalGlobalFetch();
	const installedFetch = getInstalledGlobalFetch();
	const isOwnedFetch =
		globalThis.fetch === originalFetch ||
		(installedFetch !== undefined && globalThis.fetch === installedFetch) ||
		(existingLazy !== undefined && globalThis.fetch === existingLazy);

	if (!isOwnedFetch) {
		return;
	}

	if (existingLazy === undefined) {
		const lazyFetchImpl = async function piLazyFetch(
			input: Parameters<typeof fetch>[0],
			init?: Parameters<typeof fetch>[1],
		): Promise<Response> {
			await ensureHttpDispatcherConfigured();
			const activeFetch = globalThis.fetch;
			if (activeFetch === lazyFetch) {
				return originalFetch(input, init);
			}
			return activeFetch(input, init);
		};
		if ("preconnect" in originalFetch && typeof originalFetch.preconnect === "function") {
			Object.defineProperty(lazyFetchImpl, "preconnect", {
				value: originalFetch.preconnect.bind(originalFetch),
				configurable: true,
				writable: true,
			});
		}
		const lazyFetch: typeof globalThis.fetch = lazyFetchImpl as typeof globalThis.fetch;
		setLazyGlobalFetch(lazyFetch);
		globalThis.fetch = lazyFetch;
	} else if (globalThis.fetch !== existingLazy) {
		globalThis.fetch = existingLazy;
	}
}
