import type { LoadHook, LoadHookSync } from 'node:module';
import type { MessagePort } from 'node:worker_threads';
import type { CompileOptions } from './compiler/options.js';
import type { KraslConfig } from './config-types.js';

// Node.js module hooks: lets `import "./x.krasl"` work from JS and between Krasl modules.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { receiveMessageOnPort } from 'node:worker_threads';
import { compile, compileAsync } from './compiler/index.js';
import { getConfig, setConfig } from './config/state.js';
import { loadConfig } from './config/load.js';
import { compileOptions } from './config/normalize.js';

export const RUNTIME_URL = new URL('./runtime/node.js', import.meta.url).href;
const KRASL_EXT = /\.(krasl|kr)$/;

function compileFile<T>(url: string, compiler: (src: string, options: CompileOptions) => T) {
  const file = fileURLToPath(url);
  const src = readFileSync(file, 'utf8');
  // languages disabled / TS transform from the Krasl config (krasl.config.* discovered from the cwd)
  return compiler(src, { ...compileOptions(getConfig()), file, runtimeUrl: RUNTIME_URL, sourceMap: 'inline', sourceUrl: url });
}

let configPort: import('node:worker_threads').MessagePort | null = null;
let configUpdate = Promise.resolve();

/** Off-thread hooks (module.register): receives the main thread's config updates. */
export function initialize(data?: { port?: MessagePort }) {
  configPort = data?.port ?? null;
  configPort?.unref();
}

// Apply config updates the main thread sent before this load. Draining synchronously keeps them in
// order with the import that triggered the load.
function syncConfig() {
  if (!configPort) return configUpdate;
  for (let m; (m = receiveMessageOnPort(configPort));) {
    const { config, file, hasProgrammaticPlugins }: { config?: KraslConfig; file: string | null; hasProgrammaticPlugins?: boolean } = m.message;
    configUpdate = configUpdate.catch(() => {}).then(async () => {
      if (hasProgrammaticPlugins) throw new Error('krasl: the off-thread Node loader requires languagePlugins to be registered in a JS config file');
      if (config) setConfig(config, file);
      else { const loaded = await loadConfig({ configFile: file ?? false }); setConfig(loaded.config, loaded.file); }
    });
  }
  return configUpdate;
}

export const loadSync: LoadHookSync = (url, context, next) => {
  if (KRASL_EXT.test(url.split('?')[0])) {
    const { code } = compileFile(url.split('?')[0], compile);
    return { format: 'module', source: code, shortCircuit: true };
  }
  return next(url, context);
};

export const load: LoadHook = async (url, context, next) => {
  if (KRASL_EXT.test(url.split('?')[0])) {
    await syncConfig();
    const { code } = await compileFile(url.split('?')[0], compileAsync);
    return { format: 'module', source: code, shortCircuit: true };
  }
  return next(url, context);
};
