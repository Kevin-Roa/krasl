# React & JSX

Krasl has two extra language tags for markup, `jsx` and `tsx`. Like `js` and `ts`, they compile inline, so JSX inside a Krasl file is ordinary React code with full access to Krasl variables and functions. This documentation site is written that way: every component is a `.krasl` file. The [JSX](plugin-jsx.md) and [TSX](plugin-tsx.md) packages supply that support and are included in the standard compiler.

## A component

```krasl
use js "react" {useState}

export fn Counter({label = "clicks"}) {
  let [count, setCount] = useState(0)
  let parity = if count % 2 == 0 { "even" } else { "odd" }
  jsx {
    <button onClick={() => setCount(count + 1)}>
      {count} {label} ({parity})
    </button>
  }
}
```

The logic is Krasl and the markup is JSX. A trailing `jsx { ... }` that holds one expression becomes the function's return value, just like the last expression of any Krasl function.

## Forms

| form | example | use it for |
|---|---|---|
| block | `jsx { <Card title={t} /> }` | the markup a component returns |
| inline | `` let icon = jsx`<Icon name="star" />` `` | small elements in Krasl expressions |
| function body | `fn Badge(p) jsx { return <b>{p.text}</b> }` | components written fully in JSX |
| TypeScript | `tsx { const n: number = items.length; return <p>{n}</p> }` | typed markup |

Inside the braces of a JSX expression, `{...}`, the code is JavaScript, because JSX is JavaScript. Krasl names are in scope, so `{format_price(item)}` calls a Krasl function. A block with several statements gives back its last expression, or you can use `return`.

## Types

Both `jsx` and `tsx` infer `JSX.Element` for markup, including fragments. With React, this type describes the value's `type`, `props`, and `key` fields. For a literal element, Krasl can infer the intrinsic tag name and the types of props whose values it can resolve.

```krasl
fn submit_button(label: str) -> JSX.Element {
  jsx { <button type="submit">{label}</button> }
}
let input = jsx`<input disabled value="ready" />`
let disabled: bool = input.props.disabled
```

Use `JSX.Element` for JSX values and DOM types such as `HTMLElement` for mounted DOM nodes. If you configure a different JSX runtime, Krasl can use its declared `JSX.Element` or `createElement` return type. Complex JavaScript expressions inside JSX can remain dynamically typed.

## Mixing in other languages

Components can compute with any language. Here R fits a trend line and the result goes straight into the markup:

```krasl
fn trend(xs) r { unname(coef(lm(xs ~ seq_along(xs)))[2]) }

export fn Trend({data}) {
  let slope = trend(data)
  jsx { <span className={slope > 0 ? "up" : "down"}>{slope.toFixed(2)} / day</span> }
}
```

In a browser build R runs asynchronously, so call R from an effect or an event handler, not during render. Lua and Python (Pyodide) are synchronous after they load.

## Setup

JSX needs `react` installed (or another library with `createElement` and `Fragment`):

```js
// vite.config.js
import krasl from '@krasl/plugin-vite'
export default { plugins: [krasl({ jsxImportSource: 'react' })] }   // 'preact' also works
```

The compiler emits the classic runtime, `__jsx.createElement(...)`, and imports the library itself, so you don't have to import React for JSX.

## Server rendering

The same components render on the server with the Node runtime:

```krasl
use js "react-dom/server" {renderToStaticMarkup}
use "./Counter" {Counter}

print(renderToStaticMarkup(jsx`<Counter label="visits" />`))
```
