# SVG

`@krasl/lang-svg` checks an SVG document as XML and returns the original text. The tag is `svg`. A path with no extension resolves to `.svg`. The result type is `string`.

## Install

```js
import svg from '@krasl/lang-svg'

export default { languagePlugins: [svg] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let icon = svg'''
<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>
'''
print(icon)
```

The root element must be `svg`, either in no namespace or in `http://www.w3.org/2000/svg`. A DOCTYPE is rejected. XML that is not well-formed fails compilation, and the parser position is mapped back into the Krasl file. The original text is the value.

Sanitize untrusted SVG before inserting it into a document. This package checks the XML shape. It does not strip scripts, external references, or event handlers.

## Scope

`{name}` in text and in quoted attributes reads a Krasl binding, using the same rule as [HTML](plugin-html.md). The root element is still `svg`.

```krasl
let radius = "4"
let icon = svg {
  <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="{radius}"/></svg>
}
```

## File import

```krasl
use svg "./icon.svg" as icon
```

The value is the file's text after the same check. Named imports are a compile error. The file does not close over the Krasl module.
