<img src="assets/icon.svg" width="64" height="64" alt="">

# Krasl

**Krasl is a polyglot scripting language.** It's a full language of its own, and you can drop **JavaScript, TypeScript, Python, R and Lua** into it at any level: whole packages and files, single function definitions, blocks inside a function, or one prefixed line. Variables and functions cross between languages with no glue code. Every language uses its real runtime, so every package works the way it normally does. Krasl runs in Node.js and in the browser.

> This is mostly just a fun thought experiment. I don't recommend using this in an actual production environment.

```krasl
use py numpy as np                      # a whole Python package
let xs = [3, 1, 4, 1, 5, 9, 2, 6]

py {                                    # a Python block: sees `xs`, defines `zscore`
  import statistics
  mu, sd = statistics.mean(xs), statistics.pstdev(xs)
  def zscore(x): return (x - mu) / sd
}

fn median(v) r { median(v) }            # a Krasl function whose body is R

lua> function clamp(x, lo, hi) return math.max(lo, math.min(hi, x)) end   -- one Lua line (comments use Lua syntax)

for x in xs {
  print("{x}: z={zscore(x):.2f} clamped={clamp(x, 2, 5)}")   # call Python and Lua like Krasl
}
print("median from R:", median(xs), "| numpy mean:", np.mean(xs))
let top = xs |> sorted |> reversed |> .slice(0, 3)            # Krasl's own pipes
```

## Why Krasl

- **Its own language.** Clean, expression-oriented syntax: `let`/`var`, `fn`, classes, pattern `match`, pipelines `|>`, comprehensions, ranges, string interpolation with format specs, `defer`, generators, `async`/`await`, destructuring and slices.
- **Optional static types, like TypeScript.** Annotations, `type` aliases, interfaces, generics, unions and literal types, `keyof` / conditional / mapped types, and flow narrowing, checked by `krasl check` and the editor and erased at runtime. Unannotated code is inferred, and foreign values are `any`. See the [Type system](apps/docs/content/types.md).
- **Real runtimes.** Python runs on CPython, R on GNU R, Lua on Lua 5.4, and JS/TS on V8. NumPy, pandas, scikit-learn, ggplot2, the tidyverse, npm packages and pure-Lua rocks all work.
- **Embedding at any level:**

  | granularity | syntax |
  |---|---|
  | package / file | `use py pandas as pd`, `use r "./model.R" as model`, `use lua "./util.lua"`, `use js "lodash" as _` |
  | definition | `fn mean(xs) py { return sum(xs) / len(xs) }` |
  | block | `py { ... }`, `r { ... }`, `lua { ... }`, `js { ... }`, `ts { ... }`, `jsx { ... }`, `tsx { ... }` |
  | line | `py> import math`, `let m = r> mean(xs)` |
  | sub-expression | `` let n = py`len(data)` + 1 `` |

- **Shared names.** A foreign block reads any Krasl variable it mentions, and the names it defines become Krasl variables. Functions are first-class across every boundary: Python can call a Krasl function that calls R that calls Lua.
- **Fast exchange.** Lua and JS/TS run in-process: a JS↔Lua call takes about 3 µs, and JS/TS cost nothing because they compile inline. Python is reached over a synchronous OS pipe (about 27 µs per call) and R over a socket relay. Plain data travels by value. Large objects (data frames, models, modules) travel as references, so they never get copied. Numeric arrays move as packed binary.
- **Browser support.** The same programs run in a web page: Python on Pyodide, R on webR, Lua on wasmoon, and npm packages through esm.sh.

## Install

```sh
npm install -D @krasl/krasl     # then: npx krasl app.krasl
npm install -g @krasl/krasl     # or install the `krasl` command globally
```

Requirements: Node.js 20 or newer. Python 3 and R are optional, and you only need them if your programs use them. Krasl finds `python`/`python3` and `Rscript` automatically, or you can set `KRASL_PYTHON` and `KRASL_RSCRIPT`. The R host needs the `jsonlite` package and installs it on first use if it's missing. Lua needs nothing because it's built in.

## Use

