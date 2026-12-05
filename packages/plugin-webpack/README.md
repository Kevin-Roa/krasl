# @krasl/plugin-webpack

Import [Krasl](https://github.com/Kevin-Roa/krasl) files (`.krasl`) in **Webpack**.

```sh
npm install -D @krasl/plugin-webpack @krasl/krasl
```

```js
// webpack.config.js
import krasl from '@krasl/plugin-webpack'
export default { plugins: [krasl()] }
```

Options, targets and the full guide: [Bundlers](https://github.com/Kevin-Roa/krasl/blob/main/apps/docs/content/bundlers.md).

For TypeScript, add `"types": ["@krasl/krasl/client"]` to `tsconfig.json` so `.krasl` imports type-check.
