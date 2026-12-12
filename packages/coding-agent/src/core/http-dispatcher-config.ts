export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;

export const HTTP_IDLE_TIMEOUT_CHOICES = [
	{ label: "30 sec", timeoutMs: 30_000 },
	{ label: "1 min", timeoutMs: 60_000 },
	{ label: "2 min", timeoutMs: 120_000 },
	{ label: "5 min", timeoutMs: 300_000 },
	{ label: "disabled", timeoutMs: 0 },
] as const;

export function parseHttpIdleTimeoutMs(value: unknown): number | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.toLowerCase() === "disabled") {
			return 0;
		}
		if (trimmed.length === 0) {
			return undefined;
		}
		return parseHttpIdleTimeoutMs(Number(trimmed));
	}

	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return undefined;
	}
	return Math.floor(value);
}

export function normalizeHttpIdleTimeoutMs(timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS): number {
	const normalized = parseHttpIdleTimeoutMs(timeoutMs);
	if (normalized === undefined) {
		throw new Error(`Invalid HTTP idle timeout: ${String(timeoutMs)}`);
	}
	return normalized;
}

export function formatHttpIdleTimeoutMs(timeoutMs: number): string {
	const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.timeoutMs === timeoutMs);
	if (choice) {
		return choice.label;
	}
	return `${timeoutMs / 1000} sec`;
}

export function applyHttpProxySettings(httpProxy: string | undefined): void {
	const proxy = httpProxy?.trim();
	if (!proxy) return;
	process.env.HTTP_PROXY ??= proxy;
	process.env.HTTPS_PROXY ??= proxy;
}

const originalGlobalFetch: typeof globalThis.fetch = globalThis.fetch;
let installedGlobalFetch: typeof globalThis.fetch | undefined;
let lazyGlobalFetch: typeof globalThis.fetch | undefined;
let eagerConfigureImpl: ((timeoutMs?: number) => void) | undefined;

export function getOriginalGlobalFetch(): typeof globalThis.fetch {
	return originalGlobalFetch;
}

export function getInstalledGlobalFetch(): typeof globalThis.fetch | undefined {
	return installedGlobalFetch;
}

export function setInstalledGlobalFetch(fn: typeof globalThis.fetch | undefined): void {
	installedGlobalFetch = fn;
}

export function getLazyGlobalFetch(): typeof globalThis.fetch | undefined {
	return lazyGlobalFetch;
}

export function setLazyGlobalFetch(fn: typeof globalThis.fetch | undefined): void {
	lazyGlobalFetch = fn;
}

export function registerEagerHttpDispatcher(fn: (timeoutMs?: number) => void): void {
	eagerConfigureImpl = fn;
}

export function getEagerHttpDispatcher(): ((timeoutMs?: number) => void) | undefined {
	return eagerConfigureImpl;
}
