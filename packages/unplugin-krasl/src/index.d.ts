import type { UnpluginInstance, UnpluginFactory } from 'unplugin';

export type FilterPattern = string | RegExp | ((id: string) => boolean) | Array<string | RegExp | ((id: string) => boolean)>;

export interface Options {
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
  /** Override the runtime module specifier entirely. */
  runtime?: string;
  /** Module providing `createElement` and `Fragment` for jsx/tsx blocks. Default: `'react'` (`'preact'` works too). */
  jsxImportSource?: string;
  /** Emit source maps that point back into the .krasl file. Default: true */
  sourceMap?: boolean;
}

export declare const unpluginFactory: UnpluginFactory<Options | undefined>;
export declare const unplugin: UnpluginInstance<Options | undefined>;
export default unplugin;
