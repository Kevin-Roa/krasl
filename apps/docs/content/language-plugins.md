# Language plugins

Language plugins compile embedded formats while Krasl compiles the file that contains them. A plugin can turn JSON, YAML, or TOML into data, check or compile a stylesheet, validate markup, render Markdown, or compile MDX and JSX into components.

Each format has its own page. This page is the shared contract: how to register a plugin, which syntactic forms every plugin accepts, and how an embed reads Krasl bindings.

## Formats

| Page | Package | Tags | Result | Compiler |
| --- | --- | --- | --- | --- |
| [JSON](plugin-json.md) | `@krasl/lang-json` | `json` | Data | Browser and Node |
| [YAML](plugin-yaml.md) | `@krasl/lang-yaml` | `yaml`, `yml` | Data | Browser and Node |
| [TOML](plugin-toml.md) | `@krasl/lang-toml` | `toml` | Data | Browser and Node |
| [CSS](plugin-css.md) | `@krasl/lang-css` | `css` | Stylesheet text | Browser and Node |
| [SCSS](plugin-scss.md) | `@krasl/lang-scss` | `scss` | CSS text | Node 20.19+ |
| [HTML](plugin-html.md) | `@krasl/lang-html` | `html` | Fragment text | Browser and Node |
| [SVG](plugin-svg.md) | `@krasl/lang-svg` | `svg` | SVG text | Browser and Node |
| [Markdown](plugin-markdown.md) | `@krasl/lang-md` | `md`, `markdown` | HTML text | Browser and Node |
| [MDX](plugin-mdx.md) | `@krasl/lang-mdx` | `mdx` | Component | Node |
| [JSX](plugin-jsx.md) | `@krasl/lang-jsx` | `jsx` | React element | Included by default |
| [TSX](plugin-tsx.md) | `@krasl/lang-tsx` | `tsx` | React element | Included by default |

SCSS and MDX can target the browser when a Node bundler compiles them. JSX and TSX ship with the standard compiler, so a project config does not register those two packages. The [playground](#/playground?example=JSON%2C%20YAML%2C%20and%20TOML) already includes the browser-compatible formats.

## Install and register

Install the format's package next to `@krasl/krasl`. This config registers JSON:

```js
import json from '@krasl/lang-json'

export default { languagePlugins: [json] }
```

Save the config as `krasl.config.mjs` beside `package.json`. Register several plugins by importing each descriptor and putting them in the same `languagePlugins` array.

```sh
npx krasl run settings.krasl
npx krasl --config ./krasl.config.mjs check settings.krasl
npx krasl --config ./krasl.config.mjs compile settings.krasl -o settings.mjs
```

`run` discovers the project config. `check` and `compile` execute a JS config when you pass `--config`. A bundler option named `languagePlugins` replaces the list from the config file.

## Forms

A registered tag accepts the same shapes as Python, JavaScript, R, and Lua.

```krasl
let block = json { { "ok": true } }
let line = json> {"ok": true}
let inline = json`{"ok": true}`
let embed = json'''
{ "ok": true }
'''
fn greet(name) json {
  { "hello": name }
}

use json "./settings.json" as settings
use json "./settings.json" { title, draft }
```

The triple-quoted form puts the tag immediately before `'''` or `"""`, starts the body on the next line, and puts the closing quotes on their own line. The body keeps its indentation. A tag after the opening quotes, such as `'''json`, is a [language-tagged string](language.md#language-tagged-strings) for highlighting and is not compiled by a plugin.

`use <tag> "./file"` reads a path relative to the Krasl file at compile time. Write the extension, or omit it and Krasl appends the extension for that tag (`.json` for `json`, `.yml` for `yml`, `.markdown` for `markdown`). An alias receives the whole value. Names in braces are the definitions that file exports. For JSON, YAML, and TOML those are the object's keys, and a missing key is a compile error. Stylesheets, HTML, SVG, and Markdown are one string, so import them with `as`. MDX's value is the document's component, so import that with `as` as well. The browser compiler reads a plugin file when the host passes `readFile`.

A function body written in the plugin's language returns that embed's value. Parameters and other bindings in scope are available inside the body.

## Scope

An embed can read Krasl bindings that are already in scope, including parameters, earlier bindings, and later module-level bindings used from a function. The binding a `let` is initializing is not visible inside that initializer. A file import is its own module and does not close over the caller.

Each language decides which tokens are references:

| Language | A Krasl binding is written as |
| --- | --- |
| JSON, YAML, TOML | A bare name in a value position. Keys, strings, and comments stay literal. |
| CSS, SCSS | A value name, such as the color in `color: accent`. Property names and `--custom` properties stay CSS. `$names` in SCSS stay Sass variables. |
| HTML, SVG, Markdown | `{name}` in text. Markdown also skips fenced and inline code. |
| MDX, JSX, TSX | A JavaScript expression. `{name}` and `{user.name}` read the Krasl value. `user.name` passes `user` and then reads the property. |

Names that are not in scope stay part of the embedded language, so a JSON document of string literals compiles as data.

## Bundlers and the browser

```js
// vite.config.mjs
import krasl from '@krasl/plugin-vite'
import scss from '@krasl/lang-scss'

export default { plugins: [krasl({ languagePlugins: [scss] })] }
```

When the page compiles source itself, register the descriptors before running it.

```js
import { configure, run } from '@krasl/krasl/browser'
import json from '@krasl/lang-json'

configure({ languagePlugins: [json] })
await run("let value = json'''\n{ \"count\": 3 }\n'''\nprint(value.count)")
```

## Compiler API

Pass a registry to `compile` or `compileAsync`. `compileAsync` loads lazy descriptors on first use. The synchronous Node module hook needs transforms that are already available, including for transitive `.krasl` imports. On Node versions with an off-thread hook, declare plugins in a JS config file so the worker can reload them.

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

Plugin errors point at the original Krasl source. A transform that reads other files lists them on the compile result so bundlers can watch those files.

## Write a plugin

A descriptor has a lowercase `id`, `apiVersion: 1`, and either a synchronous `transform` or a `load` function that provides one. Optional `aliases` add more tags. Optional `syntax` selects how Krasl finds the end of a block and which tokens can read the surrounding scope. The default profile uses JavaScript identifier rules and a `.<id>` file extension.

```js
// krasl.config.mjs
export default {
  languagePlugins: [{
    id: 'words',
    apiVersion: 1,
    syntax: { scan: 'js', extensions: ['.words'] },
    transform({ source }) {
      return { kind: 'value', value: source.trim().split(/\s+/).filter(Boolean) }
    },
  }],
}
```

`words { greeting there }` returns a list of words. A word that names a Krasl binding becomes that value. A transform can also return generated JavaScript with namespace imports, report files for bundler watch mode, or return `{ kind: 'error', message, offset }` to point at a character in the embedded source. The transform receives the source, file, starting line and column, compiler host, target, and JSX import source. JavaScript config files and plugin transforms run with the compiler's permissions.

`syntax.scan` is one of `js`, `json`, `yaml`, `toml`, `css`, `scss`, `markup`, `md`, or `mdx`. `syntax.extensions` lists the file extensions used when a `use` path omits one. The first extension is the default. A tag that matches another extension, such as `yml` with `['.yaml', '.yml']`, uses that extension.

To choose the language mode for VS Code completions and hovers inside an embed, add `editor: { languageId, extension }` to the descriptor. See [Language plugin embeds in VS Code](editor.md#language-plugin-embeds).
