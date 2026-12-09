# YAML

`@krasl/lang-yaml` parses one YAML 1.2 document into data. The tags are `yaml` and `yml`. A path with no extension becomes `.yaml` for the `yaml` tag and `.yml` for the `yml` tag.

## Install

```js
import yaml from '@krasl/lang-yaml'

export default { languagePlugins: [yaml] }
```

The transform runs in Node, the browser compiler, and bundlers.

## Embed

```krasl
let roles = yaml'''
editor:
  can_publish: true
names:
  - Ada
  - Grace
'''
print(roles.editor.can_publish, roles.names[0])
```

`yml` is the same plugin. Indentation is part of the document, so a triple-quoted body should use the same indentation it would have in a standalone file. A block is dedented to the least-indented line, which keeps relative indentation:

```krasl
let roles = yaml {
  editor:
    can_publish: true
}
```

## Result

The document uses the YAML core schema. Mapping keys must be unique strings. Anchors and aliases are disabled, so `*name` is an error. Numbers use JavaScript precision. One document is parsed. A duplicate key, a non-string key, or an alias is a compile error at that position. The value is a Krasl dict, list, string, number, boolean, or `nil`.

## Scope

A bare name in a value position reads a Krasl binding. A name followed by `:` is a key and stays YAML. `true`, `false`, `null`, `yes`, `no`, `on`, and `off` stay YAML literals.

```krasl
let title = "Krasl handbook"
let site = yaml'''
title: title
label: "title"
'''
```

`site.title` is the binding. `site.label` is the string `"title"`.

## File import

```krasl
use yaml "./site.yaml" as site
use yml "./site.yml" { title }
```

Named imports read keys of the top-level mapping. The file does not close over the Krasl module.
