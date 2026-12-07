/**
 * Optional native C99 multi-threaded session scanner loaded via `bun:ffi`.
 *
 * Returns `null` cleanly on Node.js, Windows, browsers, when the compiled shared library is
 * absent, or when `PI_DISABLE_NATIVE_FAST=1` is set — callers always fall back to the
 * 100%-equivalent pure JavaScript implementation.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { getPackageDir, isBunBinary, isBunRuntime } from "../config.ts";

const EXPECTED_ABI_VERSION = 1;
const PACKED_FILE_RECORD_BYTES = 64;
const PIF1_MAGIC = 0x50494631;
const PIS2_MAGIC = 0x50495332;

export const PACKED_SESSION_ROW_BYTES = 64;
export const PACKED_ASSISTANT_DATA_BYTES = 104;
export const NATIVE_POOL_NONE = 0xffff;

export const NATIVE_ROW_KIND_FALLBACK = 0;
export const NATIVE_ROW_KIND_CUSTOM = 1;
export const NATIVE_ROW_KIND_CUSTOM_MSG = 2;
export const NATIVE_ROW_KIND_TOOL_RESULT = 3;
export const NATIVE_ROW_KIND_ASSISTANT = 4;
export const NATIVE_ROW_KIND_COMPACTION = 5;

export const NATIVE_ROW_FLAG_HAS_TEXT_KNOWN = 1 << 0;
export const NATIVE_ROW_FLAG_HAS_TEXT = 1 << 1;
export const NATIVE_ROW_FLAG_BOOL_VAL = 1 << 2;
export const NATIVE_ROW_FLAG_HAS_DETAILS = 1 << 3;
export const NATIVE_ROW_FLAG_HAS_PARENT = 1 << 4;
export const NATIVE_ROW_FLAG_HAS_DURATION = 1 << 5;
export const NATIVE_ROW_FLAG_ASST_EXTRA_TAIL = 1 << 6;
export const NATIVE_ROW_FLAG_PARENT_IS_PREV = 1 << 7;

interface NativeSymbols {
	pi_fast_abi_version(): number;
	pi_fast_free(ptr: number, len: bigint): void;
	pi_scan_session_infos_batch(
		pathsBuf: number,
		pathsLen: number,
		fileCount: number,
		nthreads: number,
		outLenPtr: number,
	): number;
	pi_scan_session_file(filePath: Uint8Array, nthreads: number, outLenPtr: number): number;
}

export interface NativeScannedSessionFileView {
	dv: DataView;
	payloadBuf: Buffer;
	rowCount: number;
	asstCount: number;
	fileFlags: number;
	fileSize: number;
	hdrOff: number;
	hdrLen: number;
	rowsOff: number;
	asstOff: number;
	payOff: number;
	poolCount: number;
	tcidOff: number;
	tcidLen: number;
}

interface BunFfiModule {
	dlopen(
		path: string,
		symbols: Record<string, { args: readonly string[]; returns: string }>,
	): { symbols: NativeSymbols };
	FFIType: Record<string, string>;
	ptr(buf: ArrayBufferView): number;
	toArrayBuffer(pointer: number, byteOffset: number, byteLength: number): ArrayBuffer;
}

interface LoadedNativeFast {
	symbols: NativeSymbols;
	ptr: BunFfiModule["ptr"];
	toArrayBuffer: BunFfiModule["toArrayBuffer"];
}

export interface NativeScannedSessionInfo {
	status: "invalid" | "ok" | "fallback";
	hasActivity: boolean;
	messageCount: number;
	lastActivityMs: number;
	mtimeMs: number;
	headerLine: string;
	firstMessage: string;
	allMessagesText: string;
	sessionInfoLines: string[];
}

let cachedNative: LoadedNativeFast | null | undefined;
let loadingPromise: Promise<LoadedNativeFast | null> | undefined;

function resolveNativeLibraryPath(): string | null {
	if (process.env.PI_DISABLE_NATIVE_FAST === "1") return null;
	if (!isBunRuntime || isBunBinary) return null;

	const envOverride = process.env.PI_NATIVE_FAST_LIB?.trim();
	if (envOverride) {
		return existsSync(envOverride) ? envOverride : null;
	}

	const ext = process.platform === "darwin" ? "dylib" : process.platform === "linux" ? "so" : null;
	if (!ext) return null;

	const candidate = join(getPackageDir(), "native", "prebuilds", `libpi_fast.${ext}`);
	return existsSync(candidate) ? candidate : null;
}

function openNativeFromFfi(libPath: string, ffi: BunFfiModule): LoadedNativeFast | null {
	const t = ffi.FFIType;
	const opened = ffi.dlopen(libPath, {
		pi_fast_abi_version: { args: [], returns: t.u32 },
		pi_fast_free: { args: [t.ptr, t.u64], returns: t.void },
		pi_scan_session_infos_batch: {
			args: [t.ptr, t.u32, t.u32, t.u32, t.ptr],
			returns: t.ptr,
		},
		pi_scan_session_file: {
			args: [t.cstring, t.u32, t.ptr],
			returns: t.ptr,
		},
	});
	if (opened.symbols.pi_fast_abi_version() !== EXPECTED_ABI_VERSION) {
		return null;
	}
	return {
		symbols: opened.symbols,
		ptr: ffi.ptr,
		toArrayBuffer: ffi.toArrayBuffer,
	};
}

function loadNativeFastSync(): LoadedNativeFast | null {
	if (cachedNative !== undefined) return cachedNative;
	const libPath = resolveNativeLibraryPath();
	if (!libPath) {
		cachedNative = null;
		return null;
	}
	try {
		const req = createRequire(import.meta.url);
		const ffiSpecifier = `bun:${"ffi"}`;
		const ffi = req(ffiSpecifier) as BunFfiModule;
		cachedNative = openNativeFromFfi(libPath, ffi);
		return cachedNative;
	} catch {
		cachedNative = null;
		return null;
	}
}

async function loadNativeFast(): Promise<LoadedNativeFast | null> {
	if (cachedNative !== undefined) return cachedNative;
	const syncLoaded = loadNativeFastSync();
	if (syncLoaded !== null || cachedNative === null) return syncLoaded;
	if (loadingPromise) return loadingPromise;

	loadingPromise = (async (): Promise<LoadedNativeFast | null> => {
		const libPath = resolveNativeLibraryPath();
		if (!libPath) {
			cachedNative = null;
			return null;
		}
		try {
			// Dynamic specifier keeps Node.js / esbuild bundles completely free of `bun:ffi`.
			const ffiSpecifier = `bun:${"ffi"}`;
			const ffi = (await import(ffiSpecifier)) as BunFfiModule;
			cachedNative = openNativeFromFfi(libPath, ffi);
			return cachedNative;
		} catch {
			cachedNative = null;
			return null;
		}
	})();

	return loadingPromise;
}

export function isNativeSessionScannerEnabled(): boolean {
	return resolveNativeLibraryPath() !== null;
}

/**
 * Scan a single `.jsonl` session file in parallel using native C99 pthreads and invoke
 * `consumer` with a zero-copy view over the packed `PIS1` buffer before freeing it.
 * Returns `null` if native acceleration is unavailable or the file cannot be fast-scanned.
 */
