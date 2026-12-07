# Polyglot interop

Krasl treats JavaScript, TypeScript, Python, R and Lua as dialects you can switch into at any point. This page covers how to embed them, how names and values cross, and what to expect from each language.

## Embedding forms

| form | statement position | expression position |
|---|---|---|
| **line** `lang> code` | runs the line | evaluates the line as an expression |
| **block** `lang { code }` | runs the block | evaluates to the block's last expression |
| **inline** `` lang`code` `` | — | evaluates the expression (it can sit anywhere inside a larger expression) |
| **function body** `fn f(a, b) lang { code }` | defines a Krasl function implemented in `lang` | — |
| **module** `use lang spec ...` | imports a package or file | — |

The language tags are `py` (or `python`), `r`, `lua`, `js` (or `javascript`), `ts` (or `typescript`), and `jsx`/`tsx` for JavaScript or TypeScript with JSX markup (see [React & JSX](react.md)).

```krasl
py> import math                       # line, statement
let root = py> math.sqrt(2)           # line, expression
let n = py`len(items)` * 2            # inline, part of a larger expression
r {                                   # block, statement
  fit <- lm(y ~ x)
}
let coefs = r { coef(fit) }           # block, expression (last value)
fn norm(v) py { import numpy as np; return float(np.linalg.norm(v)) }
```

### Rules for line code

- A line runs to the end of the line. It also stops at a closing bracket that has no partner on that line, so `print(py> np.mean(xs))` and `if ok { r> plot(x) }` work.
- When brackets are left open, the line continues onto the next lines, just as it would in that language.
- In Python, a line that ends with `:` absorbs the indented lines that follow it:
  ```krasl
  py> for i in range(3):
          print(i)
  ```
- Comments inside foreign code use that language's comment syntax (`--` in Lua, `#` in Python and R, `//` in JS).

### Rules for blocks

- A block ends at the `}` that matches its opening `{`. The matching understands each language's strings, comments, f-strings, template literals, Lua long brackets and R raw strings, so braces inside those don't confuse it.
- Common indentation is removed, so Python blocks can be indented to match the surrounding Krasl code.
- After `if`, `elif`, `while`, `for ... in` and `match`, an identifier followed by `{` is read as a condition and not as a foreign block. That's why `if r { }` still tests a variable named `r`. To put a foreign block in a condition, wrap it in parentheses: `if (py { ok() }) { }`.

## Sharing names

**Going in.** A foreign block automatically receives every Krasl variable it mentions:

```krasl
let threshold = 0.5
let scores = [0.2, 0.7, 0.9]
let high = py> [s for s in scores if s > threshold]     # scores and threshold go in
```

**Coming out.** Names a block defines at its top level (assignments, `def`, `class`, `import`, `local`, `function`, `<-`) become Krasl variables. Only the names your program actually uses are transferred back, so temporary values cost nothing.

```krasl
py {
  import numpy as np
  data = np.random.default_rng(1).normal(size=1000)
  mu = float(data.mean())
}
print(mu)            # a Krasl number
print(data.std())    # `data` stays a NumPy array (a reference); its methods work from Krasl
```

**Updating Krasl variables.** A foreign block can reassign a Krasl variable declared with `var`. Assigning to a `let` binding is a compile error.

**Each language keeps a namespace per Krasl module.** Top-level Python, R and Lua code in one `.krasl` file shares one namespace per language. A value defined in one `py { }` block is visible in the next, even when Krasl never mentions it, and it isn't copied again on the way in. Blocks inside Krasl functions get their own local scope, which works like a real function in that language: closures work, and Python's `return` / R's `return()` work in function bodies.

**JS and TS share the Krasl scope directly** because they are compiled inline, so `js> const k = 1` declares a Krasl-visible `k` at zero cost.

## How values cross

JS and TS are compiled inline into the same JavaScript as the Krasl around them, so nothing crosses a boundary: they see the very same objects, by reference, with no copying and no proxies. For Python, R and Lua, plain data is copied by value and everything else travels as a **live reference** that behaves like a native object in the receiving language.

| Krasl | JS / TS | Python | R | Lua |
|---|---|---|---|---|
| `nil` | `null` (`undefined` also reads as `nil`) | `None` | `NULL` / `NA` | `nil` |
| bool, number, string | `boolean`, `number`, `string` | bool, int/float, str | length-1 logical / double / character | boolean, number, string |
| big int `10n` | `bigint` | `int` | double | number |
| list | the same `Array` (mutations are shared) | `list` (tuples come back as lists) | atomic vector if homogeneous, otherwise list | sequence table |
| dict | the same plain object | `dict` | named list | table |
| `Set` / `Map` | the same `Set` / `Map` | `set` / `dict` | vector / named list | table |
| typed array (`Float64Array`, ...) | the same typed array | `numpy.ndarray` (packed binary transfer) | numeric vector | table |
| `Uint8Array` | the same `Uint8Array` | `bytes` | raw vector | string |
| `Date` | the same `Date` | `datetime` | `POSIXct` | — |
| function / class / object | the same function / class / object | callable proxy (`JsRef`) | function / environment proxy | function / userdata proxy |

In the other direction:

