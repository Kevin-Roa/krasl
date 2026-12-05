// Node.js module hooks: lets `import "./x.krasl"` work from JS and between Krasl modules.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile } from './compiler/index.js';
import { getConfig } from './config/state.js';
import { compileOptions } from './config/normalize.js';

export const RUNTIME_URL = new URL('./runtime/node.js', import.meta.url).href;
const KRASL_EXT = /\.(krasl|kr)$/;

export function compileFile(url) {
  const file = fileURLToPath(url);
  const src = readFileSync(file, 'utf8');
  // languages disabled / TS transform from the Krasl config (krasl.config.* discovered from the cwd)
  return compile(src, { ...compileOptions(getConfig()), file, runtimeUrl: RUNTIME_URL, sourceMap: 'inline', sourceUrl: url });
}

export function resolve(specifier, context, next) {
  return next(specifier, context);
}

export function load(url, context, next) {
  if (KRASL_EXT.test(url.split('?')[0])) {
    const { code } = compileFile(url.split('?')[0]);
    return { format: 'module', source: code, shortCircuit: true };
  }
  return next(url, context);
}
