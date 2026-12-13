import type { NormalizedOptions } from "../config.ts";
import type {
  IrDecl,
  IrEnumDecl,
  IrEnumMember,
  IrFunctionDecl,
  IrMacroDecl,
  IrModule,
  IrRecordDecl,
  IrType,
  IrTypedefDecl,
  IrVariableDecl,
  PlannedModule,
} from "./model.ts";
import { createHeaderClassifier, evaluateSymbolAction } from "./symbol-rules.ts";

type TypeNodeKey = `record:${string}` | `enum:${string}` | `typedef:${string}`;

interface TypeRefEdge {
  target: TypeNodeKey;
  viaPointer: boolean;
}

function collectTypeRefs(type: IrType, viaPointer: boolean, out: TypeRefEdge[]): void {
  switch (type.kind) {
    case "scalar":
    case "override":
      return;
    case "pointer":
      collectTypeRefs(type.pointee, true, out);
      return;
    case "array":
      collectTypeRefs(type.element, viaPointer, out);
      return;
    case "record":
      out.push({ target: `record:${type.name}`, viaPointer });
      return;
    case "enum":
      out.push({ target: `enum:${type.name}`, viaPointer });
      return;
    case "typedef":
      out.push({ target: `typedef:${type.name}`, viaPointer });
      return;
    case "function":
      collectTypeRefs(type.returnType, true, out);
      for (const param of type.params) {
        collectTypeRefs(param.type, true, out);
      }
      return;
  }
}

/**
 * Rewrite references to `never`-excluded records/typedefs to `c_void_p` when behind a pointer,
 * or record a diagnostic if used by value.
 */
function sanitizeType(
  type: IrType,
  includedRecords: Set<string>,
  includedEnums: Set<string>,
  includedTypedefs: Set<string>,
  ownerDesc: string,
  diagnostics: string[],
): IrType {
  switch (type.kind) {
    case "scalar":
    case "override":
      return type;
    case "pointer": {
      if (type.pointee.kind === "record" && !includedRecords.has(type.pointee.name)) {
        diagnostics.push(`${ownerDesc}: referenced excluded record "${type.pointee.name}" via pointer; falling back to c_void_p.`);
        return { kind: "scalar", ctype: "c_void_p" };
      }
      if (type.pointee.kind === "typedef" && !includedTypedefs.has(type.pointee.name)) {
        diagnostics.push(`${ownerDesc}: referenced excluded typedef "${type.pointee.name}" via pointer; falling back to c_void_p.`);
        return { kind: "scalar", ctype: "c_void_p" };
      }
      return {
        ...type,
        pointee: sanitizeType(type.pointee, includedRecords, includedEnums, includedTypedefs, ownerDesc, diagnostics),
      };
    }
    case "array":
      return {
        ...type,
        element: sanitizeType(type.element, includedRecords, includedEnums, includedTypedefs, ownerDesc, diagnostics),
      };
    case "record":
      if (!includedRecords.has(type.name)) {
        diagnostics.push(`${ownerDesc}: referenced excluded record "${type.name}" by value; falling back to c_void_p.`);
        return { kind: "scalar", ctype: "c_void_p" };
      }
      return type;
    case "enum":
      if (!includedEnums.has(type.name)) {
        return { kind: "scalar", ctype: type.underlying };
      }
      return type;
    case "typedef":
      if (!includedTypedefs.has(type.name)) {
        diagnostics.push(`${ownerDesc}: referenced excluded typedef "${type.name}"; falling back to c_void_p.`);
        return { kind: "scalar", ctype: "c_void_p" };
      }
      return type;
    case "function":
      return {
        ...type,
        returnType: sanitizeType(type.returnType, includedRecords, includedEnums, includedTypedefs, ownerDesc, diagnostics),
        params: type.params.map((p) => ({
          ...p,
          type: sanitizeType(p.type, includedRecords, includedEnums, includedTypedefs, ownerDesc, diagnostics),
        })),
      };
  }
}

/**
 * Compute strongly connected components (Tarjan's algorithm) in deterministic order.
 */
