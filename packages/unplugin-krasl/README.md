# unplugin-krasl

Import [Krasl](../../README.md) files (`.krasl`) in **Vite, Rsbuild, Rspack, Webpack, Rollup, Rolldown, esbuild and Farm**. It's built on [unplugin](https://github.com/unjs/unplugin).

```sh
npm install krasl
npm install -D unplugin-krasl
```

| bundler | import |
|---|---|
| Vite | `import krasl from 'unplugin-krasl/vite'` |
| Rsbuild | `import krasl from 'unplugin-krasl/rsbuild'` |
| Rspack | `import krasl from 'unplugin-krasl/rspack'` |
| Webpack | `import krasl from 'unplugin-krasl/webpack'` |
| Rollup | `import krasl from 'unplugin-krasl/rollup'` |
| Rolldown | `import krasl from 'unplugin-krasl/rolldown'` |
| esbuild | `import krasl from 'unplugin-krasl/esbuild'` |
| Farm | `import krasl from 'unplugin-krasl/farm'` |

```js
// vite.config.js
import krasl from 'unplugin-krasl/vite'
export default { plugins: [krasl()] }
```

## What it does

- Compiles every `.krasl` module to an ES module with a source map that points back into the `.krasl` file.
- Inlines `js`, `ts`, `jsx` and `tsx` blocks, so the rest of your toolchain sees ordinary JavaScript.
- Picks the runtime from the build target. Browser builds run `py`/`r`/`lua` on Pyodide, webR and wasmoon. SSR and Node builds (`ssr`, `target: 'node'`, `platform: 'node'`) use your local CPython and R.
- Embeds relative foreign files (`use lua "./physics.lua"`, `use py "./model.py"`, `use r "./fit.R"`) into the bundle and watches them in dev.
- Leaves `?raw` / `?url` imports of `.krasl` files alone, so you can still load the source text.

## Options

```ts
krasl({
  include?: FilterPattern        // default /\.krasl$/
  exclude?: FilterPattern
  target?: 'auto' | 'browser' | 'node'   // default 'auto'
  jsxImportSource?: string       // default 'react' (also 'preact', ...)
  sourceMap?: boolean            // default true
  runtime?: string               // override the runtime module specifier
})
```

For TypeScript, add `"types": ["unplugin-krasl/client"]` to `tsconfig.json`.

The test suite bundles a polyglot program (Krasl + Python + Lua + JS + JSX, plus an embedded `.lua` file) with all eight bundlers and runs each output: `node --test test/unplugin.test.js`.
