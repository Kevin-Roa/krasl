# Editor support

The Krasl extension for VS Code (`krasl.krasl-vscode`, from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=krasl.krasl-vscode) and Open VSX) covers `.krasl` and `.kr` files, including the Python, R, Lua, JavaScript, TypeScript and JSX embedded in them. It has two parts: a TextMate grammar for highlighting and a language server for everything else.

Install it from the [Marketplace page](https://marketplace.visualstudio.com/items?itemName=krasl.krasl-vscode), from the Extensions view (search for "Krasl"), or from the command line:

```sh
code --install-extension krasl.krasl-vscode
```

Each release also attaches the `.vsix` file to its [GitHub release](https://github.com/Kevin-Roa/krasl/releases), for offline installs (`code --install-extension krasl-vscode-<version>.vsix`).

## Language server

The server keeps working on half-typed code. Compile errors come from the compiler. Everything else comes from the Krasl [type system](types.md) (`@krasl/krasl/types`): a forgiving analysis built on the compiler's lexer, plus type inference that parses one expression at a time, so one broken line doesn't switch the editor off. The editor reports exactly what `krasl check` reports.

### Types

Types are optional. The editor uses your annotations, infers the rest, and shows `unknown` when it can't tell:

```krasl
let person = {name: "Ada", age: 36}      # {name: str, age: int}, and person. completes name and age
let doubled = [1, 2, 3].map(x => x * 2)  # list[int]
let rex = Dog("Rex")                      # Dog: fields from init(self.x) and self.x = ..., methods
let n: int = 5                            # an annotation wins over inference
```

Inference covers:

- literals and operators
- the prelude (`len` gives `int`, `keys` gives `list[str]`)
- calls to your own functions, including generic ones (`first([1, 2])` is `int?`)
- class instances, loop variables, destructuring and match bindings
- lambda parameters passed to `map`, `filter`, `sorted(key=...)` or any typed parameter
- JavaScript globals

Hovering a variable shows its type at that point, narrowed by the surrounding `if` / `is` / `nil` checks.

### Features

- **Diagnostics:**
  - compile errors from the compiler, as you type
  - unused variables, functions and imports, shown faded
  - type errors (`krasl.typeCheck`), the same as `krasl check`: values that don't match their declared types, wrong arguments, missing and unknown properties, possibly-`nil` members, impossible operators, bad assertions, `implements` and missing returns. See [Checking](types.md#checking) for the modes and the list of checks. `basic` (the default) reports only what is certainly wrong; `strict` adds undeclared names, possibly-`nil` values everywhere, and more.
- **Completion:**
  - names in scope, the prelude, keywords, language tags and snippets
  - in type positions (`let x: |`, `-> |`, `as |`): classes, type aliases, interfaces, type parameters, the builtin types and JavaScript types
  - members after `.` from the inferred type: dict keys, class members, Krasl's Python-style string methods plus the JavaScript ones, module exports, `Math.`, `console.`, `JSON.`, `document.`, `process.`, and so on
  - JavaScript globals
  - file paths in `use "./..."` and npm package names in `use js "..."`
- **Hover:** shows `name: type` for every declaration (narrowed where it's used), the expansion of a type alias, the members of an interface, builtin docs, JavaScript globals, and what a `use` statement imports.
- **Signature help** for your functions, constructors, methods, builtins and JavaScript functions.
- **Inlay hints:** inferred types after `let`/`var` names and parameter names at call sites. Each can be turned off.
- **Navigation:**
  - **go to definition**, **find all references**, **highlights** (read/write) and **rename**, across all `.krasl` files in the workspace. Names in types count: renaming an interface updates every annotation that uses it. An exported name is followed into every file that imports it, including `alias.name` uses. Class members are followed through `self.x`. Names read by embedded code (`py { print(total) }`) are renamed too. Built-ins and JavaScript globals can't be renamed.
  - **call hierarchy**, **outline** and **workspace symbols** (Ctrl+T)
- **Semantic highlighting** tells apart parameters, functions, classes, methods, type aliases, interfaces, type parameters, builtin types, builtins, JavaScript globals and names defined by embedded code. `let` bindings are marked read-only, since they can't be reassigned; `var` bindings aren't.
- **Code actions:**
  - turn a reassigned `let` into `var`
  - remove an unused import, variable or function, or prefix it with `_`
  - add a missing `use "./module" { name }` when another file in the workspace exports the name
  - add `type` to an import of a type (`use "./shapes" { type Point }`)
  - turn `"a" + x + "b"` into `"a{x}b"`
- **Formatting** (Format Document) only changes indentation (from bracket nesting) and trailing whitespace. It never touches strings, embedded code or block comments, and formatting twice gives the same result.
- **Folding**, **smart selection**, clickable `use "./file"` paths, a **Run file** code lens and ▶ button (**Krasl: Run File** runs `krasl run <file>` in a terminal), and a status item that lists the embedded languages a file uses.

### JavaScript globals

Krasl compiles to JavaScript, so every JavaScript global is available: `Math`, `JSON`, `console`, `fetch`, `Promise`, `Map`, `setTimeout`, `URL`, `document` and `window` in browsers, `process` in Node.js, and so on. The editor completes and documents them, and types their members from TypeScript's own library declarations (ES2023, DOM and Node.js). It never reports them as undefined.

## Inside embedded code

Inside foreign code (`py { }`, `py> ...`, ``py`...` ``, the same forms for `r`, `lua`, `js`, `ts`, `jsx` and `tsx`, and foreign function bodies such as `fn f(x) py { ... }`), the extension asks the extension installed for that language for completions, hovers, signature help and definitions:

1. The server copies all the embedded code of that language into a virtual document (under the `krasl-embedded:` scheme). Code is dedented, and function bodies are wrapped in a function that declares the Krasl parameters.
2. VS Code runs that language's providers on the virtual document.
3. The results are mapped back into the Krasl file. Krasl variables that the block reads are completed too.

This works best with VS Code's built-in TypeScript and JavaScript support. It depends on the other extension accepting documents that aren't files on disk. Some don't (Pylance, for example, only serves `file:` documents), so inside a `py` block you may only get Krasl names.

## Language plugin embeds

The extension reads each project's [language plugin configuration](language-plugins.md) in a trusted workspace. It uses registered IDs and aliases for snippets, tag hovers, and the language status item. The compiler validates embeds and reports plugin errors in the original source. Saving `krasl.config.js`, `.mjs`, or `.cjs` refreshes the plugin list and diagnostics. Use **Krasl: Restart Language Server** after changing code in an imported plugin module.

The built-in formats have TextMate highlighting. The extension highlights custom tags and forwards requests inside their bodies using the language mode selected by the plugin. Each embed gets a separate virtual document, with its original whitespace preserved. Forwarding works with providers that accept virtual documents for that language.

A custom plugin can specify an editor language ID and file extension with `editor: { languageId: 'jsonc', extension: '.jsonc' }` on its descriptor. The extension uses the plugin ID as the language mode when it has no known format mapping or `editor` metadata.

In Restricted Mode, the extension provides syntax highlighting and forwarding for known formats. Executable project configs and plugin diagnostics require workspace trust. Register editor-visible plugins in a Krasl config file.

## Highlighting

- **Embedded code** in blocks, lines and inline expressions is highlighted with each language's own grammar, and VS Code uses that language's comment toggling and bracket rules inside it. `if r { }` is read as a condition, not an R block.
- **String interpolation.** In `"...{expr}..."` and `"""...{expr}..."""`, the expression is highlighted as Krasl code, including nested strings and inline foreign code such as `"{js`new Date().getFullYear()`}"`. Format specs like `{price:.2f}` get their own color. `'...'`, `'''...'''` and `` `raw` `` strings never interpolate.
- **[Language-tagged strings](language.md#language-tagged-strings)** such as `"""sql` and `'''css` are highlighted in the tagged language. Supported tags: `sql`, `html`, `css`, `scss`, `json`, `jsonc`, `yaml`, `toml`, `xml`, `svg`, `markdown`/`md`, `graphql`/`gql`, `sh`/`bash`/`shell`, `powershell`/`ps1`, `regex`, `dockerfile`, `ini`, `c`, `cpp`, `rust`, `go`, `java`, `csharp`, `python`/`py`, `r`, `lua`, `js`, `ts`, `jsx`, `tsx` and `krasl`. A language needs a grammar installed: TOML and GraphQL come from extensions, and without a grammar the body shows as a plain string.

```krasl
let user_id = 42
let q = """sql
  SELECT * FROM users WHERE id = {user_id}
  """
```

### One grammar for the editor and this site

The grammar file is `packages/extension-vscode/syntaxes/krasl.tmLanguage.json`, generated by `packages/extension-vscode/scripts/build-grammar.mjs`. This documentation site highlights code with [Shiki](https://shiki.style) running that same file, so the site and your editor always color Krasl the same way. Other tools that read TextMate grammars (Shiki, GitHub-style highlighters, many editors) can use it too.

## Settings

| setting | default | |
|---|---|---|
| `krasl.diagnostics.enable` | `true` | Report errors and warnings as you type. |
| `krasl.diagnostics.delay` | `250` | Milliseconds to wait after an edit before checking again. |
| `krasl.diagnostics.unused` | `true` | Fade unused variables, functions and imports. |
| `krasl.typeCheck` | `"basic"` | `off`, `basic` (only certain mistakes) or `strict`. See [Checking](types.md#checking). |
| `krasl.completion.snippets` | `true` | Offer snippets in completion. |
| `krasl.completion.jsGlobals` | `true` | Offer JavaScript globals in completion. |
| `krasl.inlayHints.types` | `true` | Show inferred types after `let`/`var` names. |
| `krasl.inlayHints.parameterNames` | `true` | Show parameter names at call sites. |
| `krasl.format.enable` | `true` | Enable Format Document. |
| `krasl.codeLens.run` | `true` | Show the *Run file* code lens. |
| `krasl.run.command` | `""` | Command for *Krasl: Run File*. By default it uses a local `krasl` install, else `npx`. |
| `krasl.embedded.forwarding` | `true` | Forward requests inside embedded code to that language's extension. |
| `krasl.trace.server` | `"off"` | Log language server traffic to *Output › Krasl Language Server*. |

If the server gets stuck, run **Krasl: Restart Language Server** from the command palette.

## Other editors

The language server is bundled inside the extension and isn't published as a separate package yet. Editors that read TextMate grammars can use `krasl.tmLanguage.json` for highlighting. For checking from any editor or script, `krasl check file.krasl` prints errors with line and column.

To work on the extension itself, see the [extension README](https://github.com/Kevin-Roa/krasl/blob/main/packages/extension-vscode/README.md).
