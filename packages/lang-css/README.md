# @krasl/lang-css

Validate an embedded stylesheet and return its original text, including indentation. CSS syntax is checked by CSSTree.

```js
// krasl.config.js
import language from '@krasl/lang-css'

export default { languagePlugins: [language] }
```

```krasl
let result = css'''
p { color: red; }
'''
```

Browser compiler, Node, and bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
