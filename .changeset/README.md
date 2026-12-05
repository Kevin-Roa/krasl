# Changesets

This folder is managed by [Changesets](https://github.com/changesets/changesets). Every pull request that changes a published package should include a changeset: a small Markdown file that says which packages are affected, how big the change is (patch / minor / major), and a line or two for the changelog.

## Adding a changeset

```sh
npm run changeset
```

Pick the packages you changed, choose the bump type, and write a short summary for users. Commit the generated `.changeset/*.md` file with your PR. Docs-only, CI-only and test-only changes don't need one.

| You changed | Add a changeset for |
|---|---|
| `packages/krasl` (language, compiler, runtimes, CLI) | `@krasl/krasl` |
| `packages-internal/unplugin` (shared bundler plugin code) | any `@krasl/plugin-*` package (they are inlined into each plugin and released together; see below) |
| `packages/plugin-<bundler>` | that `@krasl/plugin-<bundler>` |
| `packages/mcp` | `@krasl/mcp` |
| `packages/extension-vscode` | `@krasl/extension-vscode` |
| `apps/docs` | nothing (the docs site is not versioned) |

While Krasl is on `0.x`, use `minor` for breaking changes and `patch` for everything else.

## How releases work

1. Changesets merged to `main` pile up. The **Release** workflow keeps a "Version Packages" pull request open that bumps versions, updates internal dependency ranges and writes the `CHANGELOG.md` files (`npm run version-packages`).
2. Merging that PR runs `npm run release` (build + `changeset publish`): every package with a new version is published to npm with provenance, and a git tag and GitHub release are created for it.
3. The VS Code extension is private on npm, so it is only versioned and tagged. When it gets a new version, the workflow packages the `.vsix`, publishes it to the VS Code Marketplace and Open VSX, and attaches it to the GitHub release.

## Configuration notes (`config.json`)

- **`fixed`: all eight `@krasl/plugin-*` packages.** They are thin adapters around the same inlined `@krasl/unplugin` code, so any change to that code changes all of them. A fixed group bumps and publishes them together and keeps one version number, so `@krasl/plugin-vite@0.4.0` and `@krasl/plugin-webpack@0.4.0` are always the same plugin.
- **`@krasl/krasl` is not in the group.** It changes far more often than the plugins. Plugins declare it as a peer dependency. When a release takes it out of their range, Changesets updates the range and gives the plugins a patch release.
- **`ignore: ["@krasl/docs"]`.** The docs site is never released, but its dependency ranges are still kept up to date.
- **`privatePackages: { version: true, tag: true }`.** Private packages (`@krasl/extension-vscode`, `@krasl/unplugin`) still get versions, changelogs and git tags. The extension's tag triggers the Marketplace release.
- **`access: "public"`.** Scoped packages are published publicly.
