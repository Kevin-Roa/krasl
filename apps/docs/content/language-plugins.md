# Language plugins

Language plugins turn embedded formats into values while Krasl compiles the containing file. Use them to read structured data, compile styles, validate markup, or turn a document into HTML or a component.

## Install and run

Install the format's package in your project. For example, to embed JSON, run `npm install @krasl/krasl @krasl/lang-json` and create `krasl.config.mjs` alongside `package.json`.

```js
import json from '@krasl/lang-json'

export default { languagePlugins: [json] }
```

Save this as `settings.krasl`.

```krasl
let settings = json'''
{ "title": "Krasl handbook", "draft": true }
'''
print(settings.title)
```

```sh
npx krasl run settings.krasl
npx krasl --config ./krasl.config.mjs check settings.krasl
npx krasl --config ./krasl.config.mjs compile settings.krasl -o settings.mjs
```

`run` discovers the project config. For `check` and `compile`, pass `--config` to opt into executing the JS config. Register multiple plugins by importing their descriptors and including them in the same `languagePlugins` array. The [playground](#/playground?example=JSON%2C%20YAML%2C%20and%20TOML) already has the browser-compatible formats configured.

## Supported formats

| Package | Tag | Result | In-browser compiler |
| --- | --- | --- | --- |
| `@krasl/lang-json` | `json` | Strict JSON as data, using JavaScript number precision | Yes |
| `@krasl/lang-yaml` | `yaml`, `yml` | One YAML document as data. Mapping keys must be unique strings. Aliases are disabled. | Yes |
| `@krasl/lang-toml` | `toml` | TOML as data. Large integers become `bigint` and dates and times become ISO-style strings. | Yes |
| `@krasl/lang-css` | `css` | Stylesheet text checked for CSS parse errors | Yes |
| `@krasl/lang-scss` | `scss` | CSS compiled by Dart Sass | Node host |
| `@krasl/lang-html` | `html` | HTML fragment text checked with HTML parser recovery rules | Yes |
| `@krasl/lang-svg` | `svg` | XML-validated SVG text. The root must be an SVG element and DOCTYPE is rejected. | Yes |
| `@krasl/lang-md` | `md`, `markdown` | CommonMark rendered as HTML with raw HTML escaped | Yes |
| `@krasl/lang-mdx` | `mdx` | A component compiled from trusted MDX | Node host |

SCSS and MDX can target the browser when they compile through a Node-hosted bundler. SCSS requires Node 20.19 or newer. The standard compiler includes [JSX and TSX](react.md) through `@krasl/lang-jsx` and `@krasl/lang-tsx`. Their line, brace-block, and inline forms work without registering either package in project config.

## Write an embed

Place the tag immediately before the opening triple quotes and start the body on the next line. Put the matching closing quotes on their own line. Either `'''` or `"""` works. The compiler preserves indentation and passes the body to the plugin without Krasl interpolation. Indentation can change the meaning of YAML and Markdown, so use the same indentation you would in a standalone file.

A tag after the opening quotes, such as `'''json`, creates a [language-tagged string](language.md#language-tagged-strings) for highlighting.

### Read YAML or TOML

```krasl
let roles = yaml'''
editor:
  can_publish: true
'''
let site = toml'''
[site]
title = "Krasl handbook"
'''
print(site.site.title, roles.editor.can_publish)
```

### Work with styles and markup

```krasl
let styles = css'''
.badge { color: rebeccapurple; }
'''
let badge = html'''
<span class="badge">Draft</span>
'''
let icon = svg'''
<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>
'''
let intro = md'''
## Welcome

Write a **docs page** in Markdown.
'''
print(styles, badge, icon, intro)
```

These plugins return text. Supply that text to your styling or rendering code. Sanitize untrusted HTML and SVG before inserting them into a document.

### Compile SCSS and MDX

Relative Sass imports resolve from the containing `.krasl` file. Bundlers watch Sass dependencies for changes.

```krasl
# playground: no (SCSS requires a Node compiler host)
let styles = scss'''
$accent: rebeccapurple;
.badge { color: $accent; }
'''
print(styles)
```

The MDX embed returns the document's default component. Its named exports stay local to the document and its static imports resolve from the containing module. This example uses the default React provider and requires `react` and `react-dom`.

```krasl
# playground: no (MDX requires a Node compiler host)
use js "react-dom/server" {renderToStaticMarkup}
let Page = mdx'''
# Welcome

There are {1 + 2} places left.
'''
print(renderToStaticMarkup(jsx> <Page />))
```

## Configure a bundler or browser

Bundlers can read the same project config or accept plugin descriptors directly. A plugin list passed to the bundler replaces the list from the config file.

```js
// vite.config.mjs
import krasl from '@krasl/plugin-vite'
import scss from '@krasl/lang-scss'

export default { plugins: [krasl({ languagePlugins: [scss] })] }
```

When compiling source directly in a browser, register the descriptors before running the source.

```js
import { configure, run } from '@krasl/krasl/browser'
import json from '@krasl/lang-json'

configure({ languagePlugins: [json] })
await run("let value = json'''\n{ \"count\": 3 }\n'''\nprint(value.count)")
```

## Use the compiler API

Pass a registry to `compile` or `compileAsync`. Use `compileAsync` to resolve lazy descriptors on first use. The synchronous Node module hook needs transforms that are already available, including for transitive `.krasl` imports. On Node versions with an off-thread hook, declare plugins in a JS config file so the worker can reload them.

```js
import { compileAsync } from '@krasl/krasl/compiler'
import { createLanguageRegistry } from '@krasl/krasl/language'

const languageRegistry = createLanguageRegistry([{
  id: 'json',
  apiVersion: 1,
  async load() {
    return (await import('@krasl/lang-json')).default.transform
  },
}])

const source = "export let value = json'''\n{ \"count\": 3 }\n'''"
const { code } = await compileAsync(source, { languageRegistry })
```

## Write a plugin

A descriptor declares a lowercase `id`, the supported `apiVersion`, and a synchronous `transform` or a `load` function that provides one. Optional `aliases` let users write alternate tags.

```js
// krasl.config.mjs
export default {
  languagePlugins: [{
    id: 'words',
    apiVersion: 1,
    transform({ source }) {
      return { kind: 'value', value: source.trim().split(/\s+/).filter(Boolean) }
    },
  }],
}
```

Use `words'''` with that config to get a list of words. A transform can also return generated JavaScript with namespace imports, report files for bundler watch mode, or return `{ kind: 'error', message, offset }` to point at a character in the embedded source. The transform receives the source, file, starting line and column, compiler host, target, and JSX import source. JavaScript config files and plugin transforms execute with the compiler's permissions.

To choose the language mode for VS Code completions and hovers inside an embed, add optional `editor` metadata to the descriptor. See [Language plugin embeds in VS Code](editor.md#language-plugin-embeds).
