---
"@krasl/krasl": minor
"@krasl/extension-vscode": patch
"@krasl/lang-css": patch
"@krasl/lang-html": patch
"@krasl/lang-json": patch
"@krasl/lang-md": patch
"@krasl/lang-mdx": patch
"@krasl/lang-scss": patch
"@krasl/lang-svg": patch
"@krasl/lang-toml": patch
"@krasl/lang-yaml": patch
---

Language plugins accept file imports and the same block, line, expression, and function-body forms as the built-in languages. Embeds can read Krasl bindings using each language's own identifier rules. Importing a data file, as in `use json "./settings.json" { title, draft }`, exposes those fields and their types to the checker and the editor. JSX and TSX tags complete component props and intrinsic element attributes.
