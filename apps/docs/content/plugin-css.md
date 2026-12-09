# CSS

`@krasl/lang-css` checks a stylesheet with CSSTree and returns the original text, including indentation and the trailing newline the parser saw. The tag is `css`. A path with no extension resolves to `.css`. The result type is `string`.

## Install

```js
import css from '@krasl/lang-css'

export default { languagePlugins: [css] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let styles = css'''
.badge { color: rebeccapurple; }
'''
print(styles)
```

A missing colon, an unclosed block, or another CSS parse error fails compilation and points at the token in the embed. The plugin does not rewrite the stylesheet and does not insert it into a document. Pass the string to your styling system.

## Scope

A name in a value position reads a Krasl binding. Property names, selectors written before `:`, and custom properties that start with `--` stay CSS. The binding is spliced into the stylesheet text when the program runs.

```krasl
let accent = "rebeccapurple"
let styles = css {
  .badge { color: accent; }
}
```

`styles` is `".badge { color: rebeccapurple; }"` when `accent` holds that string. A Krasl value used as a CSS token should already be the text you want in the stylesheet.

## File import

```krasl
use css "./badge.css" as styles
```

The value is the whole stylesheet. Named imports are a compile error because a CSS file exports one string. The file does not close over the Krasl module.
