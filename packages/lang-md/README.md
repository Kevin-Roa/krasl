# @krasl/lang-md

Render CommonMark to HTML. Raw HTML is escaped. The `markdown` tag is also accepted. Preserve leading indentation when preparing input because CommonMark uses it to distinguish code blocks.

```js
// krasl.config.js
import language from '@krasl/lang-md'

export default { languagePlugins: [language] }
```

```krasl
let result = md'''
# Hello
'''
```

Browser compiler, Node, and bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
