import type { Program } from './ast.js';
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
  runtimeGlobal?: boolean | string;
  /** Resolve an embed's import specifier for the current host. */
  resolvePluginImport?: (spec: string, lang: string) => string;
  /** Rewrite the specifier of a `use` import. */
  resolveImport?: (spec: string, lang: string) => string;
  /** A program already parsed with `parse()` (skips parsing `src` again). */
  ast?: Program;
  languageRegistry?: LanguageRegistry;
  target?: 'node' | 'browser';
  host?: 'node' | 'browser';
  /** Provide source text for an embedded foreign file. */
  embedFiles?: (spec: string, lang: string) => string | undefined;
  /** Read a plugin language file during compilation. The Node compiler supplies this. */
  readFile?: (path: string) => string;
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
