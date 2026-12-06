import type hljsType from "highlight.js/lib/core.js";

export type HLJSApi = typeof hljsType;
export type LanguageFn = Parameters<HLJSApi["registerLanguage"]>[1];
export declare function loadHljsCore(): HLJSApi;
export declare const EAGER_LANGUAGE_LOADERS: Record<string, () => LanguageFn>;