function computeSCCs(nodes: TypeNodeKey[], adj: Map<TypeNodeKey, TypeNodeKey[]>): TypeNodeKey[][] {
  let index = 0;
  const indices = new Map<TypeNodeKey, number>();
  const lowlink = new Map<TypeNodeKey, number>();
  const onStack = new Set<TypeNodeKey>();
  const stack: TypeNodeKey[] = [];
  const sccs: TypeNodeKey[][] = [];

  function strongConnect(v: TypeNodeKey): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: TypeNodeKey[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  }

  for (const n of nodes) {
    if (!indices.has(n)) strongConnect(n);
  }
  return sccs;
}

/**
 * Deterministic topological sort (Kahn's algorithm preserving original declaration order).
 */
function topoSort(nodes: TypeNodeKey[], deps: Map<TypeNodeKey, Set<TypeNodeKey>>): TypeNodeKey[] {
  const orderIndex = new Map<TypeNodeKey, number>();
  nodes.forEach((n, i) => orderIndex.set(n, i));

  const inDegree = new Map<TypeNodeKey, number>();
  const dependents = new Map<TypeNodeKey, TypeNodeKey[]>();
  for (const n of nodes) {
    inDegree.set(n, 0);
    dependents.set(n, []);
  }
  for (const n of nodes) {
    for (const dep of deps.get(n) ?? []) {
      if (!orderIndex.has(dep) || dep === n) continue;
      inDegree.set(n, (inDegree.get(n) ?? 0) + 1);
      dependents.get(dep)!.push(n);
    }
  }

  const ready: TypeNodeKey[] = nodes.filter((n) => (inDegree.get(n) ?? 0) === 0);
  const result: TypeNodeKey[] = [];

  while (ready.length > 0) {
    // Pick the earliest-declared ready node for deterministic output
    ready.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
    const current = ready.shift()!;
    result.push(current);
    for (const next of dependents.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) ready.push(next);
    }
  }

  // Fallback for any residual cycle nodes (preserves declaration order)
  if (result.length < nodes.length) {
    const emitted = new Set(result);
    for (const n of nodes) {
      if (!emitted.has(n)) result.push(n);
    }
  }

  return result;
}

/**
 * Plan which IR declarations to emit, compute transitive closure, sort topologically,
 * and determine which records require deferred `_fields_` initialization.
 */
