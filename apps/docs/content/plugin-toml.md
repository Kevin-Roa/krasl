# TOML

`@krasl/lang-toml` parses TOML into data. The tag is `toml`. A path with no extension resolves to `.toml`.

## Install

```js
import toml from '@krasl/lang-toml'

export default { languagePlugins: [toml] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let site = toml'''
title = "Krasl handbook"

[build]
draft = true
day = 2020-01-01
large = 9223372036854775807
'''
print(site.title, site.build.draft)
```

Tables become nested dicts, so `site.build.draft` reads the `build` table.

## Result

Integers that fit in a JavaScript number stay numbers. Integers outside that safe range become `bigint`. Dates, times, and datetimes become ISO-style strings, so a date such as `2020-01-01` is the string `"2020-01-01"`. A syntax error is reported at the TOML line and column, mapped back into the Krasl file.

## Scope

A bare name on the right-hand side of `=` reads a Krasl binding. Names on the left, including dotted keys, stay TOML keys. `true`, `false`, `inf`, and `nan` stay TOML literals. Text inside strings stays literal.

```krasl
let title = "Krasl handbook"
let site = toml'''
title = title
label = "title"
'''
```

`site.title` is the binding and `site.label` is the string `"title"`.

## File import

```krasl
use toml "./site.toml" as site
use toml "./site.toml" { title }
```

Named imports read keys of the top-level table. The file does not close over the Krasl module.
