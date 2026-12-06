# Configuration

Krasl works without any configuration. When you want to control how the foreign languages are compiled, bundled and loaded, write one config file. The CLI, the Node API and every bundler plugin read it the same way.

## Embedded language plugins

Install the package for the format you want, then register its descriptor in a JS config or pass it to a bundler adapter. The formats are compiled when Krasl compiles the containing module.

```js
// krasl.config.js
import json from '@krasl/lang-json'

export default { languagePlugins: [json] }
```

Use `--config ./krasl.config.js` with `krasl check` and `krasl compile` to explicitly run the JS config. Bundler options replace the config file's plugin list when they specify `languagePlugins`.

With the compiler API, import `createLanguageRegistry` from `@krasl/krasl/language` and pass the registry as the `languageRegistry` option to `compile` or `compileAsync`. The synchronous Node module hook needs descriptors with synchronous transforms. The off-thread Node hook can reload descriptors from a JS config file. In the browser compiler, pass the registry to the compiler or call `configure({ languagePlugins: [json] })` before running source.

A third-party descriptor declares a unique lowercase `id`, the current `apiVersion`, and either a `transform` or a `load` function that supplies a transform. A transform receives the embedded source, source location, compiler host, and target. It can return a value, generated JavaScript with imports, or a diagnostic with an offset into the embedded source. File dependencies returned by a transform are handed to the bundler for watch mode.

An async entry point calls a descriptor's `load` function only when the source uses that language. For example, a descriptor can defer importing the MDX compiler with `load: async () => (await import('@krasl/lang-mdx')).default.transform`.

## Where the config lives

