---
"@krasl/krasl": patch
---

Fix `--config` / `--no-config` (and `configure()`) being ignored when running `.krasl` files on Node.js versions without `module.registerHooks` (Node 20 and Node 22 before 22.15). The module hooks run on a separate thread there, and now receive the active config instead of discovering their own.
