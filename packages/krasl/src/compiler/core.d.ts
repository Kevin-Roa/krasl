// Types for `@krasl/krasl/compiler/core` (src/compiler/compile.js): the compiler without sucrase. The
// TypeScript/JSX transform must be passed as `tsTransform` (ts/tsx/jsx blocks are rejected otherwise).
export type { CompileOptions, CompileResult } from './index.js';
export { compile, compileAsync, parse, checkLanguages, findBlockEnd, LANG_ALIASES, KraslSyntaxError } from './index.js';
