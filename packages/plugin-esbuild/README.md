# @krasl/plugin-esbuild

Import [Krasl](https://github.com/Kevin-Roa/krasl) files (`.krasl`) in **esbuild**.

```sh
npm install -D @krasl/plugin-esbuild @krasl/krasl
```

```js
import { build } from 'esbuild'
import krasl from '@krasl/plugin-esbuild'

await build({
  entryPoints: ['main.krasl'],
  bundle: true,
  format: 'esm',
  splitting: true,   // keeps the Python, R and Lua glue in lazy chunks
  outdir: 'dist',
  plugins: [krasl()],
})
```

Without `splitting: true` and `format: 'esm'`, esbuild inlines every language backend into one file (about 200 KB).

Options, targets and the full guide: [Bundlers](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/bundlers.md).

For TypeScript, add `"types": ["@krasl/krasl/client"]` to `tsconfig.json` so `.krasl` imports type-check.
