# @krasl/plugin-rspack

Import [Krasl](https://github.com/krasl/krasl) files (`.krasl`) in **Rspack**.

```sh
npm install -D @krasl/plugin-rspack @krasl/krasl
```

```js
// rspack.config.js
import krasl from '@krasl/plugin-rspack'
export default { plugins: [krasl()] }
```

Options, targets and the full guide: [Bundlers](https://github.com/krasl/krasl/blob/main/apps/docs/content/bundlers.md).

For TypeScript, add `"types": ["@krasl/krasl/client"]` to `tsconfig.json` so `.krasl` imports type-check.
