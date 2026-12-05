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
export function defineConfig(config) { return config; }

/** Load the Krasl config for a directory (Node only). */
export async function loadConfig(opts) {
  const { loadConfig: load } = await import('./config/load.js');
  return load(opts);
}
