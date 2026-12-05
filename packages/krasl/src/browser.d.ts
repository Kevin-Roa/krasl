// Types for `@krasl/krasl/browser` (src/browser.js): compile and run Krasl source in a web page.
import type { CompileOptions, CompileResult } from './compiler/index.js';
import type { KraslConfig, TsTransform } from './config-types.js';

export type { CompileOptions, CompileResult } from './compiler/index.js';
export { parse } from './compiler/index.js';

/** Options of the browser runtime's `configure()`: a Krasl config and/or the flat runtime keys. */
export interface BrowserRuntimeOptions extends KraslConfig {
  /** Full URL of `pyodide.mjs`. */
  pyodideUrl?: string;
  /** Extra options passed to `loadPyodide()`. */
  pyodideOptions?: Record<string, unknown>;
  /** Python packages installed when Python starts. */
  pythonPackages?: string[];
  /** Install modules imported by Python code from PyPI (micropip). Default: `true`. */
  pythonAutoInstall?: boolean;
  /** Full URL of `webr.mjs`. */
  webrUrl?: string;
  /** Extra options passed to `new WebR()`. */
  webrOptions?: Record<string, unknown>;
  /** CRAN packages installed when R starts. */
  rPackages?: string[];
  /** Install packages named by `use r "pkg"` automatically. Default: `true`. */
  rAutoInstall?: boolean;
  /** URL of wasmoon's `glue.wasm`. */
  wasmoonWasmUrl?: string;
  /** ESM CDN that bare `use js "pkg"` imports resolve to. Default: `'https://esm.sh/'`. */
  esmCdn?: string;
  /** Internal language codes (`py`, `r`, `lua`, `js`, `ts`) that may not be used. */
  disabled?: string[];
  /** TypeScript/JSX transform of the in-browser compiler. Default: `'sucrase'` (loaded on demand). */
  tsTransform?: TsTransform | 'sucrase' | 'none' | boolean;
  [key: string]: unknown;
}

/** The browser runtime (`@krasl/krasl/runtime/browser`), also installed as `globalThis.__krasl_runtime`. */
export declare const runtime: Record<string, any>;
/** Configure the browser runtime. Call it before the first module that uses a foreign language runs. Returns the active settings. */
export declare function configure(options?: BrowserRuntimeOptions): Record<string, any>;
/** Redirect program output (`fd` 1: stdout, 2: stderr). `null` restores the default (console). */
export declare function setOutput(fn: ((text: string, fd: number) => void) | null): void;
/** Start the given language engines (`'py'`, `'r'`, `'lua'`) and wait until they are ready. */
export declare function ready(langs: string[], mod?: unknown): Promise<void>;
/** Start downloading language engines now. Errors are reported (not thrown). */
export declare function preload(langs: string[]): Promise<unknown[]>;
/** Fetch the TypeScript/JSX transform (sucrase) now, so that synchronous `compile()` handles ts blocks. */
export declare function loadTsTransform(): Promise<TsTransform>;
/** Compile Krasl source synchronously (ts/tsx/jsx blocks need `loadTsTransform()` or `compileAsync()` first). */
export declare function compile(src: string, options?: CompileOptions): CompileResult;
/** Compile Krasl source, loading the TypeScript/JSX transform on demand. */
export declare function compileAsync(src: string, options?: CompileOptions): Promise<CompileResult>;
/** Compile Krasl source (and, recursively, the .krasl modules it uses) to a `blob:` module URL. */
export declare function compileToUrl(src: string, url?: string): Promise<string>;
/** Run Krasl source. Resolves to the module namespace (its exports). */
export declare function run(src: string, url?: string): Promise<Record<string, unknown>>;
/** Fetch and run a .krasl file. */
export declare function runUrl(url: string): Promise<Record<string, unknown>>;
