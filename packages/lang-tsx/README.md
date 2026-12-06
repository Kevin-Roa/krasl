# @krasl/lang-tsx

Provides the TSX profile for Krasl's JSX scanner and transform. The standard compiler includes TSX support automatically alongside TypeScript.

```krasl
let greeting = tsx> <strong>Hello {"Ada" as string}</strong>
```

Set the compiler or bundler's `jsxImportSource` option to select a compatible provider.
