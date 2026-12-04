# Bundlers & browsers

`unplugin-krasl` compiles `.krasl` files inside your build tool, so you import them like any other module. One package covers **Vite, Rsbuild, Rspack, Webpack, Rollup, Rolldown, esbuild and Farm**.

```sh
npm install krasl
npm install -D unplugin-krasl
```

## Setup

### Vite

```js
// vite.config.js
import { defineConfig } from 'vite'
import krasl from 'unplugin-krasl/vite'

export default defineConfig({
  plugins: [krasl()],
})
```

### Rsbuild

```js
// rsbuild.config.js
import { defineConfig } from '@rsbuild/core'
import krasl from 'unplugin-krasl/rsbuild'

export default defineConfig({
  plugins: [krasl()],
})
```

### Rspack and Webpack

```js
// rspack.config.js (webpack.config.js is the same, with 'unplugin-krasl/webpack')
import krasl from 'unplugin-krasl/rspack'

export default {
  plugins: [krasl()],
}
```

### Rollup and Rolldown

```js
// rollup.config.js
import krasl from 'unplugin-krasl/rollup'   // or 'unplugin-krasl/rolldown'

export default {
  input: 'src/main.krasl',
  plugins: [krasl()],
}
```

### esbuild

```js
import { build } from 'esbuild'
import krasl from 'unplugin-krasl/esbuild'

await build({ entryPoints: ['src/main.krasl'], bundle: true, format: 'esm', plugins: [krasl()] })
```

### Farm

```js
// farm.config.js
import krasl from 'unplugin-krasl/farm'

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
{ "compilerOptions": { "types": ["unplugin-krasl/client"] } }
```

## What happens to each language

| code | in a browser bundle | in a server (SSR / Node) bundle |
|---|---|---|
| Krasl | compiled to JavaScript | compiled to JavaScript |
| `js`, `ts`, `jsx`, `tsx` blocks | inlined into the module, so your bundler sees them | inlined |
| `py` | Pyodide, loaded from a CDN the first time it's used | your local CPython |
| `r` | webR, loaded on first use; R blocks are awaited | your local R |
| `lua` | wasmoon (bundled) | wasmoon |
| `use lua "./x.lua"`, `use py "./x.py"`, `use r "./x.R"` | the file's source is embedded in the bundle | embedded |

Relative foreign files are read at build time and shipped inside the bundle. You don't have to copy them next to the output, and the bundler watches them in dev mode.

A module that uses Python, R or Lua waits for that runtime with a top-level `await`, so the plugin sets Vite's build target to `es2022` unless you choose one yourself. Modules that only use Krasl and JS have no such wait and cost nothing extra.

## Options

```js
krasl({
  include: /\.krasl$/,        // which files to compile (string, RegExp, function or an array of them)
  exclude: undefined,
  target: 'auto',             // 'browser' | 'node' | 'auto' (SSR builds, target: 'node' and platform: 'node' pick node)
  jsxImportSource: 'react',   // where jsx blocks get createElement and Fragment ('preact' works too)
  sourceMap: true,            // source maps point back into your .krasl files
  runtime: undefined,         // override the runtime module specifier
})
```

## Plain web pages

You can skip the build step entirely. Build the browser bundle once (`npm run build` in the krasl repo, or take `krasl/dist/krasl.browser.js` from npm), then write Krasl in a script tag:

```html
<script type="module" src="krasl.browser.js"></script>
<script type="text/krasl">
  let xs = [3, 1, 4, 1, 5]
  py> import numpy as np
  print("numpy says the mean is", np.mean(xs))
</script>
```

Or compile and run at runtime:

```js
import { run, setOutput } from './krasl.browser.js'
setOutput((text, fd) => (fd === 2 ? console.error : console.log)(text))
await run('print(r> R.version.string)')
```

In the browser, npm packages named in `use js "pkg"` load from esm.sh. Python packages load through Pyodide's `micropip` when a block imports them, and R packages install from the webR repository.

### Browser limits

- R runs asynchronously, so Krasl functions that contain R blocks become `async` in browser builds.
- R code can't call back into Krasl in the browser.
- Lua modules that are compiled C extensions can't load anywhere; pure-Lua modules work.
