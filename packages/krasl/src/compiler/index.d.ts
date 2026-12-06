// Types for `@krasl/krasl/compiler` (src/compiler/index.js).
import type { LanguagesConfig, TsTransform } from '../config-types.js';
import type { LanguageRegistry } from '../language.js';

export interface CompileOptions {
  /** File name used in error messages and the source map. Default: `'<krasl>'`. */
  file?: string;
  /** Module specifier of the runtime the output imports. Default: `'@krasl/krasl/runtime'`. */
  runtimeUrl?: string;
  /** URL of the module itself (`import.meta.url` equivalent, resolves relative foreign files). */
  moduleUrl?: string;
  sourceMap?: boolean | 'inline';
  /** `sources[0]` of the source map. Default: `file`. */
  sourceUrl?: string;
  /** Languages whose blocks are awaited (e.g. `['r']` for webR in the browser). */
  asyncLangs?: string[];
  /** Module providing `createElement` and `Fragment` for jsx/tsx blocks. Default: `'react'`. */
  jsxImportSource?: string;
  /** The `languages` section of a Krasl config: disabled languages become compile errors. */
  languages?: LanguagesConfig;
  /** Internal language codes (`py`, `r`, `lua`, `js`, `ts`) that are compile errors. */
  disabledLangs?: string[];
  /** TypeScript/JSX transform. Default: sucrase. `false` rejects ts/tsx/jsx blocks. */
  tsTransform?: TsTransform | 'sucrase' | false | null;
  /** Use the runtime from `globalThis.__krasl_runtime` instead of importing it. */
  runtimeGlobal?: boolean;
  /** Rewrite the specifier of a `use` import. */
  resolveImport?: (spec: string, lang: string) => string;
  /** A program already parsed with `parse()` (skips parsing `src` again). */
  ast?: unknown;
  languageRegistry?: LanguageRegistry;
  target?: 'node' | 'browser';
  host?: 'node' | 'browser';
  [key: string]: unknown;
}

export interface CompileResult {
  code: string;
  map: { version: 3; file: string; sources: string[]; sourcesContent: string[]; names: string[]; mappings: string };
  blocks: unknown[];
  lineMap: number[];
  /** Foreign languages the module uses (`py`, `r`, `lua`, `js`, `ts`). */
  langs: string[];
  /** Canonical IDs of opt-in language plugins used by this module. */
  plugins: string[];
  /** Files the transforms read while compiling this module. */
  dependencies: string[];
}

export declare class KraslSyntaxError extends Error {
  constructor(message: string, file?: string, line?: number, col?: number, src?: string);
  file: string;
  line: number;
  col: number;
  code?: string;
}

/** Compile Krasl source to a JavaScript ES module. */
export declare function compile(src: string, options?: CompileOptions): CompileResult;
/** Compile after loading the language transforms used by the program. */
export declare function compileAsync(src: string, options?: CompileOptions): Promise<CompileResult>;
/** Parse Krasl source to its AST. Throws a `KraslSyntaxError`. */
export declare function parse(src: string, file?: string, options?: { languageRegistry?: LanguageRegistry }): unknown;
/**
 * Collect the foreign languages a parsed program uses. Throws a `KraslSyntaxError` when it uses a
 * disabled language, or ts/tsx/jsx code without a TS transform.
 */
export declare function checkLanguages(ast: unknown, options?: { file?: string; src?: string; disabledLangs?: string[]; tsTransform?: boolean }): string[];
/** Find the end of a `{ ... }` foreign block (`start` is just after the opening brace): index of the closing brace, or -1. */
export declare function findBlockEnd(lang: string, src: string, start: number): number;
/** Language names and aliases accepted by Krasl, mapped to their internal codes. */
export declare const LANG_ALIASES: Record<string, string>;
/** The default TypeScript/JSX transform (sucrase). */
export declare const tsTransform: TsTransform;
