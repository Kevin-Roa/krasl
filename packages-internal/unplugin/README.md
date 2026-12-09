# @krasl/unplugin (internal)

The shared implementation behind `@krasl/plugin-*` is a private TypeScript workspace built on unplugin. Each public bundler package inlines it at build time with `scripts/build-plugin.ts`. [unplugin](https://github.com/unjs/unplugin)

| bundler | package |
|---|---|
| Vite | `@krasl/plugin-vite` |
| Rsbuild | `@krasl/plugin-rsbuild` |
| Rspack | `@krasl/plugin-rspack` |
| Webpack | `@krasl/plugin-webpack` |
| Rollup | `@krasl/plugin-rollup` |
| Rolldown | `@krasl/plugin-rolldown` |
| esbuild | `@krasl/plugin-esbuild` |
| Farm | `@krasl/plugin-farm` |

User documentation: [Bundlers & browsers](../../apps/docs/content/bundlers.md) and [Configuration](../../apps/docs/content/configuration.md).

## What it does

- Compiles every `.krasl` module to an ES module with a source map that points back into the `.krasl` file.
- Inlines `js`, `ts`, `jsx` and `tsx` blocks, so the rest of the toolchain sees ordinary JavaScript.
- Picks the runtime from the build target. Browser builds import `@krasl/krasl/runtime/browser` and run `py`/`r`/`lua` on Pyodide, webR and wasmoon. SSR and Node builds (`ssr`, `target: 'node'`, `platform: 'node'`) import `@krasl/krasl/runtime` and use the local CPython and R.
- Loads `krasl.config.*` from the project root (unless `config: false`), merges the plugin's `languages` / `npmCdn` options over it, applies disabled languages and the TS transform at compile time, and injects runtime settings (`__k.configure(...)`, eager backends) after the runtime import. Nothing is injected for a default config.
- Embeds relative foreign files (`use lua "./physics.lua"`, `use py "./model.py"`, `use r "./fit.R"`) into the bundle and watches them in dev.
- Leaves `?raw` / `?url` imports of `.krasl` files alone, so the source text can still be loaded.

TypeScript emits the declarations from `src/options.ts`. The bundler build combines those declarations with Krasl's config types and the public adapter signature.

## Tests

```sh
npm test -w @krasl/unplugin
```

The suite bundles a polyglot program with all eight bundlers, runs each output, and checks config handling in `test/config.test.ts`.
