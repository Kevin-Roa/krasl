// Krasl Node.js API.
//
//   import { run, runFile, compile } from 'krasl';
//   await run('print("hi from krasl")');
//   await runFile('./app.krasl');
//   import './other.krasl'   // after `import 'krasl/register'`
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { compile } from './compiler/index.js';
import { register } from './register.js';
import { RUNTIME_URL } from './loader.js';
import * as runtime from './runtime/node.js';

export { compile, parse, KraslSyntaxError } from './compiler/index.js';
export { register, runtime };

/** Compile and run Krasl source. Resolves to the module's exports. */
export async function run(src, { file = resolve('<eval>.krasl') } = {}) {
  register();
  const url = pathToFileURL(file).href;
  const { code } = compile(src, { file, runtimeUrl: RUNTIME_URL, moduleUrl: url, sourceMap: 'inline', sourceUrl: url });
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

/** Run a .krasl file (its relative imports resolve normally). */
export async function runFile(path, args = []) {
  register();
  runtime.setArgs(args);
  return import(pathToFileURL(resolve(path)).href);
}
