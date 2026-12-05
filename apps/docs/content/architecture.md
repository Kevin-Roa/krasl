# Architecture & performance

## Goals

1. **Krasl is a complete language on its own.** Polyglot features add to it but are never required.
2. **Every language runs on its real implementation.** Packages work unmodified, and nothing is reimplemented or emulated.
3. **Switching languages is free of ceremony.** Code at any granularity, names shared automatically, and synchronous calls in both directions.
4. **Exchange is efficient.** Calls are cheap, large values stay where they live, and only names that are used get transferred.
5. **One language everywhere.** The same source runs in Node.js and in browsers.

## Pipeline

```
 .krasl source
     │  lexer (on-demand; switches into "foreign mode" at  py> / py { / py` )
     ▼
   parser ──► AST (Krasl nodes + opaque ForeignStmt / ForeignExpr / foreign fn bodies
     │              + a type AST for annotations, `type` / `interface` declarations and generics)
     │
     │  foreign scanners (per language: strings, comments, brackets)
     │    • find where a block ends
     │    • free identifiers      → which Krasl variables to pass in
     │    • top-level definitions → which names to hand back (filtered to the ones used)
     ▼
  code generator ──► JavaScript ES module + line-level source map
     │    • Krasl types are erased (`x as T`, `x!` and `x satisfies T` become `x`)
     │    • JS/TS blocks are inlined (TS types stripped by sucrase, or your own transform)
     │    • Python/R/Lua blocks become table entries + calls: __m.x(blockId, [inputs])
     ▼
  runtime (__k)  ── builtins, operators, formatting, module contexts
     ├─ Lua backend      wasmoon (Lua 5.4 → WASM), in-process
     ├─ Python backend   CPython host process   (Node)  |  Pyodide in-process (browser)
     └─ R backend        R host process          (Node)  |  webR, async        (browser)
