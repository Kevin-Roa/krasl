# SCSS

`@krasl/lang-scss` compiles SCSS with Dart Sass and returns the CSS. The tag is `scss`. A path with no extension resolves to `.scss`. The result type is `string`.

## Install

```js
import scss from '@krasl/lang-scss'

export default { languagePlugins: [scss] }
```

Compilation needs Node 20.19 or newer, or a bundler running on that Node. The browser compiler reports that SCSS needs the Node compiler or a bundler. A browser target still works when the bundler compiles the Krasl file on Node.

## Embed

```krasl
# playground: no (SCSS requires a Node compiler host)
let styles = scss'''
$accent: rebeccapurple;
.badge { color: $accent; }
'''
print(styles)
```

`$accent` is a Sass variable. The compiled CSS contains the color and is the value of `styles`.

## Imports and rebuilds

`@use` and other relative Sass loads resolve from the Krasl file that contains the embed. A partial named `_colors.scss` is loaded with `@use "colors"`. Every file Sass reads, other than the Krasl file itself, is listed on the compile result's `dependencies`. Vite and the other Krasl bundler plugins watch those files and rebuild when one changes.

A Sass error inside the embed points at the original source. An error in an imported file is reported with that file's message.

## Scope

Value names follow the same rule as [CSS](plugin-css.md): a Krasl binding in a value position is spliced into the compiled CSS. `$names` stay Sass variables. Property names and `--custom` properties stay CSS.

```krasl
# playground: no (SCSS requires a Node compiler host)
let accent = "rebeccapurple"
let styles = scss {
  .badge { color: accent; }
}
```

## File import

```krasl
# playground: no (SCSS requires a Node compiler host)
use scss "./badge.scss" as styles
```

The value is the compiled CSS string. Named imports are a compile error. Sass imports inside that file still resolve from the file's directory and are reported as dependencies. The file does not close over the Krasl module.
