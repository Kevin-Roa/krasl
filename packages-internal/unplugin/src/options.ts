// Options shared by every @krasl/plugin-* package. Inlined into each plugin's dist/index.d.ts at build time
// (the import below is replaced by the contents of @krasl/krasl's dist/node/src/config-types.d.ts).
import type { KraslConfig, LanguagesConfig } from '@krasl/krasl/config';

export type FilterPattern = string | RegExp | ((id: string) => boolean) | Array<string | RegExp | ((id: string) => boolean)>;

export interface Options extends KraslConfig {
  /** Files to compile. Default: `/\.krasl$/` */
  include?: FilterPattern;
  /** Files to skip. */
  exclude?: FilterPattern;
  /**
   * Which Krasl runtime the output imports. `'browser'` runs py/r/lua on Pyodide, webR and wasmoon;
   * `'node'` uses local CPython, R and wasmoon. `'auto'` (default) follows the bundler: SSR builds,
   * `target: 'node'` and `platform: 'node'` select the Node runtime.
   */
  target?: 'auto' | 'browser' | 'node';
  /** Override the runtime module specifier entirely (the runtime part of `languages` is then not injected). */
  runtime?: string;
  /** Module providing `createElement` and `Fragment` for jsx/tsx blocks. Default: `'react'` (`'preact'` works too). */
  jsxImportSource?: string;
  /** Emit source maps that point back into the .krasl file. Default: true */
  sourceMap?: boolean;
  /**
   * Krasl config file. By default `krasl.config.{js,mjs,cjs,json}` or a `"krasl"` key in package.json is
   * searched from the project root upward (as the CLI does); a path selects a file, `false` disables it.
   * Plugin options (`languages`, `npmCdn`) are merged over the file, per language.
   */
  config?: string | false;
  /**
   * Per-language settings, e.g. `{ r: false, python: { load: 'eager', packages: ['numpy'] },
   * lua: { wasmUrl: '/glue.wasm' }, typescript: { transform: 'sucrase' } }`.
   * A disabled language is a compile error in any module that uses it.
   */
  languages?: LanguagesConfig;
}
