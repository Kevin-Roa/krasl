// Krasl compiler entry point: source -> { code, map, blocks, langs }.
// Same as compile.js, with sucrase wired in as the default TypeScript/JSX transform.
import { compile as compileCore, compileAsync as compileCoreAsync } from './compile.js';
import { tsTransform } from './ts.js';
import { compileOptions } from '../config/normalize.js';

export { parse } from './parser.js';
export { KraslSyntaxError } from './lexer.js';
export { findBlockEnd, LANG_ALIASES } from './foreign.js';
export { checkLanguages } from './compile.js';
export { tsTransform };

/**
 * Compile Krasl source to a JavaScript ES module. `opts.tsTransform` defaults to sucrase; pass
 * `false` to reject ts/tsx/jsx blocks or your own `(code, { ts, jsx }) => string` function.
 * @param {string} src
 * @param {import('./index.js').CompileOptions} [opts]
 * @returns {import('./index.js').CompileResult}
 */
export function compile(src, opts = {}) {
  return compileCore(src, withTsTransform(opts));
}

/** @param {string} src @param {import('./index.js').CompileOptions} [opts] */
export function compileAsync(src, opts = {}) {
  return compileCoreAsync(src, withTsTransform(opts));
}

function withTsTransform(opts) {
  let t = opts.tsTransform;
  if (t === undefined && opts.languages) t = compileOptions({ languages: opts.languages }).tsTransform;
  if (t === undefined || t === 'sucrase') t = tsTransform;
  return { ...opts, tsTransform: t };
}
