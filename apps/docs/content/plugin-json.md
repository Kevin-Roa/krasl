# JSON

`@krasl/lang-json` parses strict JSON at compile time and leaves a JavaScript value in the Krasl program. The tag is `json`. A path with no extension resolves to `.json`.

## Install

```js
import json from '@krasl/lang-json'

export default { languagePlugins: [json] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let settings = json'''
{
  "title": "Krasl handbook",
  "draft": true,
  "count": 3
}
'''
print(settings.title, settings.count)
```

The same document can be a block, a line, or an inline expression: `json { { "ok": true } }`, `json> {"ok": true}`, and `` json`{"ok": true}` ``. A function body returns the parsed value:

```krasl
fn greet(name) json {
  { "hello": name }
}
print(greet("Ada").hello)
```

## Result

Parsing uses `JSON.parse`. Numbers have JavaScript precision. `-0` stays `-0`, and a number that overflows becomes `Infinity`. Duplicate keys keep the last value. The result is plain data: objects, arrays, strings, numbers, booleans, and `null`. A JSON object is a Krasl dict, so `settings.title` reads a field.

An invalid document is a compile error at the offending character. The message names the JSON parse failure, such as a missing value or a trailing comma. Comments and trailing commas are rejected.

## Scope

A bare name in a value position reads a Krasl binding. Keys and text inside strings stay JSON.

```krasl
let title = "Krasl handbook"
let page = json'''
{ "title": title, "label": "title" }
'''
```

`page.title` is the binding. `page.label` is the string `"title"`. `true`, `false`, and `null` stay JSON literals. A name that is not in scope is a JSON syntax error.

## File import

```krasl
use json "./settings.json" as settings
use json "./settings.json" { title, draft }
print(settings.title, draft)
```

`use json "./settings"` loads `./settings.json`. The alias is the whole value. Each name in braces must be a key of that object. A missing key, or a file whose top-level value is an array or other non-object, is a compile error. The imported file does not see bindings from the Krasl module.
