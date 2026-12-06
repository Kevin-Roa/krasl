# @krasl/lang-jsx

Provides the JSX scanner and transform used by Krasl. The standard compiler includes JSX support automatically. It preserves the line, brace-block, and inline forms and uses React by default.

```krasl
let greeting = jsx> <strong>Hello</strong>
```

Set the compiler or bundler's `jsxImportSource` option to select a compatible provider.
