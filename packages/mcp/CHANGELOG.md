# @krasl/mcp

## 0.3.0

### Minor Changes

- [#3](https://github.com/Kevin-Roa/krasl/pull/3) [`42f9741`](https://github.com/Kevin-Roa/krasl/commit/42f97412b92611c6791a929b311d98e4d9020622) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - `krasl_check` now type-checks with the Krasl type system: type errors are diagnostics with a `code` and make the result not ok. An optional `type_check` argument picks `basic` (default), `strict` or `off`. The primer covers the type syntax.

### Patch Changes

- Updated dependencies [[`456f03b`](https://github.com/Kevin-Roa/krasl/commit/456f03b6ef398b3e6592a97eda35c9baee41ee46), [`8926751`](https://github.com/Kevin-Roa/krasl/commit/8926751a4874f77b4f3d4ce944bdaa9a34dd6f22), [`8317ca7`](https://github.com/Kevin-Roa/krasl/commit/8317ca79ea77024438a6b08c815342edfd94bce8)]:
  - @krasl/krasl@0.3.0

## 0.2.0

### Minor Changes

- [`de68401`](https://github.com/Kevin-Roa/krasl/commit/de684018cd04aa4221529869bc87fa0f7325fc77) Thanks [@Kevin-Roa](https://github.com/Kevin-Roa)! - Krasl is now a monorepo published under the `@krasl` npm scope.
  
  - The language, compiler, runtimes and CLI are published as **`@krasl/krasl`** (previously `krasl`). The `krasl` command is unchanged. Update imports from `krasl`, `krasl/register`, `krasl/browser`, ... to `@krasl/krasl`, `@krasl/krasl/register`, `@krasl/krasl/browser`, ...
  - The bundler integration `unplugin-krasl` is replaced by one package per bundler: `@krasl/plugin-vite`, `@krasl/plugin-rollup`, `@krasl/plugin-rolldown`, `@krasl/plugin-webpack`, `@krasl/plugin-rspack`, `@krasl/plugin-rsbuild`, `@krasl/plugin-esbuild` and `@krasl/plugin-farm`. Replace `import krasl from 'unplugin-krasl/vite'` with `import krasl from '@krasl/plugin-vite'` (and likewise for the other bundlers). The plugins are released together and always share a version number.
  - New: `@krasl/mcp`, a Model Context Protocol server that lets AI agents run, check and compile Krasl programs and read the Krasl docs.
  - The VS Code extension lives in the monorepo as `@krasl/extension-vscode` and is published to the VS Code Marketplace and Open VSX as `krasl.krasl-vscode`.

### Patch Changes

- Updated dependencies [[`de68401`](https://github.com/Kevin-Roa/krasl/commit/de684018cd04aa4221529869bc87fa0f7325fc77), [`233b336`](https://github.com/Kevin-Roa/krasl/commit/233b33652f23c81e58e68686d0113d1fcd7d7d18)]:
  - @krasl/krasl@0.2.0
