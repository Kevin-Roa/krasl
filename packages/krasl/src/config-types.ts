// Krasl configuration types: krasl.config.{js,mjs,cjs,json}, package.json "krasl", the Node API's
// configure(), the browser runtime's configure() and the options of every @krasl/plugin-* package.
// (Inlined into each bundler plugin's dist/index.d.ts at build time.)

/** How a bundled browser app loads a language backend. */
export type LanguageLoading = 'lazy' | 'eager';

interface LanguageOptionsBase {
  /**
   * Allow this language. `false` makes any block, inline expression or `use` of the language a
   * compile error (and the runtime refuses to start it). Default: `true`.
   * `languages: { r: false }` is shorthand for `languages: { r: { enabled: false } }`.
   */
  enabled?: boolean;
}

interface WasmLanguageOptions extends LanguageOptionsBase {
  /**
   * Browser bundles only. `'lazy'` (default): the language's glue code is a separate chunk that is
   * fetched, together with its WebAssembly engine, when the first module using the language runs.
   * `'eager'`: the glue is bundled with the runtime and the engine starts downloading as soon as the
   * app boots, in parallel with your code (faster first use; costs the download even if unused).
   */
  load?: LanguageLoading;
}

export interface PyodideOptions {
  /** Full URL of `pyodide.mjs`. Overrides `version` and `indexURL`. */
  url?: string;
  /** Pyodide version to load from the jsDelivr CDN. Default: the version Krasl was tested with. */
  version?: string;
  /** Self-hosted Pyodide distribution (folder containing pyodide.mjs, .wasm and packages). */
  indexURL?: string;
  /** Extra options passed to `loadPyodide()`. */
  options?: Record<string, unknown>;
}

export interface PythonOptions extends WasmLanguageOptions {
  /** Node: Python interpreter to run (default: python3 / python / py -3). `KRASL_PYTHON` wins. */
  executable?: string;
  /** Node: bridge transport, `'pipe'` (default) or `'tcp'`. `KRASL_TRANSPORT` wins. */
  transport?: 'pipe' | 'tcp';
  /** Browser: where Pyodide comes from. */
  pyodide?: PyodideOptions;
  /** Browser: packages to install when Python starts (Pyodide distribution first, then PyPI via micropip). */
  packages?: string[];
  /** Browser: install modules imported by Python code from PyPI (micropip) when Pyodide lacks them. Default: `true`. */
  autoInstall?: boolean;
}

export interface WebROptions {
  /** Full URL of `webr.mjs`. Overrides `version` and `baseUrl`. */
  url?: string;
  /** webR version to load from webr.r-wasm.org. */
  version?: string;
  /** Self-hosted webR distribution (folder containing webr.mjs and its worker / wasm files). */
  baseUrl?: string;
  /** Extra options passed to `new WebR()`. */
  options?: Record<string, unknown>;
}

export interface ROptions extends WasmLanguageOptions {
  /** Node: path to Rscript (default: found on PATH or in standard install folders). `KRASL_RSCRIPT` wins. */
  rscript?: string;
  /** Browser: where webR comes from. */
  webr?: WebROptions;
  /** Browser: CRAN packages to install (webR binary repository) when R starts. */
  packages?: string[];
  /** Browser: install packages named by `use r "pkg"` automatically. Default: `true`. */
  autoInstall?: boolean;
}

export interface LuaOptions extends WasmLanguageOptions {
  /** URL of wasmoon's `glue.wasm` (browser). Default: jsDelivr. */
  wasmUrl?: string;
}

export type JavaScriptOptions = LanguageOptionsBase;

/** Custom TypeScript/JSX stripper: returns plain JavaScript (JSX as `__jsx.createElement(...)` calls). */
export type TsTransform = (code: string, options: { ts: boolean; jsx: boolean }) => string;

export interface TypeScriptOptions extends LanguageOptionsBase {
  /**
   * How ts/tsx blocks and JSX are turned into JavaScript. `'sucrase'` (default) strips types with
   * sucrase (at build time in bundles; lazily downloaded by the in-browser compiler);
   * `'none'` / `false` makes ts/tsx/jsx blocks a compile error; or pass your own function.
   */
  transform?: 'sucrase' | 'none' | false | TsTransform;
}

export interface LanguagesConfig {
  python?: PythonOptions | boolean;
  /** Alias of `python`. */
  py?: PythonOptions | boolean;
  r?: ROptions | boolean;
  /** Alias of `r`. */
  R?: ROptions | boolean;
  lua?: LuaOptions | boolean;
  /** js and jsx blocks, `use js` imports. */
  javascript?: JavaScriptOptions | boolean;
  /** Alias of `javascript`. */
  js?: JavaScriptOptions | boolean;
  /** Alias of `javascript`. */
  jsx?: JavaScriptOptions | boolean;
  /** ts and tsx blocks, `use ts` imports, and the TS/JSX transform. */
  typescript?: TypeScriptOptions | boolean;
  /** Alias of `typescript`. */
  ts?: TypeScriptOptions | boolean;
  /** Alias of `typescript`. */
  tsx?: TypeScriptOptions | boolean;
}

export interface KraslConfig {
  /** Embedded language plugins, registered explicitly by trusted JS config or a host. */
  languagePlugins?: readonly import('./language.js').LanguagePlugin[];
  /** Per-language settings: enable/disable, engine locations, packages, loading strategy. */
  languages?: LanguagesConfig;
  /**
   * ESM CDN that bare `use js "pkg"` imports resolve to when Krasl compiles in the browser
   * (and for the browser REPL). Bundlers resolve npm imports themselves. Default: `'https://esm.sh/'`.
   */
  npmCdn?: string;
  /**
   * How `krasl check` type-checks: `'basic'` (default) reports what is certainly wrong, `'strict'`
   * also undeclared names, possibly-nil values and implicit conversions, `'off'` only checks syntax.
   */
  typeCheck?: 'off' | 'basic' | 'strict';
}
