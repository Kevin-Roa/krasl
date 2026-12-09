# JSX

`@krasl/lang-jsx` is the JSX scanner and transform used by Krasl. The standard compiler includes it, so a project does not add the package to `languagePlugins`. The tag is `jsx`. It compiles to JavaScript that calls `createElement`, and the value is a React element when the JSX provider is React.

The [React & JSX](react.md) page covers components, inference, and server rendering. This page covers the plugin's forms and how names from Krasl scope are read.

## Forms

`jsx` uses the same line, block, inline, and function-body forms as JavaScript. There is no triple-quoted `jsx'''` embed. That syntax is reserved for the opt-in format plugins.

```krasl
let greeting = jsx> <strong>Hello</strong>

fn Badge({text}) jsx {
  return <b>{text}</b>
}

let icon = jsx`<Icon name="star" />`
```

A trailing `jsx { ... }` that holds one expression is the function's return value. A block with several statements returns its last expression, or an explicit `return`. Inside `{` `}`, the expression is JavaScript, because JSX is JavaScript.

## Scope

Krasl bindings in scope are JavaScript bindings in the generated element. `{format_price(item)}` calls the Krasl function. `{user.name}` reads the Krasl value `user` and then the property. A JSX tag that starts with a capital letter, such as `<Header />`, also reads a Krasl component of that name.

Import a JSX module as JavaScript:

```krasl
use js "./Button.jsx" { Button }
```

`use jsx "./Button.jsx"` is the same import. `jsx` is an alias of the JavaScript language for `use`, not a compile-time data file.

## Provider

The compiler option `jsxImportSource` selects the package that provides `createElement` and `Fragment`. It defaults to `react`. Bundlers pass the same option through the Krasl plugin. A custom transform can replace the built-in one. See [React & JSX](react.md#setup).

Set `languages.typescript.transform` to turn the transform off. `jsx` and `tsx` blocks then fail at compile time.
