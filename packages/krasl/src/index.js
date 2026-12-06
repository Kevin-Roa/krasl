// Krasl Node.js API.
//
//   import { run, runFile, compile } from '@krasl/krasl';
//   await run('print("hi from krasl")');
//   await runFile('./app.krasl');
//   import './other.krasl'   // after `import '@krasl/krasl/register'`
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { compileAsync } from './compiler/index.js';
import { register } from './register.js';
import { RUNTIME_URL } from './loader.js';
import * as runtime from './runtime/node.js';
import { getConfig, setConfig, configSource } from './config/state.js';
import { compileOptions, mergeConfig } from './config/normalize.js';
import { loadConfig as loadConfigFile } from './config/load.js';

export { compile, compileAsync, parse, KraslSyntaxError } from './compiler/index.js';
export { register, runtime };
export { defineConfig } from './config.js';
export { normalizeConfig, mergeConfig } from './config/normalize.js';
export { getConfig, setConfig };

/**
 * Load the Krasl config for `cwd` (krasl.config.{js,mjs,cjs,json} or package.json "krasl", searched
 * upward). With `apply: true` (default) it becomes the active config for compiling and running.
 * @param {{ cwd?: string, configFile?: string | false, apply?: boolean }} [options]
 */
export async function loadConfig({ cwd, configFile, apply = true } = {}) {
  const res = await loadConfigFile({ cwd, configFile });
  if (apply) setConfig(res.config, res.file);
  return res;
}

/**
 * Configure Krasl programmatically: a Krasl config object (merged over the active config). Applies to
 * modules compiled from now on and to languages that have not started yet.
 * @param {import('./config-types.js').KraslConfig} config
 */
export function configure(config) {
  return setConfig(mergeConfig(getConfig(), config), configSource(), config.languagePlugins !== undefined);
}

/**
 * Compile and run Krasl source. Resolves to the module's exports.
 * @param {string} src
 * @param {{ file?: string }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function run(src, { file = resolve('<eval>.krasl') } = {}) {
  register();
  const url = pathToFileURL(file).href;
  const { code } = await compileAsync(src, {
    ...compileOptions(getConfig()), file, runtimeUrl: RUNTIME_URL, moduleUrl: url, sourceMap: 'inline', sourceUrl: url,
    resolvePluginImport(specifier) {
      if (/^(?:[a-z][\w+.-]*:)/i.test(specifier)) return specifier;
      if (/^\.{1,2}\//.test(specifier)) return new URL(specifier, url).href;
      const resolved = createRequire(url).resolve(specifier);
      return resolved === specifier ? specifier : pathToFileURL(resolved).href;
    },
  });
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

/**
 * Run a .krasl file (its relative imports resolve normally).
 * @param {string} path
 * @param {string[]} [args]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runFile(path, args = []) {
  register();
  runtime.setArgs(args);
  return import(pathToFileURL(resolve(path)).href);
}
