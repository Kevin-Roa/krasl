import type { KraslConfig, JavaScriptOptions, LuaOptions, PythonOptions, ROptions, TypeScriptOptions } from './config-types.js';
import type { LoadOptions } from './config/load.js';
// `@krasl/krasl/config`: config helpers that are safe to import from a krasl.config.js file
// (no runtime, no module hooks).
//
//   // krasl.config.js
//   import { defineConfig } from '@krasl/krasl/config'
//   export default defineConfig({ languages: { r: false, python: { packages: ['numpy'] } } })
export {
  normalizeConfig, mergeConfig, LANGUAGE_KEYS, DEFAULTS,
  compileOptions, browserRuntimeOptions, nodeRuntimeOptions, eagerLanguages, disabledLanguages,
} from './config/normalize.js';

/** Identity helper that gives krasl.config.js files type checking and editor completion. */
export function defineConfig<T extends KraslConfig>(config: T): T;
export function defineConfig<T extends KraslConfig>(config: () => T | Promise<T>): () => T | Promise<T>;
export function defineConfig(config: KraslConfig | (() => KraslConfig | Promise<KraslConfig>)) { return config; }

/** Load the Krasl config for a directory (Node only). */
export async function loadConfig(opts?: LoadOptions) {
  const { loadConfig: load } = await import('./config/load.js');
  return load(opts);
}

/** A config with canonical language codes (`py`, `r`, `lua`, `js`, `ts`). */
export interface NormalizedConfig extends Omit<KraslConfig, 'languages'> {
  languages: { py?: PythonOptions; r?: ROptions; lua?: LuaOptions; js?: JavaScriptOptions; ts?: TypeScriptOptions };
  [key: string]: unknown;
}

export type * from './config-types.js';