```sh
krasl app.krasl [args]          # run a program
krasl                           # polyglot REPL
krasl eval 'print(py`2 ** 100`)'
krasl compile app.krasl -o app.mjs [--browser]   # emit a JavaScript ES module
krasl check app.krasl           # check syntax and types (--strict, --no-types)
krasl config                    # show the active krasl.config.* settings
```

From JavaScript/TypeScript:

```js
import '@krasl/krasl/register';             // lets you import .krasl files directly
import { greet } from './greet.krasl';

import { run, runFile, compile } from '@krasl/krasl';
await run('print("hello from", py`__import__("sys").version`)');
```

In a bundler, add the plugin for your bundler and import `.krasl` files directly. There are plugins for Vite, Rsbuild, Rspack, Webpack, Rollup, Rolldown, esbuild and Farm (`@krasl/plugin-vite`, `@krasl/plugin-webpack`, ...):

```sh
npm install -D @krasl/plugin-vite @krasl/krasl
```

```js
// vite.config.js
import krasl from '@krasl/plugin-vite'
export default { plugins: [krasl()] }
```

A browser bundle only downloads the languages a page uses: the runtime core is about 27 KB minified (10 KB gzipped), and the Python, R and Lua glue are lazy chunks, fetched with their WebAssembly engines on first use. Per-language settings (turn a language off, self-host Pyodide, preload an engine) go in a [`krasl.config.js`](apps/docs/content/configuration.md).

React components can be written in Krasl, with markup in `jsx { }` blocks:

```krasl
use js "react" {useState}
export fn Counter() {
  let [n, setN] = useState(0)
  jsx { <button onClick={() => setN(n + 1)}>clicked {n} times</button> }
}
```

In a plain web page, with no build step:

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@krasl/krasl/dist/krasl.browser.min.js"></script>
<script type="text/krasl">
  use py numpy as np
  print(np.linspace(0, 1, num=5))
