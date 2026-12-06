# @krasl/lang-toml

Parse TOML into data. Integers outside JavaScript’s safe range become `bigint`. Date, time, and datetime values use the parser’s ISO-style string representation.

```js
// krasl.config.js
import language from '@krasl/lang-toml'

export default { languagePlugins: [language] }
```

```krasl
let result = toml'''
created = 2026-12-05
count = 3
'''
```

Browser compiler, Node, and bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
