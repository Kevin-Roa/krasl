# @krasl/lang-json

Parse strict JSON at compile time and use the resulting values in Krasl.

```js
// krasl.config.js
import json from '@krasl/lang-json'

export default { languagePlugins: [json] }
```

```krasl
let settings = json'''
  { "title": "Hello", "count": 3 }
'''
print(settings.title)
```

The closing triple quote goes on its own line. JSON follows JavaScript's `JSON.parse` semantics, including number precision and the last value winning for duplicate keys.

The transform works in Node, the browser compiler, and bundlers. To use it with the compiler API directly, pass `createLanguageRegistry([json])` from `@krasl/krasl/language` as the `languageRegistry` compile option. For CLI `check` or `compile`, pass `--config ./krasl.config.js` to enable the JS config.
