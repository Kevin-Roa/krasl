# Krasl language plugin plan

Introduce a public language plugin API and ship eleven packages. Prove the public API with JSON, then extract JSX and TSX to verify that it preserves existing syntax and behavior. Add the remaining data, stylesheet, markup, and document formats without adding their dependencies to Krasl's default compiler or runtime.

See [language plugin progress](LANGUAGE_PLUGIN_PROGRESS.md) for implementation status and decisions.

## Architecture before the migration

| Area | Current design | Planned change |
| --- | --- | --- |
| Syntax | [Lexer](packages/krasl/src/compiler/lexer.ts), [parser](packages/krasl/src/compiler/parser.ts), and [foreign scanner](packages/krasl/src/compiler/foreign.ts) share fixed aliases. JSX and TSX become JS and TS nodes with a JSX flag. | Resolve syntax through a registry, carry the canonical plugin ID and source span, and preserve the built-in aliases and AST compatibility at public boundaries. |
| Compilation | [Validation](packages/krasl/src/compiler/compile.ts) walks the AST for foreign languages. [Code generation](packages/krasl/src/compiler/codegen.ts) owns JSX transforms and runtime imports. | Dispatch plugin nodes through the registry. Keep host-language code generation and source maps in the compiler. Preserve the existing meaning of `CompileResult.langs` and report plugin usage separately. |
| Entry points | [Configuration](packages/krasl/src/config/normalize.ts), the [Node loader](packages/krasl/src/loader.ts), [shared bundler integration](packages-internal/unplugin/src/index.js), and [browser compiler](packages/krasl/src/browser.ts) prepare options independently. | Share registry preparation across entry points. Load executable transforms where each host can support them and keep synchronous APIs synchronous. |
| Tooling | The [analyzer](packages/krasl/src/types/analyzer.ts) reads foreign tokens directly. The [editor](packages/extension-vscode) and [docs](apps/docs/content/architecture.md#syntax-highlighting) share a generated TextMate grammar. | Use the same syntax metadata for compilation and analysis. Generate highlighting for first-party embeds and keep grammar metadata usable without importing compiler plugins. |

## Proposed plugin contract

- Expose a typed, versioned descriptor and registry factory through `@krasl/krasl/language`. A descriptor supplies its ID, aliases, an optional result type, and either a transform or a loader. Its transform receives the embedded source, location, filename, compiler host, and target. Configurable plugins can provide factories that capture their own validated options. Keep internal AST and code generator classes outside the public contract.
- Scope each registry to a configured compiler or project. Resolve alias and built-in name collisions when the registry is created, reject incompatible API versions, and pass the same registry through nested parses and checks. Preserve the public scanner helpers and their behavior for existing callers.
- Start with compiler-owned result shapes for static text or data and generated JavaScript. Let transforms report structured diagnostics, imports, and file dependencies. The compiler owns JavaScript serialization, import resolution, and source-map assembly. Add a result type hint where a plugin has a stable output type.
- Preserve the existing `jsx` and `tsx` line, brace-block, and backtick forms wherever they work today. Use explicit raw embeds for the nine new formats. The language tag comes before either triple quote delimiter, and the closing delimiter goes on its own line. The body preserves indentation. A document containing one delimiter on its own line can use the other. Existing forms such as `'''json` remain highlighting-only strings. Leave direct imports of standalone language files outside the first release.
- Accept explicit plugin descriptors or loaders in programmatic options and trusted JS configuration. Keep JSON configuration and package.json declarative in the first release. Never resolve a package from a source tag or execute project plugins during an editor or MCP scan without the host's existing trust or opt-in decision. Tooling can still provide syntax and generic types from declarative metadata.
- Separate syntax registration from transform loading. Keep `parse()` and `compile()` synchronous, with prepared synchronous hooks where needed. Async entry points load only the transforms referenced by the parsed program and reuse the AST. A sync caller that needs an unavailable transform receives a positioned error with the relevant preparation API.
- Test the actual loader path for transitive `.krasl` imports. Off-thread Node hooks cannot receive functions through structured clone. Provide reloadable descriptors or reopen trusted config at its original path when needed, and diagnose unsupported programmatic configurations. Exercise the supported Node versions before selecting the loading mechanism.

## Package behavior

These are proposed first-release behaviors. Each package should document its input, output, supported entry points, and diagnostic behavior.

| Package | Embedded result and scope |
| --- | --- |
| `@krasl/lang-jsx` | Preserve JSX output, React default, alternate `jsxImportSource`, custom transform options, and function-body behavior. |
| `@krasl/lang-tsx` | Preserve the same JSX behavior with TypeScript stripping. Share the JSX transform integration and preserve plain `ts` support. |
| `@krasl/lang-json` | Parse strict JSON into Krasl-accessible JS values. Use it to prove the full third-party plugin path. |
| `@krasl/lang-yaml` | Parse one YAML document into data with a documented schema, duplicate-key policy, and limits on alias expansion. |
| `@krasl/lang-toml` | Parse TOML into data. Define date/time and large-integer representations before standardizing serialization. |
| `@krasl/lang-css` | Validate CSS and return stylesheet text. |
| `@krasl/lang-scss` | Compile SCSS to CSS text. Resolve supported Sass imports from the source file and report dependencies to the host for rebuilds. Start with Node and bundler support. |
| `@krasl/lang-html` | Parse or validate HTML fragments and return markup text under a documented error policy. |
| `@krasl/lang-svg` | Validate SVG with XML-aware handling and return markup text. Disable external entity and resource resolution during validation. |
| `@krasl/lang-md` | Render Markdown to HTML text with a documented dialect and raw HTML policy. |
| `@krasl/lang-mdx` | Compile trusted MDX source into a component, with imports resolved by the host. Start with Node and bundler support and verify JSX provider integration and source maps. |

Return styles and markup as values. Document how to consume them and, for untrusted markup, where sanitization belongs. Make browser compiler support an explicit package capability and deliver target-specific diagnostics for unsupported transforms.

## Implementation order

1. **Baseline and compatibility.** Inventory public APIs, AST consumers, JSX/TSX behavior, and browser artifacts. Capture existing compiler, loader, bundler, and example results. Add repeatable compile-time and bundle-size measurements. Write down the supported syntax and host matrix.
2. **Registry and vertical slice.** Add registration, validation, syntax discovery, and per-node dispatch. Wire the compiler, configuration, CLI, Node loader, browser compiler, and shared unplugin. Use JSON as the first opt-in package to prove that an external plugin works without modifying compiler code. Cover diagnostics, offsets after dedent, missing transforms, and nested parses.
3. **Extract JSX and TSX.** Move scanner extensions and transform integration into their packages. Keep defaults available through the existing compiler and browser entry points while preserving the lightweight compiler entry point. Verify `loadTsTransform()`, `tsTransform`, config aliases and disabling behavior, plain TS, JSX provider resolution, type-only imports, and expression and function body semantics. Avoid a dependency cycle by keeping plugin API compatibility references type-only where possible and sharing compiler-neutral helpers. Test packed packages before switching defaults over.
4. **Add data, stylesheets, and markup.** Ship YAML and TOML through the static data path, then CSS, SCSS, HTML, and SVG through the text path. Use maintained format implementations. Verify literal fidelity, syntax errors at original source positions, and rebuilds when a Sass import changes.
5. **Add Markdown and MDX.** Keep Markdown rendering separate from MDX compilation. Use MDX to validate module imports, generated JavaScript, JSX provider settings, and diagnostics across source maps.
6. **Tooling and release.** Thread the registry through type analysis and supported CLI, editor, and MCP flows as each package lands. Finish completion, highlighting, and usage docs. Verify changesets, npm tarballs, workspace dependency order, browser chunks, and the existing bundler adapter suite. Publish the plugin API, JSX/TSX compatibility packages, and corresponding core update together.

## Performance and release checks

- Record cold compiler import, warm parse/compile throughput, peak memory on larger embeds, and first-use versus repeated plugin cost. Measure plain Krasl, JSX/TSX, mixed embeds, and representative larger inputs on the same Node version and machine. Compare medians over repeat runs and investigate regressions above a provisional 5% on the plain compile path.
- Keep lookup constant-time and reuse the resolved registry across a build. Use one transform per embed per compilation and coalesce concurrent loads. Measure before introducing transform caches. If caching is warranted, bound it and key it by source, target, plugin version and options, plus dependency state where relevant.
- Compare minified and gzip sizes of the browser compiler and compiled app startup chunks. Verify that unused optional parsers and transforms are absent from startup code and that generated apps contain compiler dependencies only when their emitted code needs them.
- Run `npm test`, `npm run typecheck`, and `npm run docs:build`. Cover the sync Node hook, its off-thread fallback, transitive modules, browser async loading, bundled output, and published tarball imports. Verify plugin conflicts, disabled behavior, diagnostics with source positions, and concurrent builds with different registries.
- Ship when all eleven packages have a documented working example, existing JSX and TSX programs pass through their default paths, and a fixture plugin outside the Krasl workspaces compiles through the public API without internal imports.
