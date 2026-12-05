---
"@krasl/krasl": minor
"@krasl/plugin-vite": minor
"@krasl/plugin-rollup": minor
"@krasl/plugin-rolldown": minor
"@krasl/plugin-webpack": minor
"@krasl/plugin-rspack": minor
"@krasl/plugin-rsbuild": minor
"@krasl/plugin-esbuild": minor
"@krasl/plugin-farm": minor
"@krasl/mcp": minor
"@krasl/extension-vscode": minor
---

Krasl is now a monorepo published under the `@krasl` npm scope.

- The language, compiler, runtimes and CLI are published as **`@krasl/krasl`** (previously `krasl`). The `krasl` command is unchanged. Update imports from `krasl`, `krasl/register`, `krasl/browser`, ... to `@krasl/krasl`, `@krasl/krasl/register`, `@krasl/krasl/browser`, ...
- The bundler integration `unplugin-krasl` is replaced by one package per bundler: `@krasl/plugin-vite`, `@krasl/plugin-rollup`, `@krasl/plugin-rolldown`, `@krasl/plugin-webpack`, `@krasl/plugin-rspack`, `@krasl/plugin-rsbuild`, `@krasl/plugin-esbuild` and `@krasl/plugin-farm`. Replace `import krasl from 'unplugin-krasl/vite'` with `import krasl from '@krasl/plugin-vite'` (and likewise for the other bundlers). The plugins are released together and always share a version number.
- New: `@krasl/mcp`, a Model Context Protocol server that lets AI agents run, check and compile Krasl programs and read the Krasl docs.
- The VS Code extension lives in the monorepo as `@krasl/extension-vscode` and is published to the VS Code Marketplace and Open VSX as `krasl.krasl-vscode`.
