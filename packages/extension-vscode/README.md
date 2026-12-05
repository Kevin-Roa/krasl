# Krasl for VS Code

Language support for [Krasl](https://github.com/krasl/krasl), the polyglot scripting language. It covers `.krasl` and `.kr` files, including the Python, R, Lua, JavaScript, TypeScript and JSX embedded in them.

## Features

### Language server

- **Diagnostics.** Syntax and compile errors come from the real Krasl compiler as you type, for example a missing `)` or reassigning a `let` binding.
- **Completion:**
  - names in scope: `let`/`var` bindings, functions, classes, parameters, loop and `catch` variables, match-arm bindings, `use` aliases and imported names, and names defined by embedded blocks (`py { x = 1 }` makes `x` available)
  - the prelude (`print`, `len`, `sorted`, …) with signatures and docs
  - keywords and language tags
  - snippets for `fn`, `if`, `for`, `match`, `try`, `class`, `use`, `py { }` blocks and more
  - `self.` lists the class's fields and methods (including inherited ones and fields assigned through `init(self.x)` or `self.x = …`)
  - `alias.` lists the exports of an imported Krasl module
- **Hover.** Shows builtin documentation, or a symbol's kind, signature and declaration line. For imported names it shows the declaration in the other file.
- **Go to definition.** Works for local and top-level declarations, class members via `self.x`, names defined by embedded code, and names imported from other `.krasl` files (it opens the declaration there). On a `use "./file"` spec it opens that file, which also works for `.py`, `.R` and `.lua` files.
- **Outline / document symbols.** Lists top-level declarations, classes with their members, and nested functions.
- **Signature help.** Covers user functions, class constructors (`init`), methods called on `self.` and builtins. Named arguments (`f(x, sep=…)`) select the matching parameter.

The server keeps working on half-typed code. The compiler only produces the diagnostics. Every other feature uses a separate, forgiving analysis built on the compiler's own lexer, which recovers from errors.

### Embedded languages (request forwarding)

Inside embedded foreign code, the extension asks the extension installed for that language for completions, hovers, signature help and definitions:

- `py { }`, `py> …` and ``py`…` ``
- the same three forms for `r`, `lua`, `js`, `ts`, `jsx` and `tsx`
- foreign function bodies such as `fn f(x) py { … }`

It works like this:

1. The server extracts all embedded code of that language from the file into a virtual document under the `krasl-embedded:` scheme. Code is dedented, and function bodies are wrapped in a function that declares the Krasl parameters.
2. VS Code's built-in `vscode.execute*Provider` commands run on that virtual document.
3. The results are mapped back into the Krasl file.

Krasl variables that are passed into the block are completed as well.

Forwarding only works when the other language's extension handles documents with a custom URI scheme:

- The built-in TypeScript/JavaScript support does, at least for syntax-level and in-file completions.
- Some extensions (for example Pylance) only serve `file:` documents, so inside a `py` block you may only get Krasl names.

### Highlighting

- **String interpolation.** In `"…{expr}…"` and `"""…{expr}…"""`, the expression is highlighted as Krasl code: braces, nested strings and inline foreign code such as `"{js`new Date().getFullYear()`}"`. Format specs like `{price:.2f}` and `{n:>8}` get their own scope. `\{` is a literal brace. `'…'`, `'''…'''` and `` `raw` `` strings never interpolate.
- **Language-tagged multi-line strings.** Write the tag right after the opening quotes, like a Markdown fence, and the body is highlighted in that language:

  ```krasl
  let q = """sql
    SELECT * FROM users WHERE id = {user_id}
    """
  let style = '''css
    a { color: red }
    '''
  ```

  Tags: `sql`, `html`, `css`, `scss`, `json`, `jsonc`, `yaml`, `toml`, `xml`, `svg`, `markdown`/`md`, `graphql`/`gql`, `sh`/`bash`/`shell`, `powershell`/`ps1`, `regex`, `dockerfile`, `ini`, `c`, `cpp`, `rust`, `go`, `java`, `csharp`, `python`/`py`, `r`, `lua`, `js`, `ts`, `jsx`, `tsx` and `krasl`.
  - `"""` bodies still interpolate `{expr}`, and that is highlighted on top of the embedded language, even inside its comments.
  - `'''` bodies are raw.
  - A language needs a grammar to be highlighted. The grammars for TOML and GraphQL come from extensions. When a grammar is missing, the body shows as a plain string.
- **Embedded code.** Blocks, lines and inline expressions are highlighted with each language's grammar. VS Code also uses that language's comment toggling and bracket rules inside them. `if r { }` is correctly read as a condition, not an R block.

## Settings

| setting | default | |
|---|---|---|
| `krasl.diagnostics.enable` | `true` | Report compiler errors as you type. |
| `krasl.diagnostics.delay` | `250` | Milliseconds to wait after an edit before re-checking. |
| `krasl.completion.snippets` | `true` | Offer snippets in completion. |
| `krasl.embedded.forwarding` | `true` | Forward requests inside embedded code to that language's extension. |
| `krasl.trace.server` | `"off"` | Log LSP traffic to *Output › Krasl Language Server*. |

Command: **Krasl: Restart Language Server**.

## Development

The extension is the `@krasl/extension-vscode` workspace of the Krasl monorepo. Run these from the repository root, or drop the `-w` flag inside `packages/extension-vscode`:

```sh
npm run build -w @krasl/extension-vscode          # bundle dist/extension.js + dist/server.js (minified, no source maps)
npm run build:dev -w @krasl/extension-vscode      # same with source maps; `watch` rebuilds on change
npm run typecheck -w @krasl/extension-vscode      # tsc --noEmit, strict
npm test -w @krasl/extension-vscode               # build, then grammar tests + language-server smoke test
npm run package -w @krasl/extension-vscode        # krasl-vscode-<version>.vsix in this folder
npm run install-local -w @krasl/extension-vscode  # code --install-extension <vsix> --force
```

- **Sources.**
  - `src/client/extension.ts`: starts the server and does the request forwarding.
  - `src/server/server.ts`: LSP handlers.
  - `src/server/analyzer.ts`: scopes and symbols.
  - `src/server/embedded.ts`: virtual documents for embedded code.
  - `src/server/builtins.ts`: prelude docs.
- **Bundling.** esbuild bundles the client and the server, and includes `@krasl/krasl`'s compiler in the server, so the `.vsix` has no runtime dependencies.
- **Grammar.** `syntaxes/krasl.tmLanguage.json` is generated by `scripts/build-grammar.mjs`, which also writes the `embeddedLanguages` map in `package.json`. Edit the script, then run `npm run grammar`. `npm run grammar:check` fails when the generated files are stale.
- **Tests:**
  - `test/grammar.test.mjs` tokenizes snippets, plus every `.krasl` file in the repo, with shiki's copy of `vscode-textmate` and the Oniguruma engine, so it uses the same regex engine as VS Code.
  - `test/server.test.mjs` starts `dist/server.js` over stdio and checks diagnostics, completion, hover, definition (also across files), signature help, symbols, embedded documents, and robustness on garbage input.
- **Packaging.** `vsce` refuses scoped package names. `scripts/package.mjs` therefore copies only the files listed in `.vscodeignore` (dist, syntaxes, language configuration, icon, README, LICENSE) into a temporary folder. It writes a `package.json` there named `krasl-vscode`, without scripts or dependencies, and runs `vsce package --no-dependencies`.
- **Debugging the server.** In a dev build, the server accepts an inspector on port 6009 when the extension runs in debug mode.