</script>
```

`krasl.browser.min.js` (122 KB, 39 KB gzipped) loads the TypeScript transform and each language's glue from `dist/chunks/` when needed, so serve the whole `dist/` folder, or copy the single-file `krasl.browser.standalone.min.js`. In this repository, `npm run build` and then `npm run serve -w @krasl/krasl` serve the example at `/examples/browser/`.

## Editor and AI agents

- **VS Code:** the Krasl extension (`krasl.krasl-vscode`) highlights every embedded language and has a language server with type checking, completion, hover, go to definition, outline and signature help. See [Editor support](apps/docs/content/editor.md).
- **AI agents:** [`@krasl/mcp`](packages/mcp) is an MCP server that lets agents check, compile and run Krasl and search the docs: `claude mcp add krasl -- npx -y @krasl/mcp`. See [AI agents](apps/docs/content/ai-agents.md).

## Documentation

The documentation site lives in [`apps/docs`](apps/docs). It's a React app written entirely in Krasl and built with Vite and `@krasl/plugin-vite`, and it has a live playground. Run it with `npm run docs:dev`, or build it with `npm run docs:build`. The pages are Markdown files in [`apps/docs/content`](apps/docs/content):

- [Getting started](apps/docs/content/getting-started.md): install, a first program, the CLI.
- [Language reference](apps/docs/content/language.md): syntax, types, control flow, classes, patterns, modules and the standard library.
- [Type system](apps/docs/content/types.md): annotations, `type` and `interface`, generics, type operators, narrowing and `krasl check`.
- [Polyglot interop](apps/docs/content/interop.md): the embedding forms, how values cross, scoping rules, errors, and per-language notes.
- [React & JSX](apps/docs/content/react.md): components written in Krasl, server rendering.
- [Bundlers & browsers](apps/docs/content/bundlers.md): the `@krasl/plugin-*` packages, bundle sizes, and plain `<script>` tags.
- [Configuration](apps/docs/content/configuration.md): `krasl.config.js`, per-language options, browser loading, environment variables.
- [Editor support](apps/docs/content/editor.md): the VS Code extension and its language server.
- [AI agents (MCP)](apps/docs/content/ai-agents.md): the `@krasl/mcp` server.
- [Architecture & performance](apps/docs/content/architecture.md): compiler, runtime, the bridges, benchmarks, and browser internals.
- [Security model](apps/docs/content/security.md): what Krasl does and doesn't protect against.

## Examples

| file | what it does |
|---|---|
| [polyglot_lisp.krasl](examples/polyglot_lisp.krasl) | a Lisp interpreter in Krasl whose standard library is Python, R, Lua and JS (`(py:math.factorial 20)`) |
| [mandelbrot_race.krasl](examples/mandelbrot_race.krasl) | the same fractal in Krasl, Lua and NumPy, timed and checked for agreement |
| [game_of_life.krasl](examples/game_of_life.krasl) | Lua steps the board, Krasl draws it with half-blocks, R summarises the population |
| [markov_haiku.krasl](examples/markov_haiku.krasl) | Python learns a Markov chain, Lua counts syllables, Krasl writes 5-7-5 poems |
| [dice_lab.krasl](examples/dice_lab.krasl) | Lua rolls a million dice, R's chi-squared test catches the loaded ones |
| [maze.krasl](examples/maze.krasl) | Lua carves a maze, Krasl solves it with BFS, Python's A* double-checks |
| [callback_inception.krasl](examples/callback_inception.krasl) | one call dives Krasl → Python → R → Lua → JS → Krasl and back |
| [jsx_ssr.krasl](examples/jsx_ssr.krasl) | Python stats + R trend + JSX, rendered to an HTML report with react-dom/server |
| [polyglot_plots.krasl](examples/polyglot_plots.krasl) | Lua simulates an experiment, matplotlib and R base graphics chart it as SVG, Krasl previews it in the terminal and writes an HTML report |
| [data_pipeline.krasl](examples/data_pipeline.krasl), [hello.krasl](examples/hello.krasl), [web_scrape_like.krasl](examples/web_scrape_like.krasl) | the basics |

## Project layout

An npm-workspaces monorepo. Published packages live under the `@krasl` scope.

| path | package | published | what it is |
|---|---|---|---|
| [`packages/krasl`](packages/krasl) | `@krasl/krasl` | npm | the language: compiler, Node and browser runtimes, Python/R hosts, the `krasl` CLI |
| [`packages/plugin-vite`](packages/plugin-vite), [`-rollup`](packages/plugin-rollup), [`-rolldown`](packages/plugin-rolldown), [`-webpack`](packages/plugin-webpack), [`-rspack`](packages/plugin-rspack), [`-rsbuild`](packages/plugin-rsbuild), [`-esbuild`](packages/plugin-esbuild), [`-farm`](packages/plugin-farm) | `@krasl/plugin-*` | npm | one bundler plugin per bundler |
| [`packages/mcp`](packages/mcp) | `@krasl/mcp` | npm | Model Context Protocol server for AI agents |
| [`packages/extension-vscode`](packages/extension-vscode) | `@krasl/extension-vscode` | VS Code Marketplace and Open VSX as `krasl.krasl-vscode` | grammar and language server |
| [`packages-internal/unplugin`](packages-internal/unplugin) | `@krasl/unplugin` | no, inlined into each plugin | the shared plugin implementation |
| [`apps/docs`](apps/docs) | `@krasl/docs` | no | the documentation site and playground, written in Krasl |
| [`examples`](examples) | | | example programs, all run by the tests |

Inside `packages/krasl`:

```
bin/krasl.ts              CLI (run / repl / compile / check / eval / config)
src/compiler/             lexer, parser, code generator, foreign-code scanners
src/config/               krasl.config.* discovery and normalization
src/runtime/core.ts       builtins, operators, formatting, module contexts
src/runtime/remote.ts     generic bridge: proxies, marshalling, GC across languages
src/runtime/node/         synchronous transports (pipes / worker relay)
src/runtime/lua.ts        in-process Lua 5.4 (WebAssembly)
src/runtime/browser.ts    browser runtime core; backends in src/runtime/browser/ load lazily
src/hosts/                Python and R host programs serving the bridge protocol
test/                     unit, fixture and example tests
```

The root npm scripts use Turborepo to run workspace tasks. Use `npm run build` to build the packages, `npm test` to run workspace tests, `npm run typecheck` to check types, and `npm run docs:dev` or `npm run docs:build` for the site. Use `npm run changeset` to record a release note.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and the release process. Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
