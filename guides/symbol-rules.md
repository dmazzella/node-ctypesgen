# Symbol Rules & Multi-Header Filtering

Large C libraries pull in dozens of internal and system headers (`<stdint.h>`, `<stdio.h>`, internal `_types.h`). `@node-ctypes/ctypesgen` gives you precise, deterministic control over what gets emitted — modeled on `pypdfium2-team/ctypesgen`.

## Default Header Filtering

By default (`allHeaders: false`, `includeSystemHeaders: false`):

1. **Primary headers** (the entry headers passed on the CLI / `headers`, or matching `headerPatterns`):
   - All functions, structs, unions, enums, typedefs, `extern` variables, and `#define` constants default to `always`.
2. **Secondary non-system headers** (transitively `#include`d):
   - Default to `if_needed`: structs, unions, enums, and typedefs are emitted **only if referenced** by an included function, variable, or type. Secondary functions and macros are not dumped unless selected by a rule or `--all-headers`.
3. **System headers** (`/usr/include`, macOS SDKs, Windows Kits, Clang builtins):
   - Default to `if_needed` for referenced types only; system macros and libc functions are never leaked into your binding unless `--include-system` is explicitly passed.

## Ordered Symbol Rules

Each rule has the form:

```text
<action>:<regex>[:<kind>]
```

Or programmatically:

```ts
{ action: "optional", pattern: "^FPDF_.*XFA", kind: "function" }
```

**Evaluation semantics**: Rules are evaluated in order; **later matching rules win** (allowing broad defaults followed by targeted exceptions).

| Action | Behavior |
| --- | --- |
| `always` | Include this symbol proactively, even if it comes from a secondary header. |
| `if_needed` | Include only if transitively referenced by another included declaration. |
| `never` | Exclude completely. If a remaining function or struct still references an excluded record behind a pointer, ctypesgen emits a warning and degrades that reference safely to `c_void_p`. |
| `optional` | Emit the binding, but check symbol presence at runtime. If the native binary does not export the symbol (e.g. a library compiled without XFA or V8 support), the property resolves to `undefined` instead of throwing, and its TypeScript type includes `\| undefined`. |

### Optional Kind Scope

Restrict a rule to a specific declaration kind:
`function`, `struct`, `union`, `enum`, `typedef`, `macro`, `variable`.

Example — hide everything by default, then whitelist a clean public prefix and mark experimental functions optional:

```bash
npx ctypesgen \
  -l mylib \
  --all-headers \
  --symbol-rule "if_needed:.*" \
  --symbol-rule "always:^MYLIB_" \
  --symbol-rule "optional:^MYLIB_EXPERIMENTAL_:function" \
  --symbol-rule "never:^MYLIB_INTERNAL_" \
  -o src/raw.js \
  include/mylib.h
```

## Transitive Closure & Cycle Breaking

After evaluating symbol rules:

1. ctypesgen walks every `IrType` reachable from all included functions, variables, structs, unions, and typedefs, automatically pulling in every `if_needed` type they depend on.
2. All type declarations are topologically sorted in deterministic declaration order.
3. Any record participating in a self-reference (e.g. `struct Node { struct Node *next; };` or `struct _FPDF_FILEWRITE_ { int (*WriteBlock)(struct _FPDF_FILEWRITE_ *, ...); };`) or a mutual pointer cycle is automatically split into:
   - An early class shell `export class struct_Node extends Structure {}`
   - Topologically ordered pointer typedefs (`export const NodePtr = POINTER(struct_Node);`)
   - Deferred `struct_Node._fields_ = [...]` assignments at the end (themselves ordered so embedded-by-value structs finalize before their enclosing structs).
