# @krasl/lang-mdx

Compile trusted MDX into a component using the configured JSX import source. Static imports resolve in the enclosing module. Named exports remain local to the document and the expression returns the default component.

```js
// krasl.config.js
import language from '@krasl/lang-mdx'

export default { languagePlugins: [language] }
```

```krasl
let result = mdx'''
# Hello

{1 + 2}
'''
```

Node and Node-hosted bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
