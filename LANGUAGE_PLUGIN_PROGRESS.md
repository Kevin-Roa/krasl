# Krasl language plugin progress

Implementation and local verification completed on 2026-12-05. See the [language plugin plan](LANGUAGE_PLUGIN_PLAN.md) for the architecture and package scope.

| Milestone | Status | Result |
| --- | --- | --- |
| Compatibility baseline | Complete | Ran compiler, configuration, and type tests before the migration and benchmarked the unchanged compiler from `HEAD`. |
| Public registry and `@krasl/lang-json` | Complete | Added a versioned registry with scoped registration, sync transforms, and coalesced async loading. Verified source diagnostics, config registration, and transitive Node imports. |
| `@krasl/lang-jsx` and `@krasl/lang-tsx` | Complete | Moved JSX scanning and the shared transform into packages. Verified existing syntax, custom transforms, and provider resolution through the standard compiler. |
| `@krasl/lang-yaml` and `@krasl/lang-toml` | Complete | Verified strict keys and alias handling for YAML and documented TOML date and large-integer representations. |
| `@krasl/lang-css`, `@krasl/lang-scss`, `@krasl/lang-html`, and `@krasl/lang-svg` | Complete | Verified validation, text output, and Sass dependency registration in Vite. |
| `@krasl/lang-md` and `@krasl/lang-mdx` | Complete | Verified CommonMark output and MDX components, import resolution, and generated line mappings. |
| Tooling and docs | Complete | Updated the configuration and language docs, package examples, editor grammar, snippets, formatting, and type-check integration. |
| Release preparation | Complete | Added a changeset and installed npm tarballs into a clean consumer. Compiled with all eleven packages and a fixture plugin that used only the public API. |

## Verified behavior

- `npm test` passed with 189 tests passing and one platform-specific skip. Windows R needed the process-local locale `English_United States.utf8` for this run.
- `npm run typecheck`, `npm run docs:build`, and `npm run changeset -- status` passed. The language plugin tests also passed on Node 20.20.2, which exercises the off-thread loader, and Node 26.2.0, which uses synchronous hooks.
- Explicit raw embeds accept either triple-quote delimiter and preserve body indentation. The existing quote-first tagged strings keep their highlighting behavior.
- SCSS and MDX require a Node compiler host. They can target the browser through a bundler. The other formats can also compile directly in the browser compiler.
- The editor uses declarative syntax metadata during scanning. MCP compile and check tools use the standard compiler defaults.
- The release changeset is ready for the repository's release workflow. npm publishing is pending.

## Performance

Measured on Windows 11 and Node 26.2.0 using [the compiler benchmark](packages/krasl/bench/compiler.mjs). Compile timings are medians across seven batches on each version.

| Measurement | Baseline | With plugins |
| --- | ---: | ---: |
| Cold compiler import | 66.13 ms | 69.45 ms |
| Warm plain Krasl compile | 0.494 ms | 0.496 ms |
| Warm JSX compile | 0.424 ms | 0.411 ms |
| Split browser compiler, minified/gzip | 122,032 / 36,708 bytes | 128,450 / 38,909 bytes |
| Standalone browser compiler, minified/gzip | 518,620 / 146,192 bytes | 525,627 / 148,741 bytes |
| Compiled plain browser app startup, minified/gzip | 23,586 / 8,856 bytes | 23,586 / 8,855 bytes |

The 718 KB mixed JSON and JSX fixture took 32.79 ms on first use and 15.04 ms warm. The benchmark process peaked at 171 MiB RSS. The compiled plain browser app's dependency graph contained zero optional format parsers.
