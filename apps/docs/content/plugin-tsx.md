# TSX

`@krasl/lang-tsx` is the TypeScript profile of Krasl's JSX transform. The standard compiler includes it together with [JSX](plugin-jsx.md), so a project does not add the package to `languagePlugins`. The tag is `tsx`. Markup is type-checked as TypeScript and then compiled like `jsx`.

The [React & JSX](react.md) page covers components and `JSX.Element`. This page covers what `tsx` adds.

## Forms

`tsx` accepts a line, a block, an inline expression, and a function body. Type annotations, `as` casts, and `satisfies` are TypeScript and are erased in the JavaScript output.

```krasl
let greeting = tsx> <strong>Hello {"Ada" as string}</strong>

fn submit_button(label: str) -> JSX.Element {
  tsx { <button type="submit">{label}</button> }
}
```

A `tsx` block can also contain ordinary TypeScript statements and return an element:

```krasl
let view = tsx {
  const n: number = items.length
  return <p>{n}</p>
}
```

## Scope

Names follow the TypeScript and JSX rules, which are the same capture rules as [JSX](plugin-jsx.md#scope). A Krasl binding used in `{label}` or in a TypeScript expression is that binding. Type-only names stay in the type position and are erased. A capital JSX tag reads a Krasl component.

Import a TSX module as TypeScript:

```krasl
use ts "./Button.tsx" { Button }
```

`use tsx "./Button.tsx"` is that TypeScript import. The file is loaded by the TypeScript module resolver, not compiled as a Krasl data file.

## Provider and transform

`tsx` uses the same `jsxImportSource` as `jsx`. The default is `react`. The TypeScript and JSX transform defaults to sucrase. In the browser compiler it loads on first use, so `compileAsync` or `loadTsTransform()` prepares it. `languages.typescript.transform` can supply a different transform or disable `ts`, `tsx`, and `jsx` together.
