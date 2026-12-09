# Markdown

`@krasl/lang-md` renders CommonMark to HTML. The tags are `md` and `markdown`. A path with no extension becomes `.md` for `md` and `.markdown` for `markdown`. The result type is `string`.

## Install

```js
import md from '@krasl/lang-md'

export default { languagePlugins: [md] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let intro = md'''
## Welcome

Write a **docs page** in Markdown.
'''
print(intro)
```

`intro` is HTML, including the trailing newline CommonMark renderers emit: a string that starts with `<h2>Welcome</h2>`. Indentation is significant. A line indented by four spaces is a code block, so a triple-quoted body should use the indentation of a standalone Markdown file. A brace block is dedented, which keeps the relative indentation of the body.

Raw HTML in the Markdown source is escaped. `<span>Example</span>` becomes text, with `&lt;` and `&gt;` in the output, rather than a live element.

## Scope

`{name}` in prose reads a Krasl binding. The same token inside a fenced code block, an inline code span, or an HTML comment stays as written.

```krasl
let title = "Krasl handbook"
let intro = md'''
# {title}

The command is `{title}` in prose and `code` in `inline code`.
'''
```

The heading text is the binding. A `{title}` inside backticks is left unchanged.

## File import

```krasl
use md "./intro.md" as intro
use markdown "./intro.markdown" as intro
```

The value is the rendered HTML. Named imports are a compile error. The file does not close over the Krasl module.
