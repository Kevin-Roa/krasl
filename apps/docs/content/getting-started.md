# Getting started

Krasl is a scripting language with its own syntax that lets you write **JavaScript, TypeScript, Python, R and Lua** in the same file, at whatever size suits the job: a whole package, a function, a block or a single line. It compiles to JavaScript ES modules and runs in Node.js, in the browser, and inside any bundler.

## Install

Krasl is published on npm as [`@krasl/krasl`](https://www.npmjs.com/package/@krasl/krasl). Add it to a project and run it with `npx`:

```sh
npm install -D @krasl/krasl
npx krasl version
```

Or install the `krasl` command globally with `npm install -g @krasl/krasl`. The rest of this page writes plain `krasl`.

You need Node.js 20 or newer. Python 3 and R are optional, and only matter if your programs use them:

| language | runs on | needs |
|---|---|---|
| Krasl, JS, TS, JSX | V8 | nothing |
| Lua 5.4 | wasmoon (WebAssembly, in-process) | nothing |
| Python | your CPython (Pyodide in browsers) | `python` or `python3` on PATH, or `KRASL_PYTHON` |
| R | your R (webR in browsers) | `Rscript` on PATH, or `KRASL_RSCRIPT` (the `jsonlite` package installs itself on first use) |

## Your first program

Save this as `hello.krasl`:

```krasl
let name = "world"
print("hello, {name}!")

py> import platform
print("Python", py`platform.python_version()`, "says hi too")

fn shout(s) lua { return s:upper() .. "!" }
print(shout("lua works"))
```

Run it:

```sh
krasl hello.krasl
```

## The five ways to embed a language

```krasl
use py numpy as np                          # 1. a whole package or file
fn mean(xs) r { mean(xs) }                  # 2. a function whose body is foreign
py {                                        # 3. a block (any number of lines)
  def scale(xs, k): return [x * k for x in xs]
}
lua> function inc(x) return x + 1 end       -- 4. a single line
let n = py`len([1, 2, 3])` + 1              # 5. an inline expression

print(np.arange(3), mean([1, 2, 3]), scale([1, 2], 10), inc(41), n)
```

Names flow both ways: a foreign block can read any Krasl variable it mentions, and the names it defines become Krasl variables. Functions work across every boundary, so Python can call a Krasl function that calls R that calls Lua.

## The command line

```sh
krasl app.krasl [args]                        # run a program
krasl                                         # polyglot REPL
krasl eval 'print(py`2 ** 100`)'              # run a snippet
krasl compile app.krasl -o app.mjs            # emit an ES module (add --browser for the web runtime)
krasl check app.krasl                         # check syntax and types (--strict, --no-types)
krasl config                                  # show the active krasl.config.* settings
```

In the REPL, each line keeps the variables from earlier lines, including the ones defined inside Python, R or Lua.

## Using Krasl from JavaScript

```js
import '@krasl/krasl/register'                 // teach Node to import .krasl files
const { total } = await import('./stats.krasl')

import { run, compile } from '@krasl/krasl'    // or compile and run source directly
await run('print(py`sum(range(10))`)')
```

## In a bundler or a web page

- **Vite, Rsbuild, Rspack, Webpack, Rollup, Rolldown, esbuild and Farm:** add the plugin for your bundler (`@krasl/plugin-vite`, `@krasl/plugin-webpack`, ...) and import `.krasl` files like any other module. See [Bundlers](bundlers.md).
- **A plain web page:** load `krasl.browser.js` and write `<script type="text/krasl">`. See [Bundlers & browsers](bundlers.md#plain-web-pages).
- **React:** components can be written in Krasl with `jsx { }` blocks. See [React & JSX](react.md).

## Editor and AI agents

- **VS Code:** install the [Krasl extension](https://marketplace.visualstudio.com/items?itemName=krasl.krasl-vscode) (`krasl.krasl-vscode`) for highlighting of every embedded language, live type checking, completion, hover, go to definition and an outline. See [Editor support](editor.md).
- **AI agents:** `@krasl/mcp` lets Claude Code, Cursor and other MCP clients check, type-check, run and look up Krasl. See [AI agents](ai-agents.md).

## Configuration

Nothing needs configuring. To turn languages off, pick interpreters or control how browsers load Python, R and Lua, add a `krasl.config.js`. See [Configuration](configuration.md).

## Where next

- [Language reference](language.md): syntax, types, pattern matching, classes.
- [Interop](interop.md): how values and functions cross between languages.
- [Architecture](architecture.md): how the compiler and runtimes fit together.
- [Security model](security.md): what Krasl does and doesn't protect against.
