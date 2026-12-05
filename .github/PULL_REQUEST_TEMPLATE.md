## What does this change?

<!-- A short description, and the issue it fixes (e.g. "Fixes #123"). -->

## Checklist

- [ ] Added a changeset (`npm run changeset`) if a published package changed (`@krasl/krasl`, `@krasl/plugin-*`, `@krasl/mcp`, the VS Code extension). Changes to `packages-internal/unplugin` need a changeset for the `@krasl/plugin-*` packages. Docs, CI and test-only changes don't need one.
- [ ] Added or updated tests (`npm test` passes locally)
- [ ] Updated the docs in `apps/docs/content/` if user-facing behaviour changed
- [ ] For runtime, bridge, host or plugin changes: thought about the security notes in `SECURITY.md`
