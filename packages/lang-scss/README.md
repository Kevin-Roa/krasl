# @krasl/lang-scss

Compile SCSS with Dart Sass and return CSS. Relative Sass imports resolve from the containing `.krasl` file and are tracked by bundlers.

```js
// krasl.config.js
import language from '@krasl/lang-scss'

export default { languagePlugins: [language] }
```

```krasl
let result = scss'''
$tone: red;
p { color: $tone; }
'''
```

Node 20.19+ and Node-hosted bundlers can compile this format. To activate a JS config for the CLI's `check` or `compile` command, pass `--config ./krasl.config.js`.
