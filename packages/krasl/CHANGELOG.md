# @krasl/krasl

## 0.2.0

### Minor Changes

- [`de68401`](https://github.com/Kevin-Roa/krasl/commit/de684018cd04aa4221529869bc87fa0f7325fc77) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Krasl is now a monorepo published under the `@krasl` npm scope.
  
  - The language, compiler, runtimes and CLI are published as **`@krasl/krasl`** (previously `krasl`). The `krasl` command is unchanged. Update imports from `krasl`, `krasl/register`, `krasl/browser`, ... to `@krasl/krasl`, `@krasl/krasl/register`, `@krasl/krasl/browser`, ...
  - The bundler integration `unplugin-krasl` is replaced by one package per bundler: `@krasl/plugin-vite`, `@krasl/plugin-rollup`, `@krasl/plugin-rolldown`, `@krasl/plugin-webpack`, `@krasl/plugin-rspack`, `@krasl/plugin-rsbuild`, `@krasl/plugin-esbuild` and `@krasl/plugin-farm`. Replace `import krasl from 'unplugin-krasl/vite'` with `import krasl from '@krasl/plugin-vite'` (and likewise for the other bundlers). The plugins are released together and always share a version number.
  - New: `@krasl/mcp`, a Model Context Protocol server that lets AI agents run, check and compile Krasl programs and read the Krasl docs.
  - The VS Code extension lives in the monorepo as `@krasl/extension-vscode` and is published to the VS Code Marketplace and Open VSX as `krasl.krasl-vscode`.

### Patch Changes

- [`233b336`](https://github.com/Kevin-Roa/krasl/commit/233b33652f23c81e58e68686d0113d1fcd7d7d18) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - A `#` inside a Python string literal is no longer treated as a comment when collecting the names a `py` block defines, and foreign-block error line numbers are correct again. `krasl check`/`compile` now fall back to `krasl.config.json` and the `package.json` key when they skip a JS config.
