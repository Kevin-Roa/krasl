# HTML

`@krasl/lang-html` checks an HTML fragment with parse5 and returns the original text. The tag is `html`. A path with no extension resolves to `.html`. The result type is `string`.

## Install

```js
import html from '@krasl/lang-html'

export default { languagePlugins: [html] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let badge = html'''
<span class="badge">Draft</span>
'''
print(badge)
```

The body is a fragment, so it does not need an `<html>` or `<body>` element. parse5 reports the first parse error it finds, including a duplicate attribute such as `<p class="a" class="b">`. The error code is the compile error, and the offset points at the start of the bad token. The original text is the value, including its whitespace. The plugin does not insert the fragment into a document.

Sanitize untrusted HTML before inserting it into a page. This package checks syntax. It does not remove scripts or other active content.

## Scope

`{name}` in text, and in a quoted attribute, reads a Krasl binding. The braces and the name are replaced with the binding's value when the program runs. Tag names stay HTML. A `{name}` whose name is not in scope stays as the characters `{name}`.

```krasl
let label = "Draft"
let badge = html {
  <span class="badge">{label}</span>
}
```

`badge` contains `<span class="badge">Draft</span>`.

## File import

```krasl
use html "./badge.html" as badge
```

The value is the file's text after the same check. Named imports are a compile error. The file does not close over the Krasl module.
