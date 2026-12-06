# @krasl/lang-yaml

Parse one YAML document with the YAML 1.2 core schema, string mapping keys, unique keys, and aliases disabled. Values use JavaScript number precision. The `yml` tag is also accepted.

```js
// krasl.config.js
import language from '@krasl/lang-yaml'

export default { languagePlugins: [language] }
```

```krasl
let result = yaml'''
title: Hello
count: 3
'''
```

Browser compiler, Node, and bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