export function planModule(
  ir: IrModule,
  entryHeaderPaths: Iterable<string>,
  options: NormalizedOptions,
): PlannedModule {
  const classifier = createHeaderClassifier(entryHeaderPaths, options);
  const diagnostics = [...ir.diagnostics];

  // Local working map of records (may gain synthetic opaque records for undeclared forward tags)
  const allRecords = new Map<string, IrRecordDecl>(ir.records);

  const neverRecords = new Set<string>();
  const neverEnums = new Set<string>();
  const neverTypedefs = new Set<string>();

  const includedRecords = new Set<string>();
  const includedEnums = new Set<string>();
  const includedTypedefs = new Set<string>();

  const selectedFunctions: IrFunctionDecl[] = [];
  const selectedVariables: IrVariableDecl[] = [];
  const selectedMacros: IrMacroDecl[] = [];
  const selectedEnumConstants: IrEnumMember[] = [];
  const emittedEnumConstantNames = new Set<string>();

  // 1. Evaluate primary rules for every declaration kind
  for (const [name, rec] of allRecords) {
    const names = rec.cTagName ? [name, rec.cTagName] : [name];
    const action = evaluateSymbolAction(names, rec.kind, rec.loc, classifier, options.symbolRules, options.includeSystemHeaders);
    if (action === "never") neverRecords.add(name);
    else if (action === "always" || action === "optional") includedRecords.add(name);
  }

  for (const [name, en] of ir.enums) {
    const action = evaluateSymbolAction([name], "enum", en.loc, classifier, options.symbolRules, options.includeSystemHeaders);
    if (action === "never") {
      neverEnums.add(name);
    } else if (action === "always" || action === "optional") {
      includedEnums.add(name);
    }
    // Also evaluate individual enum constants (crucial for anonymous enums!)
    for (const member of en.members) {
      const memberAction = evaluateSymbolAction([member.name], "enum", en.loc, classifier, options.symbolRules, options.includeSystemHeaders);
      const shouldEmit =
        memberAction === "always" ||
        memberAction === "optional" ||
        (memberAction !== "never" && (action === "always" || action === "optional"));
      if (shouldEmit && !emittedEnumConstantNames.has(member.name)) {
        emittedEnumConstantNames.add(member.name);
        selectedEnumConstants.push(member);
      }
    }
  }

  for (const [name, td] of ir.typedefs) {
    const action = evaluateSymbolAction([name], "typedef", td.loc, classifier, options.symbolRules, options.includeSystemHeaders);
    if (action === "never") neverTypedefs.add(name);
    else if (action === "always" || action === "optional") includedTypedefs.add(name);
  }

  for (const [name, fn] of ir.functions) {
    const action = evaluateSymbolAction([name], "function", fn.loc, classifier, options.symbolRules, options.includeSystemHeaders);
    if (action === "always" || action === "optional") {
      selectedFunctions.push({ ...fn, optional: action === "optional" });
    }
  }

  for (const [name, variable] of ir.variables) {
    const action = evaluateSymbolAction([name], "variable", variable.loc, classifier, options.symbolRules, options.includeSystemHeaders);
    if (action === "always" || action === "optional") {
      selectedVariables.push({ ...variable, optional: action === "optional" });
    }
  }

  for (const [name, macro] of ir.macros) {
    const action = evaluateSymbolAction([name], "macro", macro.loc, classifier, options.symbolRules, options.includeSystemHeaders);
    if (action === "always" || action === "optional") {
      selectedMacros.push(macro);
    }
  }

  // 2. Transitive closure from all seeds (functions, variables, included records, included typedefs)
  const queue: TypeNodeKey[] = [];
  const visited = new Set<TypeNodeKey>();

  function enqueueType(t: IrType): void {
    const refs: TypeRefEdge[] = [];
    collectTypeRefs(t, false, refs);
    for (const { target } of refs) {
      if (visited.has(target)) continue;
      if (target.startsWith("record:")) {
        const name = target.slice("record:".length);
        if (neverRecords.has(name)) continue;
        if (!allRecords.has(name)) {
          // Auto-synthesize opaque forward record so `POINTER(struct_foo)` stays valid
          const tag = name.startsWith("union_") ? "union" : "struct";
          allRecords.set(name, {
            kind: tag,
            name,
            isOpaque: true,
            fields: [],
            anonymousFields: [],
            loc: { file: "<synthetic>", line: 0, isSystemHeader: false },
          });
        }
        includedRecords.add(name);
        queue.push(target);
      } else if (target.startsWith("enum:")) {
        const name = target.slice("enum:".length);
        if (neverEnums.has(name)) continue;
        if (ir.enums.has(name)) {
          includedEnums.add(name);
          queue.push(target);
        }
      } else if (target.startsWith("typedef:")) {
        const name = target.slice("typedef:".length);
        if (neverTypedefs.has(name)) continue;
        if (ir.typedefs.has(name)) {
          includedTypedefs.add(name);
          queue.push(target);
        }
      }
    }
  }

  for (const name of includedRecords) queue.push(`record:${name}`);
  for (const name of includedEnums) queue.push(`enum:${name}`);
  for (const name of includedTypedefs) queue.push(`typedef:${name}`);
  for (const fn of selectedFunctions) {
    enqueueType(fn.returnType);
    for (const p of fn.params) enqueueType(p.type);
  }
  for (const v of selectedVariables) {
    enqueueType(v.type);
  }

  while (queue.length > 0) {
    const key = queue.shift()!;
    if (visited.has(key)) continue;
    visited.add(key);

    if (key.startsWith("record:")) {
      const rec = allRecords.get(key.slice("record:".length));
      if (rec) {
        for (const f of rec.fields) enqueueType(f.type);
      }
    } else if (key.startsWith("typedef:")) {
      const td = ir.typedefs.get(key.slice("typedef:".length));
      if (td) enqueueType(td.target);
    } else if (key.startsWith("enum:")) {
      // When a non-primary enum is pulled in as a dependency, also export its constants
      // unless explicitly excluded by a `never` rule.
      const en = ir.enums.get(key.slice("enum:".length));
      if (en) {
        for (const member of en.members) {
          if (emittedEnumConstantNames.has(member.name)) continue;
          const memberAction = evaluateSymbolAction([member.name], "enum", en.loc, classifier, options.symbolRules, options.includeSystemHeaders);
          if (memberAction !== "never") {
            emittedEnumConstantNames.add(member.name);
            selectedEnumConstants.push(member);
          }
        }
      }
    }
  }

  // 3. Sanitize references to any `never`-excluded types
  const sanitizedRecords = new Map<string, IrRecordDecl>();
  for (const name of includedRecords) {
    const rec = allRecords.get(name)!;
    sanitizedRecords.set(name, {
      ...rec,
      fields: rec.fields.map((f) => ({
        ...f,
        type: sanitizeType(f.type, includedRecords, includedEnums, includedTypedefs, `${rec.kind} ${rec.name}.${f.name}`, diagnostics),
      })),
    });
  }

  const sanitizedTypedefs = new Map<string, IrTypedefDecl>();
  for (const name of includedTypedefs) {
    const td = ir.typedefs.get(name)!;
    sanitizedTypedefs.set(name, {
      ...td,
      target: sanitizeType(td.target, includedRecords, includedEnums, includedTypedefs, `typedef ${td.name}`, diagnostics),
    });
  }

  const finalFunctions = selectedFunctions.map((fn) => ({
    ...fn,
    returnType: sanitizeType(fn.returnType, includedRecords, includedEnums, includedTypedefs, `function ${fn.name} return`, diagnostics),
    params: fn.params.map((p, idx) => ({
      ...p,
      type: sanitizeType(p.type, includedRecords, includedEnums, includedTypedefs, `function ${fn.name} param ${p.name ?? idx}`, diagnostics),
    })),
  }));

  const finalVariables = selectedVariables.map((v) => ({
    ...v,
    type: sanitizeType(v.type, includedRecords, includedEnums, includedTypedefs, `variable ${v.name}`, diagnostics),
  }));

  // 4. Build dependency graph among included type declarations & detect cycles
  const typeNodes: TypeNodeKey[] = [];
  for (const name of includedEnums) typeNodes.push(`enum:${name}`);
  for (const name of includedRecords) typeNodes.push(`record:${name}`);
  for (const name of includedTypedefs) typeNodes.push(`typedef:${name}`);
  const nodeSet = new Set<TypeNodeKey>(typeNodes);

  // Full graph (for SCC cycle detection)
  const fullAdj = new Map<TypeNodeKey, TypeNodeKey[]>();
  const allDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();
  const nonPointerRecordDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();

  for (const key of typeNodes) {
    const depSet = new Set<TypeNodeKey>();
    const nonPtrSet = new Set<TypeNodeKey>();
    if (key.startsWith("record:")) {
      const rec = sanitizedRecords.get(key.slice("record:".length))!;
      for (const f of rec.fields) {
        const refs: TypeRefEdge[] = [];
        collectTypeRefs(f.type, false, refs);
        for (const r of refs) {
          if (nodeSet.has(r.target)) {
            depSet.add(r.target);
            if (!r.viaPointer) nonPtrSet.add(r.target);
          }
        }
      }
    } else if (key.startsWith("typedef:")) {
      const td = sanitizedTypedefs.get(key.slice("typedef:".length))!;
      const refs: TypeRefEdge[] = [];
      collectTypeRefs(td.target, false, refs);
      for (const r of refs) {
        if (nodeSet.has(r.target)) {
          depSet.add(r.target);
          if (!r.viaPointer) nonPtrSet.add(r.target);
        }
      }
    }
    allDeps.set(key, depSet);
    nonPointerRecordDeps.set(key, nonPtrSet);
    fullAdj.set(key, [...depSet]);
  }

  // Identify records participating in any cycle (self-loop or multi-node SCC)
  const deferredRecords = new Set<string>();
  const sccs = computeSCCs(typeNodes, fullAdj);
  for (const scc of sccs) {
    const isCyclic =
      scc.length > 1 ||
      (scc.length === 1 && (allDeps.get(scc[0])?.has(scc[0]) ?? false));
    if (isCyclic) {
      for (const nodeKey of scc) {
        if (nodeKey.startsWith("record:")) {
          const recName = nodeKey.slice("record:".length);
          const rec = sanitizedRecords.get(recName);
          // Only non-opaque records actually have `_fields_` to defer
          if (rec && !rec.isOpaque && rec.fields.length > 0) {
            deferredRecords.add(recName);
          }
        }
      }
    }
  }

  // 5. Topological sort for emitted declaration order:
  //    - Deferred records have their empty `class X extends Structure {}` shells emitted first,
  //      so edges pointing *to* a deferred record via pointer (or from typedefs) are already satisfied!
  //    - Non-deferred records and typedefs are topologically sorted ignoring edges from deferred records' `_fields_`
  //      (since deferred `_fields_` are emitted at the end in by-value dependency order).
  const shellDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();
  for (const key of typeNodes) {
    const deps = new Set<TypeNodeKey>();
    if (key.startsWith("record:") && deferredRecords.has(key.slice("record:".length))) {
      // Shell itself has zero dependencies!
      shellDeps.set(key, deps);
      continue;
    }
    for (const dep of allDeps.get(key) ?? []) {
      // A pointer/typedef dependency on a deferred record only needs its shell (already emitted early).
      // A by-value dependency on a deferred record means THIS record should also be deferred so
      // its `_fields_` runs after the embedded deferred record's `_fields_`!
      if (dep.startsWith("record:") && deferredRecords.has(dep.slice("record:".length))) {
        if (key.startsWith("record:") && nonPointerRecordDeps.get(key)?.has(dep)) {
          deferredRecords.add(key.slice("record:".length));
        }
        continue;
      }
      deps.add(dep);
    }
    shellDeps.set(key, deps);
  }

  // Re-propagate deferredRecords transitively for by-value embedding of a deferred record
  let changed = true;
  while (changed) {
    changed = false;
    for (const key of typeNodes) {
      if (!key.startsWith("record:")) continue;
      const recName = key.slice("record:".length);
      if (deferredRecords.has(recName)) continue;
      for (const dep of nonPointerRecordDeps.get(key) ?? []) {
        if (dep.startsWith("record:") && deferredRecords.has(dep.slice("record:".length))) {
          deferredRecords.add(recName);
          changed = true;
          break;
        }
      }
    }
  }

  // Partition type nodes into:
  // (a) enums
  // (b) deferred record shells (zero deps)
  // (c) non-deferred records + typedefs (topologically sorted)
  const enumKeys: TypeNodeKey[] = typeNodes.filter((k) => k.startsWith("enum:"));
  const deferredKeys: TypeNodeKey[] = typeNodes.filter(
    (k) => k.startsWith("record:") && deferredRecords.has(k.slice("record:".length)),
  );
  const regularKeys: TypeNodeKey[] = typeNodes.filter(
    (k) => !k.startsWith("enum:") && !(k.startsWith("record:") && deferredRecords.has(k.slice("record:".length))),
  );

  // Build clean deps for regularKeys (ignoring deferred shells, which precede them)
  const regularDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();
  const regularSet = new Set<TypeNodeKey>(regularKeys);
  for (const key of regularKeys) {
    const deps = new Set<TypeNodeKey>();
    for (const dep of allDeps.get(key) ?? []) {
      if (regularSet.has(dep)) deps.add(dep);
    }
    regularDeps.set(key, deps);
  }
  const sortedRegularKeys = topoSort(regularKeys, regularDeps);

  // Sort deferredKeys by their non-pointer (by-value) dependencies so embedded structs
  // get their `_fields_` assigned before their enclosing structs!
  const deferredSet = new Set<TypeNodeKey>(deferredKeys);
  const deferredFieldDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();
  for (const key of deferredKeys) {
    const deps = new Set<TypeNodeKey>();
    for (const dep of nonPointerRecordDeps.get(key) ?? []) {
      if (deferredSet.has(dep)) deps.add(dep);
    }
    deferredFieldDeps.set(key, deps);
  }
  const sortedDeferredKeys = topoSort(deferredKeys, deferredFieldDeps);

  const orderedDecls: IrDecl[] = [];
  const pushKey = (key: TypeNodeKey): void => {
    if (key.startsWith("enum:")) {
      const en = ir.enums.get(key.slice("enum:".length));
      if (en && !en.isAnonymous) orderedDecls.push(en);
    } else if (key.startsWith("record:")) {
      const rec = sanitizedRecords.get(key.slice("record:".length));
      if (rec) orderedDecls.push(rec);
    } else if (key.startsWith("typedef:")) {
      const td = sanitizedTypedefs.get(key.slice("typedef:".length));
      if (td) orderedDecls.push(td);
    }
  };

  for (const k of enumKeys) pushKey(k);
  for (const k of sortedDeferredKeys) pushKey(k);
  for (const k of sortedRegularKeys) pushKey(k);

  return {
    orderedDecls,
    deferredRecords,
    enumConstants: selectedEnumConstants,
    functions: finalFunctions,
    variables: finalVariables,
    macros: selectedMacros,
    diagnostics,
  };
}
