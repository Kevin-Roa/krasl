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
   parser ──► AST (Krasl nodes + opaque ForeignStmt / ForeignExpr / foreign fn bodies)
     │
     │  foreign scanners (per language: strings, comments, brackets)
     │    • find where a block ends
     │    • free identifiers      → which Krasl variables to pass in
     │    • top-level definitions → which names to hand back (filtered to the ones used)
     ▼
  code generator ──► JavaScript ES module + line-level source map
     │    • JS/TS blocks are inlined (TS types stripped by sucrase)
     │    • Python/R/Lua blocks become table entries + calls: __m.x(blockId, [inputs])
     ▼
  runtime (__k)  ── builtins, operators, formatting, module contexts
     ├─ Lua backend      wasmoon (Lua 5.4 → WASM), in-process
     ├─ Python backend   CPython host process   (Node)  |  Pyodide in-process (browser)
     └─ R backend        R host process          (Node)  |  webR, async        (browser)
```

In Node, `.krasl` files load through module hooks (`krasl/register`), so Krasl and JS modules can import each other and stack traces map back to `.krasl` lines.

## The bridge protocol

Python and R hosts (`src/hosts/krasl_host.py`, `src/hosts/krasl_host.R`) speak one small JSON protocol:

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

Both handle nested callbacks re-entrantly, and host processes start lazily the first time they're used.

## Measured performance

Measured on Windows 11 with Node 26, CPython 3.14 and R 4.6 using [`bench/interop.krasl`](../bench/interop.krasl), a tight loop calling an `x + 1` function defined in each language:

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

`dist/krasl.browser.js` (~490 KB minified) contains the compiler, the TypeScript stripper, the runtime and the Lua glue. The WebAssembly runtimes load from CDNs only when a program uses them.

- **Python** runs on Pyodide, using the same `krasl_host.py` with an in-process transport. Calls are plain synchronous function calls, so behavior matches Node. Imported packages are preloaded with `loadPackagesFromImports`, and micropip covers anything else.
- **R** runs on webR. webR is asynchronous, so the compiler marks R blocks as awaited (`asyncLangs: ['r']`).
- **Lua** runs on wasmoon, exactly as in Node.
- **JS/TS modules** come from esm.sh. `.krasl` imports are fetched, compiled and linked as blob URLs.

Configure CDN locations with `configure({ pyodideUrl, webrUrl, wasmoonWasmUrl, esmCdn })`.

## Scope and known limitations

- Lua C modules aren't supported, because Lua runs in WebAssembly. Pure-Lua packages work.
- Plain lists and dicts cross by value. If you mutate a passed list inside Python, Krasl doesn't see the change. Return it, or pass a reference type.
- R in the browser is async-only and can't call back into Krasl.
- Type annotations are parsed and documented but not checked.
- Truthiness follows JavaScript (`[]` is truthy). `bool(x)` gives Python semantics.
