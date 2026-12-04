<img src="assets/icon.svg" width="64" height="64" alt="">

# Krasl

**Krasl is a polyglot scripting language.** It's a full language of its own, and you can drop **JavaScript, TypeScript, Python, R and Lua** into it at any level: whole packages and files, single function definitions, blocks inside a function, or one prefixed line. Variables and functions cross between languages with no glue code. Every language uses its real runtime, so every package works the way it normally does. Krasl runs in Node.js and in the browser.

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
- **Real runtimes.** Python runs on CPython, R on GNU R, Lua on Lua 5.4, and JS/TS on V8. NumPy, pandas, scikit-learn, ggplot2, the tidyverse, npm packages and pure-Lua rocks all work.
- **Embedding at any level:**

  | granularity | syntax |
  |---|---|
  | package / file | `use py pandas as pd`, `use r "./model.R" as model`, `use lua "./util.lua"`, `use js "lodash" as _` |
  | definition | `fn mean(xs) py { return sum(xs) / len(xs) }` |
  | block | `py { ... }`, `r { ... }`, `lua { ... }`, `js { ... }`, `ts { ... }` |
  | line | `py> import math`, `let m = r> mean(xs)` |
  | sub-expression | `` let n = py`len(data)` + 1 `` |

- **Shared names.** A foreign block reads any Krasl variable it mentions, and the names it defines become Krasl variables. Functions are first-class across every boundary: Python can call a Krasl function that calls R that calls Lua.
- **Fast exchange.** Lua and JS/TS run in-process: a JS↔Lua call takes about 3 µs, and JS/TS cost nothing because they compile inline. Python is reached over a synchronous OS pipe (about 27 µs per call) and R over a socket relay. Plain data travels by value. Large objects (data frames, models, modules) travel as references, so they never get copied. Numeric arrays move as packed binary.
- **Browser support.** The same programs run in a web page: Python on Pyodide, R on webR, Lua on wasmoon, and npm packages through esm.sh.

## Install

```sh
npm install -g krasl        # or: npx krasl, or clone this repo and `npm link`
```

Requirements: Node.js 20 or newer. Python 3 and R are optional, and you only need them if your programs use them. Krasl finds `python`/`python3` and `Rscript` automatically, or you can set `KRASL_PYTHON` and `KRASL_RSCRIPT`. The R host needs the `jsonlite` package and installs it on first use if it's missing. Lua needs nothing because it's built in.

## Use

```sh
krasl app.krasl [args]          # run a program
krasl                           # polyglot REPL
krasl eval 'print(py`2 ** 100`)'
krasl compile app.krasl -o app.mjs [--browser]   # emit a JavaScript ES module
krasl check app.krasl           # syntax check
```

From JavaScript/TypeScript:

```js
import 'krasl/register';                    // lets you import .krasl files directly
import { greet } from './greet.krasl';

import { run, runFile, compile } from 'krasl';
await run('print("hello from", py`__import__("sys").version`)');
```

In the browser (build with `npm run build`, try `npm run serve` → `/examples/browser/`):

```html
<script type="module" src="dist/krasl.browser.js"></script>
<script type="text/krasl">
  use py numpy as np
  print(np.linspace(0, 1, num=5))
</script>
```

## Documentation

- [Language reference](docs/language.md): syntax, types, control flow, classes, patterns, modules and the standard library.
- [Polyglot interop](docs/interop.md): the embedding forms, how values cross, scoping rules, errors, and per-language notes.
- [Architecture & performance](docs/architecture.md): compiler, runtime, the bridges, benchmarks, and browser internals.
- [Examples](examples/): `hello.krasl`, `data_pipeline.krasl`, `web_scrape_like.krasl`, and the [browser playground](examples/browser/index.html).

## Project layout

```
bin/krasl.js              CLI (run / repl / compile / check / eval)
src/compiler/             lexer, parser, code generator, foreign-code scanners
src/runtime/core.js       builtins, operators, formatting, module contexts
src/runtime/remote.js     generic bridge: proxies, marshalling, GC across languages
src/runtime/node/         synchronous transports (pipes / worker relay)
src/runtime/lua.js        in-process Lua 5.4 (WebAssembly)
src/runtime/browser.js    Pyodide / webR / wasmoon backends
src/hosts/                Python and R host programs serving the bridge protocol
test/                     unit + end-to-end fixture tests (npm test)
```

## License

MIT
