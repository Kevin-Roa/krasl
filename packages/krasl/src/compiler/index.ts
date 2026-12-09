// Krasl compiler entry point: source -> { code, map, blocks, langs }.
// Same as compile.js, with sucrase wired in as the default TypeScript/JSX transform.
import { readFileSync } from 'node:fs';
import { compile as compileCore, compileAsync as compileCoreAsync } from './compile.js';
import { tsTransform } from './ts.js';
import { compileOptions } from '../config/normalize.js';

export { parse } from './parser.js';
export { KraslSyntaxError } from './lexer.js';
export { findBlockEnd, LANG_ALIASES } from './foreign.js';
export { checkLanguages } from './compile.js';
export { tsTransform };

/** Compile Krasl source to a JavaScript ES module. `opts.tsTransform` defaults to sucrase; pass
`false` to reject ts/tsx/jsx blocks or your own `(code, { ts, jsx }) => string` function. */
export function compile(src: string, opts: import('./index.js').CompileOptions = {}): import('./index.js').CompileResult {
  return compileCore(src, withTsTransform(opts));
}

export function compileAsync(src: string, opts: import('./index.js').CompileOptions = {}) {
  return compileCoreAsync(src, withTsTransform(opts));
}

function withTsTransform(opts: import('./options.js').CompileOptions) {
  let t = opts.tsTransform;
  if (t === undefined && opts.languages) t = compileOptions({ languages: opts.languages }).tsTransform;
  if (t === undefined || t === 'sucrase') t = tsTransform;
  return { ...opts, readFile: opts.readFile ?? ((path: string) => readFileSync(path, 'utf8')), tsTransform: t };
}

export type * from './options.js';
export type { Block, Expression, Program, Statement, TypeNode } from './ast.js';
