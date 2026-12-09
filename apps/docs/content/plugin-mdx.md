# MDX

`@krasl/lang-mdx` compiles trusted MDX into a component. The tag is `mdx`. A path with no extension resolves to `.mdx`. The value is the document's default component.

## Install

```js
import mdx from '@krasl/lang-mdx'

export default { languagePlugins: [mdx] }
```

Compilation needs Node, or a bundler running on Node. The browser compiler reports that MDX needs the Node compiler or a bundler. A browser bundle still works when the bundler compiles the Krasl file on Node. The component uses the JSX import source from the Krasl config, which defaults to `react`. The project needs that package, and rendering the result needs a matching renderer such as `react-dom`.

## Embed

```krasl
# playground: no (MDX requires a Node compiler host)
use js "react-dom/server" {renderToStaticMarkup}
let Page = mdx'''
# Welcome

There are {1 + 2} places left.
'''
print(renderToStaticMarkup(jsx> <Page />))
```

`Page` is a function component. Named exports written in the MDX stay inside the document. They are not Krasl bindings. Static `import` declarations in the MDX are hoisted into the compiled Krasl module and resolve from that module, through `resolveImport` when the compiler is given one. JSX in the MDX uses the same provider as `jsx` and `tsx` blocks.

A compile error from the MDX compiler points at the character in the embed.

## Scope

Expressions in `{` `}` are JavaScript. A free name that is a Krasl binding is passed into the component. `{title}` reads the binding. `{user.name}` passes `user` and then reads the property in JavaScript. Words in the prose are Markdown text, so they do not read Krasl bindings. Imports and locals declared in the MDX hide a Krasl binding of the same name inside the document.

```krasl
# playground: no (MDX requires a Node compiler host)
let title = "Krasl handbook"
let Page = mdx'''
# {title}
'''
```

## File import

```krasl
# playground: no (MDX requires a Node compiler host)
use mdx "./Page.mdx" as Page
```

The alias is the default component. Named Krasl imports are a compile error, because the file compiles to one component rather than a dict of keys. Imports inside `Page.mdx` still resolve from that file's module. The file does not close over bindings in the Krasl module. Pass those values as props.
