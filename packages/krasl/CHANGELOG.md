# @krasl/krasl

## 0.3.0

### Minor Changes

- [#6](https://github.com/Kevin-Roa/krasl/pull/6) [`456f03b`](https://github.com/Kevin-Roa/krasl/commit/456f03b6ef398b3e6592a97eda35c9baee41ee46) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Discover workspace language plugins in VS Code, refresh registrations on config changes, and support plugin diagnostics, snippets, hovers, and request forwarding for embedded formats. Plugin descriptors can specify an editor language mode and file extension.

- [#6](https://github.com/Kevin-Roa/krasl/pull/6) [`8926751`](https://github.com/Kevin-Roa/krasl/commit/8926751a4874f77b4f3d4ce944bdaa9a34dd6f22) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Add a language plugin API and optional packages for embedded stylesheets, markup, data, and documents. Move JSX and TSX support into their own packages while preserving the standard compiler defaults.

- [#3](https://github.com/Kevin-Roa/krasl/pull/3) [`8317ca7`](https://github.com/Kevin-Roa/krasl/commit/8317ca79ea77024438a6b08c815342edfd94bce8) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - A TypeScript-style type system, in the new `@krasl/krasl/types` (and `@krasl/krasl/types/node`) entry points. `type` aliases, `interface` declarations, generics (`fn first[T](xs: list[T]) -> T?`, `class Box[T]`, constraints and defaults), literal, union, intersection, tuple, object and function types, `keyof` / `typeof` / indexed access, conditional types with `infer`, mapped types, utility types (`Partial`, `Pick`, `Omit`, `Record`, `ReturnType`, ...), `implements`, and the expressions `x as T`, `x as const`, `x satisfies T` and `x!` are new syntax. The compiler erases all of it. Annotations are now checked, with flow narrowing (nil checks, `is`, discriminants, early returns). Types are imported with `use "./x" { type Point }`.
  
  `krasl check` now type-checks too (`--strict`, `--no-types`, or the new `typeCheck` config option) and exits with code 1 on type errors. Breaking: brackets after a base class are its type arguments (`class IntBox extends Box[int]`), so indexing a value there needs parentheses: `extends (bases[0])`.

### Patch Changes

- Updated dependencies [[`8926751`](https://github.com/Kevin-Roa/krasl/commit/8926751a4874f77b4f3d4ce944bdaa9a34dd6f22)]:
  - @krasl/lang-jsx@0.1.1
  - @krasl/lang-tsx@0.1.1

## 0.2.1

### Patch Changes

- [`168df25`](https://github.com/Kevin-Roa/krasl/commit/168df25f76c7c35f6a913cb1014598d1c9c6fd1f) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Fix `--config` / `--no-config` (and `configure()`) being ignored when running `.krasl` files on Node.js versions without `module.registerHooks` (Node 20 and Node 22 before 22.15). The module hooks run on a separate thread there, and now receive the active config instead of discovering their own.

## 0.2.0

### Minor Changes

- [`de68401`](https://github.com/Kevin-Roa/krasl/commit/de684018cd04aa4221529869bc87fa0f7325fc77) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Krasl is now a monorepo published under the `@krasl` npm scope.
  
  - The language, compiler, runtimes and CLI are published as **`@krasl/krasl`** (previously `krasl`). The `krasl` command is unchanged. Update imports from `krasl`, `krasl/register`, `krasl/browser`, ... to `@krasl/krasl`, `@krasl/krasl/register`, `@krasl/krasl/browser`, ...
  - The bundler integration `unplugin-krasl` is replaced by one package per bundler: `@krasl/plugin-vite`, `@krasl/plugin-rollup`, `@krasl/plugin-rolldown`, `@krasl/plugin-webpack`, `@krasl/plugin-rspack`, `@krasl/plugin-rsbuild`, `@krasl/plugin-esbuild` and `@krasl/plugin-farm`. Replace `import krasl from 'unplugin-krasl/vite'` with `import krasl from '@krasl/plugin-vite'` (and likewise for the other bundlers). The plugins are released together and always share a version number.
  - New: `@krasl/mcp`, a Model Context Protocol server that lets AI agents run, check and compile Krasl programs and read the Krasl docs.
  - The VS Code extension lives in the monorepo as `@krasl/extension-vscode` and is published to the VS Code Marketplace and Open VSX as `krasl.krasl-vscode`.

### Patch Changes

- [`233b336`](https://github.com/Kevin-Roa/krasl/commit/233b33652f23c81e58e68686d0113d1fcd7d7d18) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - A `#` inside a Python string literal is no longer treated as a comment when collecting the names a `py` block defines, and foreign-block error line numbers are correct again. `krasl check`/`compile` now fall back to `krasl.config.json` and the `package.json` key when they skip a JS config.