Krasl searches the **working directory and then its parent directories, up to the project root** (bundler plugins start at the bundler's project root). The project root is the first directory that has a `package.json` or a `.git` entry. It is still searched, but nothing above it is, so a config file further up the disk never applies to your project. In each directory the first match wins:

1. `krasl.config.js`
2. `krasl.config.mjs`
3. `krasl.config.cjs`
4. `krasl.config.json`
5. a `"krasl"` key in `package.json`

```js
// krasl.config.js
import { defineConfig } from '@krasl/krasl/config'

export default defineConfig({
  languages: {
    r: false,                                   // R blocks are a compile error
    python: { packages: ['numpy'], load: 'eager' },
    lua: { wasmUrl: '/wasm/glue.wasm' },
  },
})
```

```json
{
  "name": "my-app",
  "krasl": { "languages": { "r": false } }
}
```

- `defineConfig` returns its argument unchanged. It exists for editor completion and type checking. Import it from `@krasl/krasl/config`, a small module with no runtime and no module hooks. `@krasl/krasl` exports it too.
- A config module can export a function, including an async one: `export default async () => ({ ... })`. The CLI and the bundler plugins wait for async configs. The Node module hooks (`@krasl/krasl/register`) load the config synchronously, so they need a JSON file or a synchronous module without top-level `await`.
- To pick a file explicitly, use `--config <file>` (CLI), `config: './path'` (plugins), `loadConfig({ configFile })` (Node API) or `KRASL_CONFIG=<file>`. To turn discovery off, use `--no-config`, `config: false` or `KRASL_CONFIG=false`.
- To print the resolved config and the file it came from, run `krasl config`.

A JavaScript config file is code that runs when Krasl loads it, so only use config files you trust. On Linux and macOS, Krasl ignores a discovered config file (with a warning) if anyone can write to it or if it belongs to another user other than root. Files named with `--config` or `KRASL_CONFIG` always load. See [Security model](security.md#config-files).

Config files are read once per process or build. Restart the dev server after editing one.

## Options

```ts
interface KraslConfig {
  languages?: {
    python?: PythonOptions | boolean   // alias: py
    r?: ROptions | boolean
    lua?: LuaOptions | boolean
    javascript?: { enabled?: boolean } | boolean   // alias: js (js + jsx blocks, `use js`)
    typescript?: TypeScriptOptions | boolean        // alias: ts (ts + tsx blocks, `use ts`)
  }
  npmCdn?: string
  typeCheck?: 'off' | 'basic' | 'strict'
}
```

`languages.<name>: false` is shorthand for `{ enabled: false }`, and `true` is shorthand for `{}`. An unknown language name is an error.

### Options for every language

| option | default | effect |
|---|---|---|
| `enabled` | `true` | When `false`, a block, inline expression, `fn ... lang { }` body or `use <lang>` in that language is a **compile error** that points at the line, for example `app.krasl:12:9: cannot use py code: Python is disabled by the Krasl config (languages.python.enabled = false)`. The runtimes also refuse to start the language. |
| `load` | `'lazy'` | Browser bundles only, for `python`, `r` and `lua`. See [Loading strategy](#loading-strategy-browser-bundles). |

### `python`

| option | applies to | default | effect |
|---|---|---|---|
| `executable` | Node | `python3`, then `python`, then `py -3` | Python interpreter to run. `KRASL_PYTHON` overrides it. |
| `transport` | Node | `'pipe'` | Bridge transport: `'pipe'` or `'tcp'`. `KRASL_TRANSPORT` overrides it. |
| `pyodide.version` | browser | the tested version (`314.0.8`) | Load this Pyodide version from jsDelivr. |
| `pyodide.indexURL` | browser | | Self-hosted Pyodide folder. Krasl loads `<indexURL>/pyodide.mjs` and passes `indexURL` to `loadPyodide`. |
| `pyodide.url` | browser | | Full URL of `pyodide.mjs`. Overrides `version` and `indexURL`. |
| `pyodide.options` | browser | `{}` | Extra `loadPyodide()` options. |
| `packages` | browser | `[]` | Packages to install when Python starts: Pyodide's own packages first, the rest from PyPI with micropip. |
| `autoInstall` | browser | `true` | Install modules that Python code imports from PyPI when Pyodide doesn't ship them. When `false`, only Pyodide's packages and `packages` are available. |

### `r`

| option | applies to | default | effect |
|---|---|---|---|
| `rscript` | Node | `Rscript` on PATH or in a standard install folder | Path to Rscript. `KRASL_RSCRIPT` overrides it. |
| `webr.version` | browser | the tested version (`0.6.1`) | Load this webR version from webr.r-wasm.org. |
| `webr.baseUrl` | browser | | Self-hosted webR folder. Krasl loads `<baseUrl>/webr.mjs` and passes `baseUrl` to `new WebR()`. |
| `webr.url` | browser | | Full URL of `webr.mjs`. Overrides `version` and `baseUrl`. |
| `webr.options` | browser | `{}` | Extra `new WebR()` options. |
| `packages` | browser | `[]` | CRAN packages to install from the webR repository when R starts. |
| `autoInstall` | browser | `true` | Install the package named by `use r "pkg"` automatically. |

### `lua`

| option | applies to | default | effect |
|---|---|---|---|
| `wasmUrl` | browser | jsDelivr `wasmoon@1.16.0/dist/glue.wasm` | Where to fetch wasmoon's `glue.wasm`. Set it to serve the file yourself, for example offline or under a strict CSP. |

### `typescript`

| option | default | effect |
|---|---|---|
| `transform` | `'sucrase'` | How `ts` and `tsx` blocks, and JSX in `jsx` blocks, become JavaScript. `'sucrase'` strips types with sucrase. Bundles do this at build time, so sucrase never ships to the browser, and the in-browser compiler downloads it only when a program has such blocks. `'none'` or `false` makes `ts`, `tsx` and `jsx` blocks a compile error. A function `(code, { ts, jsx }) => string` uses your own stripper; it must emit JSX as `__jsx.createElement(...)` and `__jsx.Fragment`. |

```js
// krasl.config.js: use esbuild instead of sucrase
import { transformSync } from 'esbuild'

export default {
  languages: {
    typescript: {
      transform: (code, { jsx }) => transformSync(code, {
        loader: jsx ? 'tsx' : 'ts', jsxFactory: '__jsx.createElement', jsxFragment: '__jsx.Fragment',
      }).code,
    },
  },
}
```

A function transform only works in `krasl.config.js` or `.mjs` and in plugin options. JSON can't hold one.

### `npmCdn`

Default: `'https://esm.sh/'`. When Krasl compiles in the browser (the `<script type="text/krasl">` build and the playground), `use js "lodash"` imports `<npmCdn>lodash`. Bundlers resolve npm imports themselves, so this option has no effect on bundled apps.

### `typeCheck`

Default: `'basic'`. How `krasl check` type-checks: `'basic'` reports what is certainly wrong, `'strict'` adds more checks, and `'off'` checks only syntax. `--strict` and `--no-types` on the command line override it. See [Checking](types.md#checking). The VS Code extension has its own `krasl.typeCheck` setting.

## Loading strategy (browser bundles)

Each browser language backend is a separate module:

- `@krasl/krasl/runtime/browser/python`: the Pyodide bridge
- `@krasl/krasl/runtime/browser/r`: the webR bridge
- `@krasl/krasl/runtime/browser/lua`: the wasmoon bridge, with wasmoon bundled

With **`load: 'lazy'`** (the default), the runtime loads the backend with a dynamic `import()`, so the bundler puts it in its own chunk. A page fetches that chunk, plus the WebAssembly engine (Pyodide and webR from their CDNs, wasmoon from your bundle), only when the first module that uses the language runs. A page that never uses Python never downloads any Python code.

With **`load: 'eager'`**, every compiled Krasl module statically imports the backend, so it lands in your main chunk, and calls `preload()`. The engine starts downloading as soon as the first Krasl module runs, in parallel with the rest of your app. Use it when Python, R or Lua is on the critical path of your first screen. It costs the download even on pages that never use the language.

```js
// vite.config.js
import krasl from '@krasl/plugin-vite'

export default {
  plugins: [krasl({ languages: { python: { load: 'eager', packages: ['numpy'] } } })],
}
```

esbuild only creates lazy chunks with `splitting: true` and `format: 'esm'`. Without them it inlines every backend into one file of about 200 KB. Vite, Rollup, Rolldown, Webpack, Rspack, Rsbuild and Farm split automatically. The sizes are on the [Bundlers](bundlers.md#what-ends-up-in-your-bundle) page.

## Bundler plugins

Every `@krasl/plugin-*` package accepts the config options next to its own:

```js
krasl({
  // plugin options
  include, exclude, target: 'auto', runtime, jsxImportSource, sourceMap,
  // config
  config: './krasl.config.js',   // or false; default: search from the project root
  languages: { /* ... */ },
  npmCdn: 'https://esm.sh/',
})
```

Plugin options are merged over the config file, one language at a time: `languages: { python: { load: 'lazy' } }` keeps the file's other `python` settings. The plugin applies runtime settings by adding a few lines after the runtime import in each compiled module (`__k.configure({...})`, plus `provideBackend` and `preload` for eager languages). With the default config, nothing is added and the output is the same as without a config. If you set `runtime` to your own module, the plugin adds nothing.

For server bundles (`target: 'node'` or SSR), the Node settings (`executable`, `transport`, `rscript`, disabled languages) are written into the bundle. An SSR bundle doesn't read the config file at run time.

## CLI and Node API

```sh
krasl app.krasl                      # discovers krasl.config.* from the working directory upward
krasl --config strict.json app.krasl
krasl --no-config app.krasl
krasl config                         # print the resolved config and where it came from
krasl compile app.krasl --browser    # disabled languages and the TS transform apply here too
```

`--config` and `--no-config` go before the command.

`krasl version` and `krasl help` never read a config. `krasl check` and `krasl compile`, which you may run on code you haven't reviewed yet, never execute a discovered JavaScript config: if the search finds `krasl.config.js`, `.mjs` or `.cjs`, they print a warning and keep looking: `krasl.config.json`, then the `package.json` key, and only then the defaults, and `--config <file>` (or `KRASL_CONFIG`) loads any file, JavaScript included. Running, `eval`, the REPL and `krasl config` load JavaScript configs normally.

```js
import { run, runFile, loadConfig, configure, getConfig, defineConfig } from '@krasl/krasl'

await loadConfig({ cwd: '/srv/app' })   // load and activate a config (async configs work)
configure({ languages: { python: { executable: '/opt/py312/bin/python' } } })   // merge overrides
await runFile('./app.krasl')
```

- With `import '@krasl/krasl/register'` (or `node --import @krasl/krasl/register app.js`), the config is discovered from `process.cwd()` the first time a `.krasl` file is compiled.
- `compile(src, { languages })` (from `@krasl/krasl` or `@krasl/krasl/compiler`) applies a `languages` section to a single compile. The result's `langs` lists the foreign languages the module uses.
- The Node runtime (`@krasl/krasl/runtime`) has `configure({ pythonExecutable, pythonTransport, rscript, disabled })`, and also accepts `{ languages }`.

## In-browser build

The in-browser build (`@krasl/krasl/browser`, or `dist/krasl.browser.js`) is configured at run time:

```js
import { configure, run } from './krasl.browser.js'

configure({
  languages: {
    python: { pyodide: { indexURL: '/pyodide/' }, autoInstall: false },
    r: false,
    typescript: { transform: 'none' },
  },
  npmCdn: 'https://esm.sh/',
})
```

`configure()` also accepts the low-level keys directly: `pyodideUrl`, `pyodideOptions`, `pythonPackages`, `pythonAutoInstall`, `webrUrl`, `webrOptions`, `rPackages`, `rAutoInstall`, `wasmoonWasmUrl`, `esmCdn` and `disabled`.

Other exports:

- `preload(['py'])` starts an engine download early.
- `loadTsTransform()` fetches sucrase ahead of time.
- `compileAsync()` is a `compile()` that loads the TypeScript transform on demand. The synchronous `compile()` throws a clear error for `ts`, `tsx` and `jsx` code until the transform has loaded. `run`, `runUrl`, `compileToUrl` and `<script type="text/krasl">` handle this for you.

## Environment variables

| variable | effect |
|---|---|
| `KRASL_PYTHON` | Python interpreter for the Node runtime. Overrides `languages.python.executable`. |
| `KRASL_RSCRIPT` | Rscript for the Node runtime. Overrides `languages.r.rscript`. |
| `KRASL_TRANSPORT` | Python bridge transport, `pipe` (default) or `tcp`. Overrides `languages.python.transport`. |
| `KRASL_CONFIG` | Path to a config file, or `false` (also `0`, `off`, `no`, `none`) to disable discovery. |

Precedence in Node, highest first: environment variable, then `configure()`, then the config file, then the built-in defaults.
