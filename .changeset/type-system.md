---
"@krasl/krasl": minor
---

A TypeScript-style type system, in the new `@krasl/krasl/types` (and `@krasl/krasl/types/node`) entry points. `type` aliases, `interface` declarations, generics (`fn first[T](xs: list[T]) -> T?`, `class Box[T]`, constraints and defaults), literal, union, intersection, tuple, object and function types, `keyof` / `typeof` / indexed access, conditional types with `infer`, mapped types, utility types (`Partial`, `Pick`, `Omit`, `Record`, `ReturnType`, ...), `implements`, and the expressions `x as T`, `x as const`, `x satisfies T` and `x!` are new syntax. The compiler erases all of it. Annotations are now checked, with flow narrowing (nil checks, `is`, discriminants, early returns). Types are imported with `use "./x" { type Point }`.

`krasl check` now type-checks too (`--strict`, `--no-types`, or the new `typeCheck` config option) and exits with code 1 on type errors. Breaking: brackets after a base class are its type arguments (`class IntBox extends Box[int]`), so indexing a value there needs parentheses: `extends (bases[0])`.
