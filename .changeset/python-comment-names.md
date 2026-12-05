---
"@krasl/krasl": patch
---

A `#` inside a Python string literal is no longer treated as a comment when collecting the names a `py` block defines, and foreign-block error line numbers are correct again. `krasl check`/`compile` now fall back to `krasl.config.json` and the `package.json` key when they skip a JS config.