- **JS / TS** values need no conversion: whatever a `js` or `ts` block produces is already a Krasl value. Python, R and Lua references handed to JS are the same proxies Krasl itself uses.
- **Python** objects that aren't plain data come back as references: modules, class instances, NumPy arrays, pandas DataFrames, generators. NumPy scalars become numbers.
- **R** values with classes (data frames, factors, models), matrices, environments and functions come back as references. Length-1 vectors become scalars, longer vectors become lists, and named vectors and lists become dicts.
- **Lua** plain tables are copied. Tables with metatables (objects) and module tables stay references, and their methods are bound so `obj.method(x)` acts like Lua's `obj:method(x)`.

### Types across the boundary

Krasl uses available native annotations to check values entering or leaving Krasl code. A Python record can flow into TypeScript when its fields match, and an annotated native function can be passed as a typed callback to another language.

```krasl
py {
  from typing import TypedDict

  class Score(TypedDict):
      name: str
      points: int

  def load() -> Score:
      return {"name": "Ada", "points": 12}
}
ts {
  interface Result { name: string; points: number }
  function format(result: Result): string {
    return result.name + ": " + result.points
  }
}
let result: Score = load()
let line = lua> format(result)
```

Here the Python return type is also a Krasl type, the fields satisfy the TypeScript interface, and the Lua call carries the `str` return type back into Krasl. The bridges still perform their usual conversions when the program runs. See [Types from other languages](types.md#types-from-other-languages) for supported declarations and how to type a dynamic library.

### Working with references

```krasl
use py pandas as pd
let df = pd.DataFrame({a: [1, 2, 3], b: [4, 5, 6]})
print(df)                      # printed by pandas
print(df["a"].sum())           # indexing uses __getitem__
print(df.shape, len(df))       # attributes, len()
for col in df.columns { }      # iteration
let total = df["a"] + df["b"]  # operators run in pandas
let rows = tojs(df)            # deep conversion: a list of dicts
df.to_csv("out.csv", index=false)   # named arguments become Python keyword arguments
```

- Calls with named arguments (`f(x, axis=0)`) pass them as keyword arguments in Python, named arguments in R, or a trailing options table in Lua.
- `tojs(x)` deep-converts foreign data into plain Krasl lists and dicts. NumPy 1-D numeric arrays become typed arrays, and DataFrames become lists of records.
- References are garbage-collected across languages: when the last Krasl reference goes away, the foreign object is released, and the same holds in reverse.
- Identity is preserved: the same Python object always maps to the same Krasl proxy.

### Functions everywhere

Any function can go to any language and be called there, and nesting can go as deep as you like:

```krasl
fn score(x) => x * 2                       # Krasl
py { result = list(map(score, [1, 2, 3])) }   # Python calls Krasl
lua { function twice(f, x) return f(f(x)) end }
print(twice(score, 5))                     # Lua calls Krasl
r { apply_r <- function(f) f(10) }
print(apply_r(py`lambda v: v + 1`))        # R calls Python, routed through Krasl
```

## Errors across languages

Errors keep their identity:

```krasl
try {
  py> {}["missing"]
} catch e {
  e.lang        # "py"
  e.type        # "KeyError"
  e.message     # "KeyError: 'missing'"
  e.traceback   # the Python traceback, with line numbers in your .krasl file
}
```

Line numbers inside foreign blocks map back to the `.krasl` file for Python, Lua and R. JavaScript stack traces use source maps.

## Per-language notes

### Python

- In Node.js, Python runs as a real CPython process. Every pip package works, along with virtualenvs and conda environments (point `KRASL_PYTHON` at the interpreter).
- The `.krasl` file's directory is put on `sys.path`, so `import helpers` finds `helpers.py` next to it.
- In the browser, Python runs on Pyodide. Packages you import are loaded automatically, either from the Pyodide distribution (numpy, pandas, scipy, scikit-learn, ...) or from PyPI through micropip.

### R

- In Node.js, R runs as a real R process (`Rscript`). Every CRAN package works. `use r pkg` attaches the package (like `library`) and also returns its namespace.
- R names that contain dots work as attribute chains: `use r utils` then `utils.read.csv("f.csv")`. Block outputs with dots are renamed with underscores (`my.data` becomes `my_data`).
- Indexing an R value from Krasl is 0-based (`v[0]` is R's `v[1]`), like everything else in Krasl.
- In the browser, R runs on webR, and CRAN packages install from the webR repository. Because webR is asynchronous, R blocks are awaited automatically there, and Krasl functions that contain R blocks become async. Calls from R back into Krasl aren't supported in the browser.

### Lua

- Lua 5.4 runs in-process through WebAssembly, the same way in Node and in the browser, with very cheap calls.
- `use lua "name"` loads pure-Lua modules from `package.path`, which includes the program directory and `./lua_modules` (a LuaRocks `--tree lua_modules` layout). Lua C modules aren't supported.
- `print` and `io.write` go to Krasl's output stream.
- Multiple return values: Krasl receives the first one. Return a table to pass several.

### JavaScript / TypeScript

- JS and TS are compiled inline. TypeScript types are removed at compile time (sucrase), and there's no runtime cost or bridge.
- `use js "pkg"` uses Node's normal module resolution (`node_modules`). In the browser, bare package names load from esm.sh.
- A JS/TS block used as an expression is either a single expression or needs an explicit `return`.
