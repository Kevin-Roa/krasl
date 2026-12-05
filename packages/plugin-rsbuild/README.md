# @krasl/plugin-rsbuild

Import [Krasl](https://github.com/krasl/krasl) files (`.krasl`) in **Rsbuild**.

```sh
npm install -D @krasl/plugin-rsbuild @krasl/krasl
```

```js
import krasl from '@krasl/plugin-rsbuild'
export default { plugins: [krasl()] }
```

Options, targets and the full guide: [Bundlers](https://github.com/krasl/krasl/blob/main/apps/docs/content/bundlers.md).

For TypeScript, add `"types": ["@krasl/krasl/client"]` to `tsconfig.json` so `.krasl` imports type-check.