export function scanSessionFileNative<T>(
	filePath: string,
	consumer: (view: NativeScannedSessionFileView) => T,
): T | null {
	const native = loadNativeFastSync();
	if (!native) return null;

	const pathBuf = Buffer.from(`${filePath}\0`, "utf8");
	const outLenBuf = new BigUint64Array(1);
	const threads = Math.max(1, Math.min(8, availableParallelism()));
	const resPtr = native.symbols.pi_scan_session_file(pathBuf, threads, native.ptr(outLenBuf));
	if (!resPtr) return null;

	try {
		const totalBytes = Number(outLenBuf[0]);
		if (totalBytes < 56) return null;
		const ab = native.toArrayBuffer(resPtr, 0, totalBytes);
		const dv = new DataView(ab);
		const magic = dv.getUint32(0, true);
		if (magic !== PIS2_MAGIC) return null;
		const rowCount = dv.getUint32(4, true);
		const asstCount = dv.getUint32(8, true);
		const fileFlags = dv.getUint32(12, true);
		const fileSize = Number(dv.getBigUint64(16, true));
		const hdrOff = dv.getUint32(24, true);
		const hdrLen = dv.getUint32(28, true);
		const rowsOff = dv.getUint32(32, true);
		const asstOff = dv.getUint32(36, true);
		const payOff = dv.getUint32(40, true);
		const poolCount = dv.getUint32(44, true);
		const tcidOff = dv.getUint32(48, true);
		const tcidLen = dv.getUint32(52, true);
		if (
			rowsOff + rowCount * PACKED_SESSION_ROW_BYTES > totalBytes ||
			asstOff + asstCount * PACKED_ASSISTANT_DATA_BYTES > totalBytes ||
			payOff + hdrOff + hdrLen > totalBytes ||
			payOff + tcidOff + tcidLen > totalBytes
		) {
			return null;
		}
		const payloadBuf = Buffer.from(ab, payOff);
		return consumer({
			dv,
			payloadBuf,
			rowCount,
			asstCount,
			fileFlags,
			fileSize,
			hdrOff,
			hdrLen,
			rowsOff,
			asstOff,
			payOff,
			poolCount,
			tcidOff,
			tcidLen,
		});
	} finally {
		native.symbols.pi_fast_free(resPtr, outLenBuf[0]!);
	}
}

