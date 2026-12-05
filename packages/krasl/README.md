# @krasl/krasl

**Krasl is a polyglot scripting language.** It has its own syntax, and you can drop **JavaScript, TypeScript, Python, R and Lua** into it at any level: whole packages and files, single function definitions, blocks inside a function, or one prefixed line. Variables and functions cross between languages with no glue code. Every language uses its real runtime (CPython, GNU R, Lua 5.4, V8), so every package works the way it normally does. Krasl compiles to JavaScript ES modules and runs in Node.js and in the browser.

This package contains the compiler, the Node and browser runtimes and the `krasl` command.

```krasl
use py numpy as np                      # a whole Python package
let xs = [3, 1, 4, 1, 5, 9, 2, 6]

py {                                    # a Python block: sees `xs`, defines `zscore`
  import statistics
  mu, sd = statistics.mean(xs), statistics.pstdev(xs)
  def zscore(x): return (x - mu) / sd
}

fn median(v) r { median(v) }            # a Krasl function whose body is R

for x in xs {
  print("{x}: z={zscore(x):.2f}")
}
print("median from R:", median(xs), "| numpy mean:", np.mean(xs))
```

## Install

```sh
npm install -D @krasl/krasl     # then: npx krasl app.krasl
npm install -g @krasl/krasl     # or a global `krasl` command
```

Node.js 20 or newer. Python 3 and R are optional, and only needed by programs that use them. Krasl finds `python`/`python3` and `Rscript` on your PATH, or set `KRASL_PYTHON` and `KRASL_RSCRIPT`. The R host needs the `jsonlite` package and installs it on first use. Lua is built in.

## Command line

```sh
krasl app.krasl [args]                        # run a program
krasl                                         # polyglot REPL
krasl eval 'print(py`2 ** 100`)'              # run a snippet
krasl compile app.krasl -o app.mjs [--browser]  # emit a JavaScript ES module
krasl check app.krasl [--strict|--no-types]  # check syntax and types without running
krasl config                                  # print the resolved config and its file
krasl --config <file> ... | --no-config ...   # choose or skip the config file
```

## From JavaScript

```js
import '@krasl/krasl/register'                  // import .krasl files directly
import { greet } from './greet.krasl'

import { run, runFile, compile } from '@krasl/krasl'
await run('print("hello from", py`__import__("sys").version`)')
await runFile('./app.krasl')
const { code, map, langs } = compile(source, { file: 'app.krasl' })
```

Or `node --import @krasl/krasl/register app.js`.

| export | what it is |
|---|---|
| `@krasl/krasl` | `run`, `runFile`, `compile`, `parse`, `register`, `loadConfig`, `configure`, `getConfig`, `defineConfig` |
| `@krasl/krasl/register` | Node module hooks for importing `.krasl` files |
| `@krasl/krasl/compiler` | the compiler on its own |
| `@krasl/krasl/runtime` | the Node runtime that compiled modules import |
| `@krasl/krasl/runtime/browser` | the browser runtime, with lazy Python, R and Lua backends |
| `@krasl/krasl/browser` | the in-browser compiler and runtime (`run`, `compileAsync`, `configure`, `preload`, ...) |
| `@krasl/krasl/config` | `defineConfig` and helpers for `krasl.config.js`, without the runtime |
| `@krasl/krasl/types` | the type system: `checkSource`, plus the analysis and inference the language server uses |
| `@krasl/krasl/types/node` | `checkFile` and a file-system host that follows `use "./other"` imports |
| `@krasl/krasl/client` | TypeScript declarations for `.krasl` imports: add `"types": ["@krasl/krasl/client"]` to `tsconfig.json` |

## Bundlers

Use the plugin for your bundler: `@krasl/plugin-vite`, `@krasl/plugin-rollup`, `@krasl/plugin-rolldown`, `@krasl/plugin-webpack`, `@krasl/plugin-rspack`, `@krasl/plugin-rsbuild`, `@krasl/plugin-esbuild` or `@krasl/plugin-farm`.

```sh
npm install -D @krasl/plugin-vite @krasl/krasl
```

```js
// vite.config.js
import krasl from '@krasl/plugin-vite'
export default { plugins: [krasl()] }
```

Browser bundles run Python on Pyodide, R on webR and Lua on wasmoon, and each language's code is a lazy chunk that only loads when it's used.

## Browser, without a build

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@krasl/krasl/dist/krasl.browser.min.js"></script>
<script type="text/krasl">
  py> import numpy as np
  print(np.linspace(0, 1, 5))
</script>
```

`dist/krasl.browser.min.js` loads its other parts from `dist/chunks/` when a program needs them, so serve the whole `dist/` folder, or use `dist/krasl.browser.standalone.min.js` as a single file. When you call the in-browser compiler yourself, use `compileAsync()`: the synchronous `compile()` throws for `ts`, `tsx` and `jsx` code until the TypeScript transform has loaded.

## Configuration

Optional. A `krasl.config.js` (or `.mjs`, `.cjs`, `.json`, or a `"krasl"` key in `package.json`) can disable languages, choose interpreters, self-host Pyodide or webR, and preload engines. The CLI, the Node API and the bundler plugins all read it.

```js
// krasl.config.js
import { defineConfig } from '@krasl/krasl/config'
export default defineConfig({ languages: { r: false, python: { packages: ['numpy'] } } })
```

## Documentation

- [Getting started](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/getting-started.md)
- [Language reference](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/language.md)
- [Type system](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/types.md)
- [Polyglot interop](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/interop.md)
- [Bundlers & browsers](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/bundlers.md)
- [Configuration](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/configuration.md)
- [Security model](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/security.md): Krasl programs run with your full permissions, like Node, Python or R scripts. Only run code you trust.

## License

MIT
