# @krasl/extension-vscode

## 0.3.0

### Minor Changes

- [#6](https://github.com/Kevin-Roa/krasl/pull/6) [`456f03b`](https://github.com/Kevin-Roa/krasl/commit/456f03b6ef398b3e6592a97eda35c9baee41ee46) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Discover workspace language plugins in VS Code, refresh registrations on config changes, and support plugin diagnostics, snippets, hovers, and request forwarding for embedded formats. Plugin descriptors can specify an editor language mode and file extension.

- [#6](https://github.com/Kevin-Roa/krasl/pull/6) [`8926751`](https://github.com/Kevin-Roa/krasl/commit/8926751a4874f77b4f3d4ce944bdaa9a34dd6f22) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Add a language plugin API and optional packages for embedded stylesheets, markup, data, and documents. Move JSX and TSX support into their own packages while preserving the standard compiler defaults.

- [#3](https://github.com/Kevin-Roa/krasl/pull/3) [`d02ca09`](https://github.com/Kevin-Roa/krasl/commit/d02ca0920c3f54fb089de42c491eab5dcc378cdc) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - The language server runs on the Krasl type system from `@krasl/krasl/types`, the same checker as `krasl check`. You get type errors as you type, hovers that show narrowed types and expand type aliases and interfaces, completion in type positions, go to definition / references / rename for names in types, semantic tokens and highlighting for `type`, `interface`, type parameters and builtin types, a quick fix that imports types with `type`, and snippets for `type`, `interface` and generic functions.

## 0.2.0

### Minor Changes

- [`233b336`](https://github.com/Kevin-Roa/krasl/commit/233b33652f23c81e58e68686d0113d1fcd7d7d18) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Language server: type inference (hover, member completion, signature help, inlay hints), workspace-wide references/rename/highlights, call hierarchy, workspace symbols, semantic tokens, folding, smart selection, document links, code actions, formatting, unused-declaration hints, `krasl.typeCheck` (`off`/`basic`/`strict`), JavaScript globals, a "Run file" code lens and command, and a `.krasl` file icon.

- [`de68401`](https://github.com/Kevin-Roa/krasl/commit/de684018cd04aa4221529869bc87fa0f7325fc77) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Krasl is now a monorepo published under the `@krasl` npm scope.
  
  - The language, compiler, runtimes and CLI are published as **`@krasl/krasl`** (previously `krasl`). The `krasl` command is unchanged. Update imports from `krasl`, `krasl/register`, `krasl/browser`, ... to `@krasl/krasl`, `@krasl/krasl/register`, `@krasl/krasl/browser`, ...
  - The bundler integration `unplugin-krasl` is replaced by one package per bundler: `@krasl/plugin-vite`, `@krasl/plugin-rollup`, `@krasl/plugin-rolldown`, `@krasl/plugin-webpack`, `@krasl/plugin-rspack`, `@krasl/plugin-rsbuild`, `@krasl/plugin-esbuild` and `@krasl/plugin-farm`. Replace `import krasl from 'unplugin-krasl/vite'` with `import krasl from '@krasl/plugin-vite'` (and likewise for the other bundlers). The plugins are released together and always share a version number.
  - New: `@krasl/mcp`, a Model Context Protocol server that lets AI agents run, check and compile Krasl programs and read the Krasl docs.
  - The VS Code extension lives in the monorepo as `@krasl/extension-vscode` and is published to the VS Code Marketplace and Open VSX as `krasl.krasl-vscode`.
