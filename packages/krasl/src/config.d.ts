import type { KraslConfig, LanguagesConfig } from './config-types.js';
import type { CompileOptions } from './compiler/index.js';

export * from './config-types.js';

/** Identity helper that gives krasl.config.js files type checking and editor completion. */
export declare function defineConfig<T extends KraslConfig>(config: T): T;
export declare function defineConfig<T extends KraslConfig>(config: () => T | Promise<T>): () => T | Promise<T>;

/** A config with canonical language codes (`py`, `r`, `lua`, `js`, `ts`). */
export interface NormalizedConfig extends Omit<KraslConfig, 'languages'> {
  languages: { [lang in 'py' | 'r' | 'lua' | 'js' | 'ts']?: Record<string, any> };
  [key: string]: unknown;
}
export declare function normalizeConfig(config?: KraslConfig | null): NormalizedConfig;
export declare function mergeConfig(...configs: Array<KraslConfig | null | undefined>): NormalizedConfig;
export declare const LANGUAGE_KEYS: Record<keyof LanguagesConfig, 'py' | 'r' | 'lua' | 'js' | 'ts'>;
export declare const DEFAULTS: {
  pyodideVersion: string; webrVersion: string; pyodideUrl: string; webrUrl: string; wasmoonWasmUrl: string; esmCdn: string;
};

/**
 * Find and load the Krasl config for `cwd`: krasl.config.{js,mjs,cjs,json}, then package.json "krasl",
 * searching upward. `configFile` picks a file explicitly (`false` disables discovery).
 */
export declare function loadConfig(options?: { cwd?: string; configFile?: string | false; /** false: never run a discovered krasl.config.{js,mjs,cjs} (explicit configFile still loads) */ allowJs?: boolean; warn?: (message: string) => void }): Promise<{ config: NormalizedConfig; file: string | null }>;

/** `compile()` options derived from a config (`disabledLangs`, `tsTransform`). */
export declare function compileOptions(config?: KraslConfig | null): Pick<CompileOptions, 'disabledLangs' | 'tsTransform' | 'languageRegistry'>;
/** Flat options for the browser runtime's `configure()`. */
export declare function browserRuntimeOptions(config?: KraslConfig | null): Record<string, unknown>;
/** Flat options for the Node runtime's `configure()`. */
export declare function nodeRuntimeOptions(config?: KraslConfig | null): Record<string, unknown>;
/** Languages with `load: 'eager'`. */
export declare function eagerLanguages(config?: KraslConfig | null): Array<'py' | 'r' | 'lua'>;
/** Languages with `enabled: false` (internal codes). */
export declare function disabledLanguages(config?: KraslConfig | null): Array<'py' | 'r' | 'lua' | 'js' | 'ts'>;
