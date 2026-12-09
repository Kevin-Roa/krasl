// The active Krasl config of this Node process. Loaded lazily from krasl.config.* (cwd upward) the
// first time something needs it, unless the CLI / API installed one explicitly with setConfig().
import { loadConfigSync } from './load.js';
import { mergeConfig } from './normalize.js';

let current: import('../config.js').NormalizedConfig | null = null;
let source: string | null = null;
const listeners: Set<(config: import('../config-types.js').KraslConfig | import('../config.js').NormalizedConfig, file: string | null, programmatic: boolean) => void> = new Set();

/** Call `fn(config, file)` whenever setConfig() installs a config (`config` is what was passed to
it, before normalizing). Used to mirror the config into an off-thread module hooks thread. */
export function onSetConfig(fn: (config: import('../config-types.js').KraslConfig | import('../config.js').NormalizedConfig, file: string | null, programmatic: boolean) => void) { listeners.add(fn); }

/** Install `config` as the active config (merged over nothing: it replaces discovery). */
export function setConfig(config: import('../config-types.js').KraslConfig | import('../config.js').NormalizedConfig, file: string | null = null, programmatic = file === null) {
  current = mergeConfig(config);
  source = file;
  for (const fn of listeners) fn(config, file, programmatic);
  return current;
}

/** The active config (discovering and loading it synchronously on first use). */
export function getConfig() {
  if (!current) {
    const { config, file } = loadConfigSync();
    current = config;
    source = file;
  }
  return current;
}

/** Path of the file the active config came from (null: defaults / programmatic). */
export function configSource() { getConfig(); return source; }

/** Forget the active config (tests). */
export function resetConfig() { current = null; source = null; }