```

In Node, `.krasl` files load through module hooks (`@krasl/krasl/register`), so Krasl and JS modules can import each other and stack traces map back to `.krasl` lines.

## The type system

The [type system](types.md) lives in `@krasl/krasl/types` (`packages/krasl/src/types`). It is tooling: the compiler only parses and erases types, the runtimes never import it, and `krasl check`, the language server and the MCP server all run the same checker.

```
 .krasl source
     │  analyzer.js  forgiving token-level pass (the compiler's lexer, with error recovery):
     │               scopes, declarations, references (also inside types), calls, and the
     │               conditions guarding each block (for narrowing)
     ▼
  infer.js      lazy, memoised inference per expression (the compiler's parser, one expression
     │          at a time): declared types, literal types, generics, contextual typing, narrowing
     │    ├─ typeexpr.js  resolves the type AST: names, generics, aliases, interfaces,
     │    │               keyof / typeof / T[K], conditional and mapped types, utility types
     │    ├─ relate.js    assignability (structural, with reasons), type argument inference
     │    └─ model.js     the type representation: unions, intersections, substitution, display
     ▼
  checker.js    a token pass (works on broken code) + an AST pass over the whole file
                (assignments, arguments, returns, members, operators, assertions, implements)
```

The members and signatures of JavaScript's types come from `js-globals.js`, a catalog generated from TypeScript's lib `.d.ts` files and `@types/node` by `scripts/build-js-globals.mjs`.

## The bridge protocol

Python and R hosts (`packages/krasl/src/hosts/krasl_host.py` and `krasl_host.R`) speak one small JSON protocol:

- `{"id", "op", ...}` is a request, `{"re", "ok" | "err"}` is a response, and `{"op": "out"}` is stdout forwarding (which keeps output in order).
- Operations include `exec`, `import`, `get`, `set`, `call`, `item`, `iter`/`next`, `binop`, `repr`, `tojs` and a few more.
- Either side may send requests while it is waiting for a response. That is how callbacks work: Python calls a Krasl function, which calls R, which calls Lua, and so on, to any depth, because each side serves nested requests while it waits.
- Special values: `{"$r": id, "o": owner}` references, plus encodings for NaN/Inf, big integers, bytes and typed arrays (base64 binary with a dtype), sets, maps and dates.
- Distributed GC: proxies are tracked with `FinalizationRegistry` (JS), `weakref`/`__del__` (Python) and `reg.finalizer` (R). Releases are batched and piggy-backed on the next message, and receive counts keep identity-preserving proxies correct.

**Compiled block cache.** The first time a block runs, its source is sent and compiled on the host: `ast`-rewritten in Python, parsed in R, `load`ed in Lua. After that only the block id and the input values travel.

**Function-scoped blocks** are compiled into real host-language functions, with inputs as parameters and outputs captured in a `finally` clause, so closures, `return`, `nonlocal` and similar features behave normally.

## Transports (Node)

Krasl calls into Python and R **synchronously**, so foreign functions behave like ordinary functions with no `await` noise. There are two transports:

| transport | used for | how |
|---|---|---|
| **direct pipe** | Python | Windows named pipe or POSIX FIFOs, read and written with blocking `fs` calls on the main thread. Length-prefixed frames. |
| **worker relay** | R (and Python with `KRASL_TRANSPORT=tcp`) | A worker thread owns a loopback socket to the host. The main thread blocks on `Atomics.wait` and drains messages with `receiveMessageOnPort`. |

Both handle nested callbacks re-entrantly, and host processes start lazily the first time they're used. Every connection starts with a handshake: each host gets a random per-process token through its environment and must send it first, so only the processes Krasl started can talk on the channel (see [Security model](security.md#the-language-bridge-in-nodejs)).

## Measured performance

Measured on Windows 11 with Node 26, CPython 3.14 and R 4.6 using [`packages/krasl/bench/interop.krasl`](https://github.com/Kevin-Roa/krasl/blob/main/packages/krasl/bench/interop.krasl), a tight loop calling an `x + 1` function defined in each language:

| call into | per call |
|---|---|
| Krasl / JS / TS | ~0 µs (inlined JIT code) |
| Lua (in-process WASM) | 2.9 µs |
| Python (direct pipe) | 27 µs |
| R (worker relay) | 225 µs |

Optimizations that went into these numbers:

- **Python:** moving from the socket+worker relay to a direct synchronous pipe took a call from 99 µs to 27 µs.
- **Lua:** a primitive-argument fast path that skips table marshalling took a call from 10.8 µs to 2.9 µs.
- **R:** replacing `jsonlite::toJSON` with a purpose-built serializer and capturing output with one persistent text connection took a call from 446 µs to 225 µs.
- **Bulk data:** a 100,000-element array round trip (JS → NumPy → typed array) takes ~30 ms, with packed binary for numeric arrays.
- **Fewer round trips:** module attributes that are functions, classes or submodules (like `np.mean`) are cached on the proxy, so repeated calls cost one round trip.
- **Less data:** only block outputs that are used get transferred. Values that already live in a language's namespace aren't sent back into that language.
- **Faster Krasl code:** loops over literal ranges compile to counting `for` loops, operators with literal operands compile to raw JS operators, and builtins are imported only when used.

Tips:

- Keep hot loops inside one language. One block that loops 10⁶ times is far faster than 10⁶ bridge calls.
- Pass references (DataFrames, arrays) between calls instead of converting them, and call `tojs` once at the end.
- Use typed arrays (`Float64Array`) for numeric data headed to NumPy, so it moves as packed binary.

## Browser runtime

The browser runtime is split by language, so a page only downloads the parts it uses. The core (builtins, operators, formatting, module contexts and a backend registry) is always loaded. Each language backend is a separate module (`@krasl/krasl/runtime/browser/python`, `/r` and `/lua`) behind a dynamic `import()`, fetched the first time a module that uses the language runs. The 16 KB Python/R bridge and the 34 KB embedded Python host live only in the Python chunk.

- **Python** runs on Pyodide, using the same `krasl_host.py` with an in-process transport. Calls are plain synchronous function calls, so behavior matches Node. Imported packages are preloaded with `loadPackagesFromImports`, and micropip covers anything else.
- **R** runs on webR. webR is asynchronous, so the compiler marks R blocks as awaited (`asyncLangs: ['r']`).
- **Lua** runs on wasmoon, exactly as in Node.
- **JS/TS modules** come from esm.sh in the in-browser build. `.krasl` imports are fetched, compiled and linked as blob URLs.

### What you pay for

In a bundled app (Vite with `@krasl/plugin-vite`, minified, gzipped in parentheses):

| the app uses | loaded at startup | added when that code first runs |
|---|---:|---|
| Krasl, JS, TS, JSX | 27 KB (10 KB) | nothing; types are stripped at build time, so sucrase never ships |
| Lua | 27 KB (11 KB) | 130 KB (42 KB): the Lua glue plus wasmoon |
| Python | 27 KB (11 KB) | 44 KB (13 KB) of glue, then Pyodide (about 10 MB) from its CDN |
| R | 27 KB (11 KB) | 3 KB (1.5 KB) of glue, then webR (about 20 MB) from its CDN |

Most of the 27 KB floor is the runtime core (`runtime/core.js`, about 20 KB minified). Compiled modules take builtins from one shared object, so unused builtins aren't tree-shaken yet. `load: 'eager'` moves a language's glue into the entry chunk and starts its engine at boot (see [Configuration](configuration.md#loading-strategy-browser-bundles)).

The in-browser build (`dist/krasl.browser.min.js`, for `<script type="text/krasl">` and the playground) has to include the compiler too:

| part | size | when it loads |
|---|---:|---|
| compiler + runtime core | 122 KB (39 KB) | up front |
| TypeScript/JSX transform (sucrase) | 206 KB (48 KB) | only for `ts`, `tsx` or `jsx` code |
| Python glue | 44 KB (13 KB) | on first Python use, before Pyodide |
| Lua glue + wasmoon | 15 KB + 110 KB (5 KB + 36 KB) | on first Lua use |
| R glue | 3 KB (1.5 KB) | on first R use, before webR |
| `krasl.browser.standalone.min.js` | 503 KB (142 KB) | everything in one file, for copying a single file around |

The price of laziness is one extra round trip before a Pyodide or webR download starts, which is negligible next to the engines themselves.

Engine locations, packages and the npm CDN are set in the [Krasl config](configuration.md) (`languages.python.pyodide`, `languages.r.webr`, `languages.lua.wasmUrl`, `npmCdn`) or at run time with `configure()`.

## Syntax highlighting

The VS Code extension's TextMate grammar (`packages/extension-vscode/syntaxes/krasl.tmLanguage.json`) is generated by `scripts/build-grammar.mjs` in that package, and it is the only Krasl grammar. This documentation site highlights code with Shiki running the same file, with Shiki's JavaScript regex engine and lazily loaded grammars for the embedded languages and for [tagged strings](language.md#language-tagged-strings). The editor and the site therefore always agree. See [Editor support](editor.md).

## Scope and known limitations

- Lua C modules aren't supported, because Lua runs in WebAssembly. Pure-Lua packages work.
- Plain lists and dicts cross by value. If you mutate a passed list inside Python, Krasl doesn't see the change. Return it, or pass a reference type.
- R in the browser is async-only and can't call back into Krasl.
- Types are checked by `krasl check` and the editor, never at runtime. Types declared in TypeScript files are not read yet (they are `any` in Krasl).
- Truthiness follows JavaScript (`[]` is truthy). `bool(x)` gives Python semantics.