/**
 * Scan a batch of `.jsonl` session files in parallel using native C99 pthreads.
 * Returns `null` if native acceleration is unavailable (caller falls back to pure JS).
 */
export async function scanSessionInfosNativeBatch(
	filePaths: readonly string[],
): Promise<NativeScannedSessionInfo[] | null> {
	if (filePaths.length === 0) return [];
	const native = await loadNativeFast();
	if (!native) return null;

	const packedPaths = Buffer.from(`${filePaths.join("\0")}\0`, "utf8");
	const outLenBuf = new BigUint64Array(1);
	const threads = Math.max(1, Math.min(12, availableParallelism(), filePaths.length));
	const resPtr = native.symbols.pi_scan_session_infos_batch(
		native.ptr(packedPaths),
		packedPaths.byteLength,
		filePaths.length,
		threads,
		native.ptr(outLenBuf),
	);
	if (!resPtr) return null;

	try {
		const totalBytes = Number(outLenBuf[0]);
		if (totalBytes < 16) return null;
		const ab = native.toArrayBuffer(resPtr, 0, totalBytes);
		const dv = new DataView(ab);
		const magic = dv.getUint32(0, true);
		const count = dv.getUint32(4, true);
		const payloadOff = Number(dv.getBigUint64(8, true));
		if (magic !== PIF1_MAGIC || count !== filePaths.length || payloadOff > totalBytes) {
			return null;
		}

		const payloadBuf = Buffer.from(ab, payloadOff);
		const out = new Array<NativeScannedSessionInfo>(count);
		for (let i = 0; i < count; i++) {
			const base = 16 + i * PACKED_FILE_RECORD_BYTES;
			const statusCode = dv.getUint8(base);
			if (statusCode === 0) {
				out[i] = {
					status: "invalid",
					hasActivity: false,
					messageCount: 0,
					lastActivityMs: 0,
					mtimeMs: 0,
					headerLine: "",
					firstMessage: "",
					allMessagesText: "",
					sessionInfoLines: [],
				};
				continue;
			}
			if (statusCode !== 1) {
				out[i] = {
					status: "fallback",
					hasActivity: false,
					messageCount: 0,
					lastActivityMs: 0,
					mtimeMs: 0,
					headerLine: "",
					firstMessage: "",
					allMessagesText: "",
					sessionInfoLines: [],
				};
				continue;
			}

			const hasActivity = dv.getUint8(base + 1) !== 0;
			const messageCount = dv.getUint32(base + 4, true);
			const lastActivityMs = dv.getFloat64(base + 8, true);
			const mtimeMs = dv.getFloat64(base + 16, true);
			const headerOff = dv.getUint32(base + 24, true);
			const headerLen = dv.getUint32(base + 28, true);
			const firstOff = dv.getUint32(base + 32, true);
			const firstLen = dv.getUint32(base + 36, true);
			const allOff = dv.getUint32(base + 40, true);
			const allLen = dv.getUint32(base + 44, true);
			const sinfoOff = dv.getUint32(base + 48, true);
			const sinfoLen = dv.getUint32(base + 52, true);
			const sinfoCount = dv.getUint32(base + 56, true);

			const headerLine = headerLen > 0 ? payloadBuf.toString("utf8", headerOff, headerOff + headerLen) : "";
			const firstMessage = firstLen > 0 ? payloadBuf.toString("utf8", firstOff, firstOff + firstLen) : "";
			const allMessagesText = allLen > 0 ? payloadBuf.toString("utf8", allOff, allOff + allLen) : "";
			const sessionInfoLines: string[] = [];
			if (sinfoCount > 0 && sinfoLen > 0) {
				let cursor = sinfoOff;
				const end = sinfoOff + sinfoLen;
				while (cursor + 4 <= end) {
					const slen = dv.getUint32(payloadOff + cursor, true);
					cursor += 4;
					if (cursor + slen > end) break;
					sessionInfoLines.push(payloadBuf.toString("utf8", cursor, cursor + slen));
					cursor += slen;
				}
			}

			out[i] = {
				status: "ok",
				hasActivity,
				messageCount,
				lastActivityMs,
				mtimeMs,
				headerLine,
				firstMessage,
				allMessagesText,
				sessionInfoLines,
			};
		}
		return out;
	} finally {
		native.symbols.pi_fast_free(resPtr, outLenBuf[0]!);
	}
}
