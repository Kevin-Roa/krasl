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

function compileFile(url, compiler) {
  const file = fileURLToPath(url);
  const src = readFileSync(file, 'utf8');
  // languages disabled / TS transform from the Krasl config (krasl.config.* discovered from the cwd)
  return compiler(src, { ...compileOptions(getConfig()), file, runtimeUrl: RUNTIME_URL, sourceMap: 'inline', sourceUrl: url });
}

/** @type {import('node:worker_threads').MessagePort | null} */
let configPort = null;
let configUpdate = Promise.resolve();

/** Off-thread hooks (module.register): receives the main thread's config updates. */
export function initialize(data) {
  configPort = data?.port ?? null;
  configPort?.unref();
}

// Apply config updates the main thread sent before this load. Draining synchronously keeps them in
// order with the import that triggered the load.
function syncConfig() {
  if (!configPort) return configUpdate;
  for (let m; (m = receiveMessageOnPort(configPort));) {
    const { config, file, hasProgrammaticPlugins } = m.message;
    configUpdate = configUpdate.catch(() => {}).then(async () => {
      if (hasProgrammaticPlugins) throw new Error('krasl: the off-thread Node loader requires languagePlugins to be registered in a JS config file');
      if (config) setConfig(config, file);
      else { const loaded = await loadConfig({ configFile: file ?? false }); setConfig(loaded.config, loaded.file); }
    });
  }
  return configUpdate;
}

export function resolve(specifier, context, next) {
  return next(specifier, context);
}

export function loadSync(url, context, next) {
  if (KRASL_EXT.test(url.split('?')[0])) {
    const { code } = compileFile(url.split('?')[0], compile);
    return { format: 'module', source: code, shortCircuit: true };
  }
  return next(url, context);
}

export async function load(url, context, next) {
  if (KRASL_EXT.test(url.split('?')[0])) {
    await syncConfig();
    const { code } = await compileFile(url.split('?')[0], compileAsync);
    return { format: 'module', source: code, shortCircuit: true };
  }
  return next(url, context);
}
