import type { KraslConfig } from './config-types.js';
import type { NormalizedConfig } from './config.js';

export * from './config-types.js';
export { defineConfig, normalizeConfig, mergeConfig, NormalizedConfig } from './config.js';

export type { CompileOptions, CompileResult } from './compiler/index.js';
export { compile, compileAsync, parse, KraslSyntaxError } from './compiler/index.js';

/** Enable importing .krasl files from JavaScript / TypeScript in this process (Node module hooks). Idempotent. */
export declare function register(): void;
export declare const runtime: Record<string, any>;

/** Compile and run Krasl source. Resolves to the module's exports. */
export declare function run(src: string, options?: { file?: string }): Promise<Record<string, unknown>>;
/** Run a .krasl file (its relative imports resolve normally). `args` become the program's `args`. */
export declare function runFile(path: string, args?: string[]): Promise<Record<string, unknown>>;

/** Load krasl.config.* for `cwd` and (by default) make it the active config. */
export declare function loadConfig(options?: { cwd?: string; configFile?: string | false; apply?: boolean }): Promise<{ config: NormalizedConfig; file: string | null }>;
/** Merge `config` over the active config. */
export declare function configure(config: KraslConfig): NormalizedConfig;
/** The active config (discovered from the working directory on first use). */
export declare function getConfig(): NormalizedConfig;
/** Replace the active config. */
export declare function setConfig(config: KraslConfig, file?: string | null): NormalizedConfig;
