# Contributing to Krasl

Thanks for helping out! This guide covers the repository layout, local setup, how each package is built and tested, and how releases work.

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).

## Repository layout

Krasl is an npm-workspaces monorepo. Everything published lives under the `@krasl` scope.

| Path | Package | Published | What it is |
|---|---|---|---|
| `packages/krasl` | `@krasl/krasl` | npm | The language: lexer, parser, compiler, the type system (`src/types`), Node and browser runtimes, the Python/R host scripts, and the `krasl` CLI |
| `packages-internal/config` | `@krasl/workspace-config` | no (private) | Shared TypeScript presets |
| `packages-internal/unplugin` | `@krasl/unplugin` | no (private) | Shared bundler-plugin implementation built on [unplugin](https://github.com/unjs/unplugin) |
| `packages/plugin-vite`, `plugin-rollup`, `plugin-rolldown`, `plugin-webpack`, `plugin-rspack`, `plugin-rsbuild`, `plugin-esbuild`, `plugin-farm` | `@krasl/plugin-*` | npm | One thin adapter package per bundler, with `@krasl/unplugin` inlined at build time |
| `packages/mcp` | `@krasl/mcp` | npm | Model Context Protocol server: lets AI agents run, check and compile Krasl and read the docs |
| `packages/extension-vscode` | `@krasl/extension-vscode` | VS Code Marketplace + Open VSX (`krasl.krasl-vscode`), private on npm | Syntax highlighting and language support for VS Code |
| `apps/docs` | `@krasl/docs` | no (private) | The documentation site and playground, written in Krasl (React + Vite). Markdown pages live in `apps/docs/content/` |
| `examples/` | | | Example programs. Every one runs in the test suite and in the docs build |
| `.changeset/` | | | Pending release notes (see [Changesets](#changesets)) |

## Prerequisites

- **Node.js 20 or newer** (CI runs 20, 22 and 24) and npm 10+.
- **Python 3 with `numpy`** to run the Python tests and examples: `python -m pip install numpy`.
- **R with `jsonlite`** to run the R tests and examples: `Rscript -e 'install.packages("jsonlite")'`.
- Lua needs nothing (it runs on wasmoon/WebAssembly).

Python and R are optional. Tests that need a missing toolchain are skipped, not failed. Point Krasl at a specific interpreter with `KRASL_PYTHON` / `KRASL_RSCRIPT`.

## Setup

```sh
git clone https://github.com/Kevin-Roa/krasl.git
cd krasl
npm install        # installs and links every workspace
npm run build      # builds the library, plugins, MCP server, and extension
npm test           # builds, then runs every workspace's tests
```

Turborepo schedules builds, tests, type checks, and the docs dev server across the npm workspaces. Build artifacts and type-check results use Turbo's local cache. Tests run against the installed interpreters on each invocation, and docs builds rerun the example programs to capture their output.

Run the CLI from the checkout with `node packages/krasl/dist/node/bin/krasl.js app.krasl`, or `npm link -w @krasl/krasl` to get a global `krasl`.

## Working on a package

All commands run from the repository root. Use `npx turbo run build --filter=@krasl/krasl` or `npx turbo run test --filter=@krasl/unplugin` to run a workspace task with its build dependencies. The direct npm commands below assume those dependencies are already built.

| Package | Build | Test | Notes |
|---|---|---|---|
| `@krasl/krasl` | `npm run build -w @krasl/krasl` | `npm test -w @krasl/krasl` | The build emits Node JavaScript and declarations to `dist/node`, copies the Python and R hosts, and bundles the browser entry points to `dist`. `npm run serve -w @krasl/krasl` serves the repo so you can open `examples/browser/` |
| `@krasl/unplugin` | `npm run build -w @krasl/unplugin` | `npm test -w @krasl/unplugin` | Tests bundle real projects with every supported bundler |
| `@krasl/plugin-<name>` | `npm run build -w @krasl/plugin-vite` | covered by `@krasl/unplugin` | |
| `@krasl/mcp` | `npm run build -w @krasl/mcp` | `npm test -w @krasl/mcp` | The build emits JavaScript and declarations to `dist` and copies the docs and examples into the package |
| `@krasl/extension-vscode` | `npm run build -w @krasl/extension-vscode` | `npm test -w @krasl/extension-vscode` | See [the VS Code extension](#the-vs-code-extension) |
| `@krasl/docs` | `npm run docs:build` | | `npm run docs:dev` for the dev server |

### Type checking

Krasl, MCP, the language and bundler plugins, the VS Code extension, and the docs tooling use strict TypeScript. Turborepo builds the dependencies before checking the generated declarations.

```sh
npm run typecheck
```

- The private `@krasl/workspace-config` package in `packages-internal/config` holds the shared TypeScript presets. Workspace `tsconfig` files specify their sources, library overrides, and output locations.
- TypeScript emits the public declarations from the typed implementations. The bundler build includes shared option types in each public adapter. Consumer tests in `test/types/` resolve declarations through package exports and run with `skipLibCheck` disabled.

### How the bundler plugins are built

The plugin logic lives in the private `packages-internal/unplugin`. Each `packages/plugin-<bundler>` has a `src/index.ts` that imports the right adapter. Its build script runs

```sh
node ../../packages-internal/unplugin/dist/scripts/build-plugin.js <bundler>
```

This bundles `src/index.ts` with esbuild, inlines `@krasl/unplugin`, and combines the emitted options declaration with the adapter's public signature. `unplugin`, `@krasl/krasl`, and `node:*` remain runtime imports.

- the published plugins depend only on `unplugin` (and peer-depend on `@krasl/krasl`), and `@krasl/unplugin` never reaches npm;
- after changing `packages-internal/unplugin`, run `npm run build` before trying a plugin in another project;
- a change there affects all eight plugins, so its changeset should name the `@krasl/plugin-*` packages (they are released together anyway).

### The type system

The type system lives in `packages/krasl/src/types` and is exported as `@krasl/krasl/types` (and `@krasl/krasl/types/node`). It is tooling: the compiler only parses annotations into a type AST (`parseType` in `src/compiler/parser.ts`) and erases them, and the runtimes never import it. `krasl check`, the language server and the MCP server all run the same checker, so a change there shows up in all three. [Architecture](apps/docs/content/architecture.md#the-type-system) describes the modules.

- Keep `basic` mode free of false positives: it may only report what is certainly wrong. Anything dynamic (foreign values, unannotated parameters, JSON) must stay `any` / `unknown`, which checks never act on.
- `src/types/js-globals.js` (JavaScript's types, used for member checks and completion) is generated from TypeScript's lib files and `@types/node`: `npm run globals -w @krasl/krasl`.
- New syntax needs a case in `test/compiler.test.js` (it parses and is erased), and new checks need cases in `test/types.test.js` that show both what is reported and what is not.

### The VS Code extension

- **Debug:** open `packages/extension-vscode` in VS Code and press **F5** ("Run Extension"). This opens an Extension Development Host with the extension loaded. Open any `.krasl` file to try it.
- **Package:** `npm run package -w @krasl/extension-vscode` produces a `.vsix` (git-ignored).
- **Install locally:** `code --install-extension packages/extension-vscode/<file>.vsix`, or use the package's install script if it has one.
- The grammar `syntaxes/krasl.tmLanguage.json` is generated by `scripts/build-grammar.mjs` (`npm run grammar -w @krasl/extension-vscode`); don't edit the JSON by hand. Embedded languages are scoped as `meta.embedded.*` so VS Code highlights them with their own grammars. The docs site highlights code with Shiki using the same file, so grammar changes show up there too.
- The extension is `private` on npm. Changesets versions and tags it, and the release workflow publishes the `.vsix` to the Marketplace and Open VSX.

### The docs site

```sh
npm run docs:dev     # http://localhost:5173
npm run docs:build   # static output in apps/docs/dist
```

Pages are Markdown files in `apps/docs/content/`. A new page also needs an import and an entry in the `PAGES` list in `apps/docs/src/pages/Docs.krasl`. Link between pages with relative links (`[Configuration](configuration.md#options)`), which the site rewrites into its own routes. The build runs every program in `examples/` to capture its output, so install Python + numpy and R + jsonlite if you want the example gallery to show real output.

## Changesets

Every PR that changes a published package needs a changeset:

```sh
npm run changeset
```

Choose the packages, the bump type (on `0.x`, use `minor` for breaking changes and `patch` for everything else), and write a one- or two-line summary for users. Commit the generated file in `.changeset/`. Docs-, CI- and test-only changes don't need one. See [`.changeset/README.md`](.changeset/README.md) for details.

## Commits and pull requests

- Branch off `main` and keep PRs focused. Unrelated refactors belong in separate PRs.
- Write commit subjects in the imperative mood, under about 72 characters, optionally prefixed with the area: `compiler: support slice steps`, `runtime/r: fix NA in data frames`, `plugin: handle Farm roots`.
- Add tests: compiler unit tests in `packages/krasl/test/compiler.test.js`, type system tests in `packages/krasl/test/types.test.js`, end-to-end programs in `packages/krasl/test/fixtures/`, and bundler cases in `packages-internal/unplugin/test/`. A new example in `examples/` is tested automatically, and `krasl check` must report nothing on it in basic mode (the language server tests enforce this for every `.krasl` file in the repository).
- Make sure `npm test` and `npm run typecheck` pass. CI runs on Linux, macOS and Windows with Node 20/22/24, and with Python and R on Linux.
- Changes to the runtime bridge, the host scripts, the bundler plugin or the playground should keep [SECURITY.md](SECURITY.md) in mind. Report vulnerabilities privately as described there, never in a public issue or PR.

## Release process

Releases are automated with [Changesets](https://github.com/changesets/changesets) and the **Release** workflow (`.github/workflows/release.yml`):

1. Merged changesets accumulate on `main`. The workflow keeps a **"Version Packages"** PR up to date. That PR runs `npm run version-packages`, which bumps versions, updates internal dependency ranges, writes `CHANGELOG.md` files and refreshes `package-lock.json`.
2. A maintainer merges the Version Packages PR. The workflow then runs `npm run release` (`npm run build && changeset publish`), which:
   - publishes every package with a new version to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC), which also adds [provenance](https://docs.npmjs.com/generating-provenance-statements). If OIDC cannot authenticate (typical for a package's first version, which has no trusted publisher yet), it falls back to the `NPM_TOKEN` secret,
   - creates git tags (`@krasl/krasl@x.y.z`, ...) and GitHub releases.
3. If `@krasl/extension-vscode` got a new version, the workflow packages the `.vsix`, publishes it to the VS Code Marketplace (trusted publishing over GitHub OIDC, no token) and Open VSX (`OVSX_PAT`), and attaches it to the extension's GitHub release. If `OVSX_PAT` is missing, the Open VSX step is skipped with a warning.

Repository secrets: `NPM_TOKEN` (Automation token; fallback for first publishes and packages that do not have a trusted publisher yet) and `OVSX_PAT`. npm and the VS Code Marketplace trust `Kevin-Roa/krasl` / `release.yml` for OIDC. After a package exists, add a trusted publisher on npmjs.com (workflow filename `release.yml`, no environment) and you can remove `NPM_TOKEN` once every published package has one. The docs site is deployed to GitHub Pages by `.github/workflows/docs.yml` on every push to `main` that touches it.
