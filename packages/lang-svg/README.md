# @krasl/lang-svg

Check that an XML document has an SVG root, then return its original text. DOCTYPE is rejected. Sanitize untrusted SVG before inserting it into a document.

```js
// krasl.config.js
import language from '@krasl/lang-svg'

export default { languagePlugins: [language] }
```

```krasl
let result = svg'''
<svg><circle r="1"/></svg>
'''
```

Browser compiler, Node, and bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
