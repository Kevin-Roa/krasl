# Bundlers & browsers

The `@krasl/plugin-*` packages compile `.krasl` files inside your build tool, so you import them like any other module. There is one package per bundler: **Vite, Rsbuild, Rspack, Webpack, Rollup, Rolldown, esbuild and Farm**. They share one implementation and are released together with the same version number.

| bundler | package |
|---|---|
| Vite | [`@krasl/plugin-vite`](https://www.npmjs.com/package/@krasl/plugin-vite) |
| Rsbuild | [`@krasl/plugin-rsbuild`](https://www.npmjs.com/package/@krasl/plugin-rsbuild) |
| Rspack | [`@krasl/plugin-rspack`](https://www.npmjs.com/package/@krasl/plugin-rspack) |
| Webpack | [`@krasl/plugin-webpack`](https://www.npmjs.com/package/@krasl/plugin-webpack) |
| Rollup | [`@krasl/plugin-rollup`](https://www.npmjs.com/package/@krasl/plugin-rollup) |
| Rolldown | [`@krasl/plugin-rolldown`](https://www.npmjs.com/package/@krasl/plugin-rolldown) |
| esbuild | [`@krasl/plugin-esbuild`](https://www.npmjs.com/package/@krasl/plugin-esbuild) |
| Farm | [`@krasl/plugin-farm`](https://www.npmjs.com/package/@krasl/plugin-farm) |

Install the plugin for your bundler together with the language package, [`@krasl/krasl`](https://www.npmjs.com/package/@krasl/krasl), which provides the compiler and runtimes:

```sh
npm install -D @krasl/plugin-vite @krasl/krasl
```

Each plugin's default export is the plugin factory.

## Setup

### Vite

```js
// vite.config.js
import { defineConfig } from 'vite'
import krasl from '@krasl/plugin-vite'

export default defineConfig({
  plugins: [krasl()],
})
```

### Rsbuild

```js
// rsbuild.config.js
import { defineConfig } from '@rsbuild/core'
import krasl from '@krasl/plugin-rsbuild'

export default defineConfig({
  plugins: [krasl()],
})
```

### Rspack and Webpack

```js
// rspack.config.js (webpack.config.js is the same, with '@krasl/plugin-webpack')
import krasl from '@krasl/plugin-rspack'

export default {
  plugins: [krasl()],
}
```

### Rollup and Rolldown

```js
// rollup.config.js
import krasl from '@krasl/plugin-rollup'   // or '@krasl/plugin-rolldown'

export default {
  input: 'src/main.krasl',
  output: { dir: 'dist', format: 'es' },
  plugins: [krasl()],
}
```

### esbuild

```js
import { build } from 'esbuild'
import krasl from '@krasl/plugin-esbuild'

await build({
  entryPoints: ['src/main.krasl'],
  bundle: true,
  format: 'esm',
  splitting: true,     // needed for lazy language chunks (see below)
  outdir: 'dist',
  plugins: [krasl()],
})
```

### Farm

```js
// farm.config.js
import krasl from '@krasl/plugin-farm'

export default { plugins: [krasl()] }
```

## Importing Krasl

```krasl
# src/stats.krasl
export fn summary(xs) {
  let total = sum(xs)
  {total, mean: total / len(xs), sd: py`__import__("statistics").pstdev(xs)`}
}
```

```js
// src/main.js
import { summary } from './stats.krasl'
console.log(summary([2, 4, 4, 4, 5, 5, 7, 9]))
```

Krasl modules import JavaScript, other Krasl files and npm packages with `use`, and the bundler resolves them as usual:

```krasl
use js "react" {useState}
use "./theme" {colors}            # ./theme.krasl
use js "./legacy.js" as legacy
```

For TypeScript projects, add the module declaration so `.krasl` imports type-check:

```json
{ "compilerOptions": { "types": ["@krasl/krasl/client"] } }
```

## What happens to each language

| code | in a browser bundle | in a server (SSR / Node) bundle |
|---|---|---|
| Krasl | compiled to JavaScript | compiled to JavaScript |
| `js`, `ts`, `jsx`, `tsx` blocks | inlined into the module (types stripped at build time), so your bundler sees them | inlined |
| `py` | Pyodide, loaded from a CDN the first time it's used | your local CPython |
| `r` | webR, loaded on first use; R blocks are awaited | your local R |
| `lua` | wasmoon, in a lazy chunk of your bundle | wasmoon |
| `use lua "./x.lua"`, `use py "./x.py"`, `use r "./x.R"` | the file's source is embedded in the bundle | embedded |

Relative foreign files are read at build time and shipped inside the bundle. You don't have to copy them next to the output, and the bundler watches them in dev mode.

A module that uses Python, R or Lua waits for that runtime with a top-level `await`, so the plugin sets Vite's build target to `es2022` unless you choose one yourself. Modules that only use Krasl and JS have no such wait and cost nothing extra.

## What ends up in your bundle

You only pay for the languages a page uses. The runtime core is always there. Each language's glue code is a separate chunk that the browser fetches the first time a module using that language runs, together with the language's engine. The TypeScript transform (sucrase) never reaches a bundle, because bundles strip types at build time.

Measured with Vite and `@krasl/plugin-vite` on small sample apps (minified bytes, gzipped in parentheses):

| app uses | JS loaded at startup | JS fetched once the code runs |
|---|---:|---:|
| only Krasl, JS or TS | 27 KB (10 KB) | 27 KB (10 KB) |
| Lua | 27 KB (11 KB) | 157 KB (53 KB), wasmoon included |
| Python | 27 KB (11 KB) | 71 KB (24 KB), plus Pyodide from its CDN |
| R | 27 KB (11 KB) | 30 KB (12 KB), plus webR from its CDN |

Pyodide (about 10 MB) and webR (about 20 MB) are downloaded from their CDNs, or from your own server, and never bundled.

- **Vite, Rollup, Rolldown, Webpack, Rspack, Rsbuild and Farm** split the lazy chunks automatically.
- **esbuild** only creates chunks with `splitting: true` and `format: 'esm'`. Without them, every backend is inlined into one file of about 200 KB.
- **`load: 'eager'`** (per language) moves that language's glue into your main chunk and starts downloading its engine as soon as the app boots. Use it when Python, R or Lua is on the critical path of your first screen. See [Configuration](configuration.md#loading-strategy-browser-bundles).
- **Disabled languages** (`languages: { r: false }`) are compile errors, so they can't sneak into a bundle.

## Options

```js
krasl({
  include: /\.krasl$/,        // which files to compile (string, RegExp, function or an array of them)
  exclude: undefined,
  target: 'auto',             // 'browser' | 'node' | 'auto' (SSR builds, target: 'node' and platform: 'node' pick node)
  jsxImportSource: 'react',   // where jsx blocks get createElement and Fragment ('preact' works too)
  sourceMap: true,            // source maps point back into your .krasl files
  runtime: undefined,         // override the runtime module specifier

  // Krasl config (see the Configuration page)
  config: undefined,          // path to a krasl.config.* file, or false to skip the file
  languages: {},              // per-language settings, merged over the config file
  npmCdn: undefined,          // only for the in-browser compiler; bundlers resolve npm imports themselves
})
```

By default the plugin reads `krasl.config.{js,mjs,cjs,json}` or the `"krasl"` key of `package.json`, starting from the bundler's project root, just like the CLI. The plugin's `languages` option is merged over the file one language at a time, so `languages: { python: { load: 'eager' } }` keeps the file's other `python` settings:

```js
// vite.config.js
import krasl from '@krasl/plugin-vite'

export default {
  plugins: [krasl({
    languages: {
      r: false,                                          // R is a compile error in this app
      python: { load: 'eager', packages: ['numpy'] },    // start Pyodide at boot, preinstall numpy
      lua: { wasmUrl: '/wasm/glue.wasm' },               // self-host wasmoon's WebAssembly
    },
  })],
}
```

With the default config, the compiled output is unchanged. When you set runtime options, the plugin adds a `__k.configure({...})` call after the runtime import in each module, plus the eager imports for `load: 'eager'` languages. A custom `runtime` module gets nothing added. Server bundles get the Node settings (`executable`, `transport`, `rscript`, disabled languages) written in, so they don't read the config file at run time. Restart the dev server after you edit the config file.

Every option is described on the [Configuration](configuration.md) page.

## Plain web pages

You can skip the build step entirely. The `@krasl/krasl` package ships an in-browser build in `dist/`: the compiler and runtime in `krasl.browser.js` (or `krasl.browser.min.js`), which loads the rest from `dist/chunks/` when a program needs it. Serve the whole `dist/` folder (jsDelivr and unpkg already do), or, to copy a single file around, use `krasl.browser.standalone.min.js`, which contains everything.

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@krasl/krasl/dist/krasl.browser.min.js"></script>
<script type="text/krasl">
  let xs = [3, 1, 4, 1, 5]
  py> import numpy as np
  print("numpy says the mean is", np.mean(xs))
</script>
```

Pin an exact version in that URL for production (`@krasl/krasl@0.1.0`). In the repository, `npm run build -w @krasl/krasl` builds `dist/` and `npm run serve -w @krasl/krasl` serves the example at `/examples/browser/`.

| file | what it is |
|---|---|
| `krasl.browser.js`, `krasl.browser.min.js` | compiler and runtime, about 122 KB minified (39 KB gzipped) with its shared chunks |
| `chunks/*` | loaded on demand: the TypeScript/JSX transform (206 KB, only for `ts`, `tsx` and `jsx` code), the Python glue (44 KB), the Lua glue and wasmoon (15 KB + 110 KB), the R glue (3 KB) |
| `krasl.browser.standalone.min.js` | everything in one file (about 500 KB) |

Or compile and run at runtime:

```js
import { run, setOutput } from './krasl.browser.js'
setOutput((text, fd) => (fd === 2 ? console.error : console.log)(text))
await run('print(r> R.version.string)')
```

`run`, `runUrl`, `compileToUrl` and `<script type="text/krasl">` load the TypeScript transform when they need it. If you call the compiler yourself, use `compileAsync()`. The synchronous `compile()` throws for `ts`, `tsx` and `jsx` code until the transform has been loaded, for example with `await loadTsTransform()`. `preload(['py'])` starts downloading an engine early, and `configure({...})` takes the same `languages` and `npmCdn` settings as a config file (see [Configuration](configuration.md#in-browser-build)).

In the browser, npm packages named in `use js "pkg"` load from esm.sh (change it with `npmCdn`). Python packages load through Pyodide's `micropip` when a block imports them, and R packages install from the webR repository.

### Browser limits

- R runs asynchronously, so Krasl functions that contain R blocks become `async` in browser builds.
- R code can't call back into Krasl in the browser.
- Lua modules that are compiled C extensions can't load anywhere; pure-Lua modules work.
