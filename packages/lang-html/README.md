# @krasl/lang-html

Check an HTML fragment for parse errors reported by parse5 and return its original text. The parser follows HTML fragment recovery rules. Sanitize untrusted markup before inserting it into a document.

```js
// krasl.config.js
import language from '@krasl/lang-html'

export default { languagePlugins: [language] }
```

```krasl
let result = html'''
<p>Hi</p>
'''
```

Browser compiler, Node, and bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
