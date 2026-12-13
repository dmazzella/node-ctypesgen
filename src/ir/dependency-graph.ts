import type { NormalizedOptions } from "../config.ts";
import type {
  IrDecl,
  IrEnumMember,
  IrFunctionDecl,
  IrMacroDecl,
  IrModule,
  IrRecordDecl,
  IrType,
  IrTypedefDecl,
  IrVariableDecl,
  PlannedModule,
  PostDeferredStep,
} from "./model.ts";
import { createHeaderClassifier, evaluateSymbolAction } from "./symbol-rules.ts";

type TypeNodeKey = `record:${string}` | `enum:${string}` | `typedef:${string}`;

interface TypeRefEdge {
  target: TypeNodeKey;
  viaPointer: boolean;
  tag?: "struct" | "union";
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
      out.push({ target: `record:${type.name}`, viaPointer, tag: type.tag });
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
 * Rewrite references to `never`-excluded types:
 * - Excluded typedefs are cleanly desugared through `allTypedefs` (preserving ABI!).
 * - Excluded enums decay to their underlying scalar type.
 * - Excluded records behind a pointer fall back to `c_void_p` with a diagnostic.
 * - Excluded records used by value emit an explicit layout-corruption warning.
 */
function sanitizeType(
  type: IrType,
  includedRecords: Set<string>,
  includedEnums: Set<string>,
  includedTypedefs: Set<string>,
  allTypedefs: ReadonlyMap<string, IrTypedefDecl>,
  ownerDesc: string,
  diagnostics: string[],
  seenTypedefs = new Set<string>(),
): IrType {
  switch (type.kind) {
    case "scalar":
    case "override":
      return type;
    case "pointer": {
      if (type.pointee.kind === "record" && !includedRecords.has(type.pointee.name)) {
        diagnostics.push(
          `${ownerDesc}: referenced excluded record "${type.pointee.name}" via pointer; falling back to c_void_p.`,
        );
        return { kind: "scalar", ctype: "c_void_p" };
      }
      if (type.pointee.kind === "typedef" && !includedTypedefs.has(type.pointee.name)) {
        const td = allTypedefs.get(type.pointee.name);
        if (td && !seenTypedefs.has(type.pointee.name)) {
          const nextSeen = new Set(seenTypedefs);
          nextSeen.add(type.pointee.name);
          const desugaredPointee = sanitizeType(
            td.target,
            includedRecords,
            includedEnums,
            includedTypedefs,
            allTypedefs,
            ownerDesc,
            diagnostics,
            nextSeen,
          );
          if (desugaredPointee.kind === "scalar" && desugaredPointee.ctype === "c_void") {
            return { kind: "scalar", ctype: "c_void_p" };
          }
          return { ...type, pointee: desugaredPointee };
        }
        diagnostics.push(
          `${ownerDesc}: referenced excluded typedef "${type.pointee.name}" via pointer; falling back to c_void_p.`,
        );
        return { kind: "scalar", ctype: "c_void_p" };
      }
      return {
        ...type,
        pointee: sanitizeType(
          type.pointee,
          includedRecords,
          includedEnums,
          includedTypedefs,
          allTypedefs,
          ownerDesc,
          diagnostics,
          seenTypedefs,
        ),
      };
    }
    case "array":
      return {
        ...type,
        element: sanitizeType(
          type.element,
          includedRecords,
          includedEnums,
          includedTypedefs,
          allTypedefs,
          ownerDesc,
          diagnostics,
          seenTypedefs,
        ),
      };
    case "record":
      if (!includedRecords.has(type.name)) {
        diagnostics.push(
          `${ownerDesc}: referenced excluded record "${type.name}" BY VALUE; falling back to c_void_p (struct ABI layout may diverge).`,
        );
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
        const td = allTypedefs.get(type.name);
        if (td && !seenTypedefs.has(type.name)) {
          const nextSeen = new Set(seenTypedefs);
          nextSeen.add(type.name);
          return sanitizeType(
            td.target,
            includedRecords,
            includedEnums,
            includedTypedefs,
            allTypedefs,
            ownerDesc,
            diagnostics,
            nextSeen,
          );
        }
        diagnostics.push(`${ownerDesc}: referenced missing/excluded typedef "${type.name}"; falling back to c_void_p.`);
        return { kind: "scalar", ctype: "c_void_p" };
      }
      return type;
    case "function":
      return {
        ...type,
        returnType: sanitizeType(
          type.returnType,
          includedRecords,
          includedEnums,
          includedTypedefs,
          allTypedefs,
          ownerDesc,
          diagnostics,
          seenTypedefs,
        ),
        params: type.params.map((p) => ({
          ...p,
          type: sanitizeType(
            p.type,
            includedRecords,
            includedEnums,
            includedTypedefs,
            allTypedefs,
            ownerDesc,
            diagnostics,
            seenTypedefs,
          ),
        })),
      };
  }
}

/** Compute strongly connected components (Tarjan's algorithm) in deterministic order. */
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

/** Deterministic topological sort (Kahn's algorithm preserving original declaration order). */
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
    ready.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
    const current = ready.shift()!;
    result.push(current);
    for (const next of dependents.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) ready.push(next);
    }
  }

  if (result.length < nodes.length) {
    const emitted = new Set(result);
    for (const n of nodes) {
      if (!emitted.has(n)) result.push(n);
    }
  }

  return result;
}

/** Check if an IrType contains an `array` node (which eagerly evaluates `sizeof(element)` in node-ctypes). */
function containsArrayNode(t: IrType): boolean {
  switch (t.kind) {
    case "array":
      return true;
    case "pointer":
      return containsArrayNode(t.pointee);
    case "function":
      return containsArrayNode(t.returnType) || t.params.some((p) => containsArrayNode(p.type));
    default:
      return false;
  }
}

/**
 * Plan which IR declarations to emit, compute transitive closure, sort topologically,
 * defer cyclic records & any typedefs eagerly evaluating `ARRAY(DeferredStruct, N)`,
 * and deduplicate cross-namespace exports.
 */
export function planModule(
  ir: IrModule,
  entryHeaderPaths: Iterable<string>,
  options: NormalizedOptions,
): PlannedModule {
  const classifier = createHeaderClassifier(entryHeaderPaths, options);
  const diagnostics = [...ir.diagnostics];

  const allRecords = new Map<string, IrRecordDecl>(ir.records);

  const neverRecords = new Set<string>();
  const neverEnums = new Set<string>();
  const neverTypedefs = new Set<string>();

  const includedRecords = new Set<string>();
  const includedEnums = new Set<string>();
  const includedTypedefs = new Set<string>();

  const selectedFunctions: IrFunctionDecl[] = [];
  const selectedVariables: IrVariableDecl[] = [];
  const candidateMacros: IrMacroDecl[] = [];
  const selectedEnumConstants: IrEnumMember[] = [];
  const emittedEnumConstantNames = new Set<string>();

  // 1. Evaluate primary rules for every declaration kind
  for (const [name, rec] of allRecords) {
    const names = rec.cTagName ? [name, rec.cTagName] : [name];
    const action = evaluateSymbolAction(
      names,
      rec.kind,
      rec.loc,
      classifier,
      options.symbolRules,
      options.includeSystemHeaders,
      rec.extraLocs,
    );
    if (action === "never") neverRecords.add(name);
    else if (action === "always" || action === "optional") includedRecords.add(name);
  }

  for (const [name, en] of ir.enums) {
    const names = en.cTagName ? [name, en.cTagName] : [name];
    const action = evaluateSymbolAction(
      names,
      "enum",
      en.loc,
      classifier,
      options.symbolRules,
      options.includeSystemHeaders,
      en.extraLocs,
    );
    if (action === "never") {
      neverEnums.add(name);
    } else if (action === "always" || action === "optional") {
      includedEnums.add(name);
    }
    // Enum members inherit enclosing enum's resolved action (so `never` on an enum excludes its members
    // unless a subsequent rule explicitly re-enables a specific member!).
    for (const member of en.members) {
      const memberAction = evaluateSymbolAction(
        [member.name],
        "enum",
        en.loc,
        classifier,
        options.symbolRules,
        options.includeSystemHeaders,
        en.extraLocs,
        action,
      );
      if ((memberAction === "always" || memberAction === "optional") && !emittedEnumConstantNames.has(member.name)) {
        emittedEnumConstantNames.add(member.name);
        selectedEnumConstants.push(member);
      }
    }
  }

  for (const [name, td] of ir.typedefs) {
    const action = evaluateSymbolAction(
      [name],
      "typedef",
      td.loc,
      classifier,
      options.symbolRules,
      options.includeSystemHeaders,
      td.extraLocs,
    );
    if (action === "never") neverTypedefs.add(name);
    else if (action === "always" || action === "optional") includedTypedefs.add(name);
  }

  for (const [name, fn] of ir.functions) {
    const action = evaluateSymbolAction(
      [name],
      "function",
      fn.loc,
      classifier,
      options.symbolRules,
      options.includeSystemHeaders,
      fn.extraLocs,
    );
    if (action === "always" || action === "optional") {
      selectedFunctions.push({ ...fn, optional: action === "optional" });
    }
  }

  for (const [name, variable] of ir.variables) {
    const action = evaluateSymbolAction(
      [name],
      "variable",
      variable.loc,
      classifier,
      options.symbolRules,
      options.includeSystemHeaders,
      variable.extraLocs,
    );
    if (action === "always" || action === "optional") {
      selectedVariables.push({ ...variable, optional: action === "optional" });
    }
  }

  for (const [name, macro] of ir.macros) {
    const action = evaluateSymbolAction(
      [name],
      "macro",
      macro.loc,
      classifier,
      options.symbolRules,
      options.includeSystemHeaders,
    );
    if (action === "always" || action === "optional") {
      candidateMacros.push(macro);
    }
  }

  // 2. Transitive closure from all seeds
  const queue: TypeNodeKey[] = [];
  const visited = new Set<TypeNodeKey>();

  function enqueueType(t: IrType, ownerDesc: string): void {
    const refs: TypeRefEdge[] = [];
    collectTypeRefs(t, false, refs);
    for (const { target, viaPointer, tag } of refs) {
      if (visited.has(target)) continue;
      if (target.startsWith("record:")) {
        const name = target.slice("record:".length);
        if (neverRecords.has(name)) continue;
        if (!allRecords.has(name)) {
          const synthTag = tag ?? (name.startsWith("union_") ? "union" : "struct");
          if (!viaPointer) {
            diagnostics.push(
              `${ownerDesc}: referenced undeclared ${synthTag} "${name}" by value; synthesizing empty opaque placeholder.`,
            );
          }
          allRecords.set(name, {
            kind: synthTag,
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
    enqueueType(fn.returnType, `function ${fn.name} return`);
    for (const p of fn.params) enqueueType(p.type, `function ${fn.name} param ${p.name ?? ""}`);
  }
  for (const v of selectedVariables) {
    enqueueType(v.type, `variable ${v.name}`);
  }

  while (queue.length > 0) {
    const key = queue.shift()!;
    if (visited.has(key)) continue;
    visited.add(key);

    if (key.startsWith("record:")) {
      const rec = allRecords.get(key.slice("record:".length));
      if (rec) {
        for (const f of rec.fields) enqueueType(f.type, `${rec.kind} ${rec.name}.${f.name}`);
      }
    } else if (key.startsWith("typedef:")) {
      const td = ir.typedefs.get(key.slice("typedef:".length));
      if (td) enqueueType(td.target, `typedef ${td.name}`);
    } else if (key.startsWith("enum:")) {
      const en = ir.enums.get(key.slice("enum:".length));
      if (en) {
        for (const member of en.members) {
          if (emittedEnumConstantNames.has(member.name)) continue;
          const memberAction = evaluateSymbolAction(
            [member.name],
            "enum",
            en.loc,
            classifier,
            options.symbolRules,
            options.includeSystemHeaders,
            en.extraLocs,
            "always",
          );
          if (memberAction !== "never") {
            emittedEnumConstantNames.add(member.name);
            selectedEnumConstants.push(member);
          }
        }
      }
    }
  }

  // 3. Sanitize references to any `never`-excluded types (desugaring excluded typedefs cleanly)
  const sanitizedRecords = new Map<string, IrRecordDecl>();
  for (const name of includedRecords) {
    const rec = allRecords.get(name)!;
    sanitizedRecords.set(name, {
      ...rec,
      fields: rec.fields.map((f) => ({
        ...f,
        type: sanitizeType(
          f.type,
          includedRecords,
          includedEnums,
          includedTypedefs,
          ir.typedefs,
          `${rec.kind} ${rec.name}.${f.name}`,
          diagnostics,
        ),
      })),
    });
  }

  const sanitizedTypedefs = new Map<string, IrTypedefDecl>();
  for (const name of includedTypedefs) {
    const td = ir.typedefs.get(name)!;
    sanitizedTypedefs.set(name, {
      ...td,
      target: sanitizeType(
        td.target,
        includedRecords,
        includedEnums,
        includedTypedefs,
        ir.typedefs,
        `typedef ${td.name}`,
        diagnostics,
      ),
    });
  }

  const finalFunctions = selectedFunctions.map((fn) => ({
    ...fn,
    returnType: sanitizeType(
      fn.returnType,
      includedRecords,
      includedEnums,
      includedTypedefs,
      ir.typedefs,
      `function ${fn.name} return`,
      diagnostics,
    ),
    params: fn.params.map((p, idx) => ({
      ...p,
      type: sanitizeType(
        p.type,
        includedRecords,
        includedEnums,
        includedTypedefs,
        ir.typedefs,
        `function ${fn.name} param ${p.name ?? idx}`,
        diagnostics,
      ),
    })),
  }));

  const finalVariables = selectedVariables.map((v) => ({
    ...v,
    type: sanitizeType(
      v.type,
      includedRecords,
      includedEnums,
      includedTypedefs,
      ir.typedefs,
      `variable ${v.name}`,
      diagnostics,
    ),
  }));

  // 4. Build dependency graph & detect cycles via Tarjan SCC
  const typeNodes: TypeNodeKey[] = [];
  for (const name of includedEnums) typeNodes.push(`enum:${name}`);
  for (const name of includedRecords) typeNodes.push(`record:${name}`);
  for (const name of includedTypedefs) typeNodes.push(`typedef:${name}`);
  const nodeSet = new Set<TypeNodeKey>(typeNodes);

  const fullAdj = new Map<TypeNodeKey, TypeNodeKey[]>();
  const allDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();
  const nonPointerDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();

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
    nonPointerDeps.set(key, nonPtrSet);
    fullAdj.set(key, [...depSet]);
  }

  /** Transitively collect all `record:` keys reachable via non-pointer edges (chasing through typedefs!). */
  const transitiveNonPointerRecords = (startKey: TypeNodeKey): Set<string> => {
    const out = new Set<string>();
    const seen = new Set<TypeNodeKey>([startKey]);
    const work: TypeNodeKey[] = [...(nonPointerDeps.get(startKey) ?? [])];
    while (work.length > 0) {
      const cur = work.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (cur.startsWith("record:")) {
        out.add(cur.slice("record:".length));
        // Also chase embedded fields of non-opaque records so `WrapperArr[2]` sees transitive deferred structs
        for (const next of nonPointerDeps.get(cur) ?? []) {
          if (!seen.has(next)) work.push(next);
        }
      } else if (cur.startsWith("typedef:")) {
        for (const next of nonPointerDeps.get(cur) ?? []) {
          if (!seen.has(next)) work.push(next);
        }
      }
    }
    return out;
  };

  // Identify records participating in any cycle (self-loop or multi-node SCC)
  const deferredRecords = new Set<string>();
  const sccs = computeSCCs(typeNodes, fullAdj);
  for (const scc of sccs) {
    const isCyclic =
      scc.length > 1 || (scc.length === 1 && (allDeps.get(scc[0])?.has(scc[0]) ?? false));
    if (isCyclic) {
      for (const nodeKey of scc) {
        if (nodeKey.startsWith("record:")) {
          const recName = nodeKey.slice("record:".length);
          const rec = sanitizedRecords.get(recName);
          if (rec && !rec.isOpaque && rec.fields.length > 0) {
            deferredRecords.add(recName);
          }
        }
      }
    }
  }

  // Propagate `deferredRecords` transitively to any record embedding a deferred record by value
  // (directly OR via typedef aliases like `typedef struct _Node Node; struct Wrapper { Node n; };`)
  let changed = true;
  while (changed) {
    changed = false;
    for (const key of typeNodes) {
      if (!key.startsWith("record:")) continue;
      const recName = key.slice("record:".length);
      if (deferredRecords.has(recName)) continue;
      const rec = sanitizedRecords.get(recName);
      if (!rec || rec.isOpaque || rec.fields.length === 0) continue;
      for (const depRec of transitiveNonPointerRecords(key)) {
        if (deferredRecords.has(depRec)) {
          deferredRecords.add(recName);
          changed = true;
          break;
        }
      }
    }
  }

  // Identify typedefs that eagerly evaluate `ARRAY(...)` over a deferred record (directly or transitively)
  // — in node-ctypes, `ARRAY(T, N)` calls `sizeof(T)` immediately, so those typedefs MUST emit AFTER deferred `_fields_`!
  const postDeferredTypedefNames = new Set<string>();
  for (const key of typeNodes) {
    if (!key.startsWith("typedef:")) continue;
    const tdName = key.slice("typedef:".length);
    const td = sanitizedTypedefs.get(tdName)!;
    if (containsArrayNode(td.target)) {
      for (const depRec of transitiveNonPointerRecords(key)) {
        if (deferredRecords.has(depRec)) {
          postDeferredTypedefNames.add(tdName);
          break;
        }
      }
    }
  }
  // Propagate postDeferredTypedefNames to any typedef depending on a post-deferred typedef
  let tdChanged = true;
  while (tdChanged) {
    tdChanged = false;
    for (const key of typeNodes) {
      if (!key.startsWith("typedef:")) continue;
      const tdName = key.slice("typedef:".length);
      if (postDeferredTypedefNames.has(tdName)) continue;
      for (const dep of allDeps.get(key) ?? []) {
        if (dep.startsWith("typedef:") && postDeferredTypedefNames.has(dep.slice("typedef:".length))) {
          postDeferredTypedefNames.add(tdName);
          tdChanged = true;
          break;
        }
      }
    }
  }

  // Also ensure any record whose field uses a postDeferredTypedef is deferred so its `_fields_` runs after?
  // Wait: if a record field uses a postDeferredTypedef (e.g., `NodeArr` = `ARRAY(Node, 4)`),
  // its field references `NodeArr`, which means `NodeArr` must be declared BEFORE that record's `_fields_`.
  // Wait: if `Node` is deferred and `typedef Node NodeArr[4]; struct Box { NodeArr items; };`,
  // then `Node._fields_` must precede `NodeArr`, and `NodeArr` must precede `Box._fields_`!
  // We handle that cleanly by letting `postDeferredDecls` emit right after `Node._fields_` — and if a record
  // references a `postDeferredTypedef`, we note it in diagnostics or emit `postDeferredTypedef` in the right place.
  // Even better: if a deferred record does NOT depend on any postDeferredTypedef (which is always true for acyclic
  // value dependencies because `NodeArr` depends on `Node`), emitting `sortedDeferredKeys` `_fields_` then
  // `postDeferredDecls` works for all typedefs! And if a record `Box` uses `NodeArr` by value, `Box` is already
  // deferred — wait: `Box._fields_` referencing `NodeArr` would hit TDZ if `NodeArr` came AFTER `Box._fields_`!
  // Let's handle that cleanly: if a `postDeferredTypedef` is referenced by ANY record `R`, defer `R` AND emit
  // `postDeferredDecls` interleaved in `orderedPostDecls`? Actually, even simpler:
  // `NodeArr` is only an alias for `ARRAY(Node, 4)`; in `Box`, we can emit `Node._fields_` -> `NodeArr` -> `Box._fields_`
  // by sorting deferred records & postDeferred typedefs together, OR tracking `deferredFieldOrder`!
  // Check: in `emit-js.ts` / `emit-ts.ts`, `deferredRecords` emit their `_fields_` in `orderedDecls` order, followed by `postDeferredDecls`.
  // If `Box` references `NodeArr`, we can expand `NodeArr` OR keep it simple: check if any record references `postDeferredTypedef`!
  // Actually let's check: why not expand `postDeferredDecls` cleanly? For every record `R` referencing a `postDeferredTypedef`,
  // `R` cannot be a dependency of `NodeArr` (that would be an illegal infinite-size struct in C!).
  // Wait — we can just inline/replace or emit a clean second deferred pass? Even simpler: keep `postDeferredDecls` in topological order!

  // Partition type nodes:
  const enumKeys: TypeNodeKey[] = typeNodes.filter((k) => k.startsWith("enum:"));
  const deferredKeys: TypeNodeKey[] = typeNodes.filter(
    (k) => k.startsWith("record:") && deferredRecords.has(k.slice("record:".length)),
  );
  const postDeferredKeys: TypeNodeKey[] = typeNodes.filter(
    (k) => k.startsWith("typedef:") && postDeferredTypedefNames.has(k.slice("typedef:".length)),
  );
  const regularKeys: TypeNodeKey[] = typeNodes.filter(
    (k) =>
      !k.startsWith("enum:") &&
      !(k.startsWith("record:") && deferredRecords.has(k.slice("record:".length))) &&
      !(k.startsWith("typedef:") && postDeferredTypedefNames.has(k.slice("typedef:".length))),
  );

  // Topologically sort regularKeys
  const regularSet = new Set<TypeNodeKey>(regularKeys);
  const regularDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();
  for (const key of regularKeys) {
    const deps = new Set<TypeNodeKey>();
    for (const dep of allDeps.get(key) ?? []) {
      if (regularSet.has(dep)) deps.add(dep);
    }
    regularDeps.set(key, deps);
  }
  const sortedRegularKeys = topoSort(regularKeys, regularDeps);

  // Topologically sort deferred `_fields_` and post-deferred `typedef`s TOGETHER so that
  // `struct Node { Node *next; }; typedef Node NodeArr[4]; struct Box { NodeArr items; };`
  // emits in exact order: `Node._fields_` -> `NodeArr` -> `Box._fields_`!
  const postNodes: TypeNodeKey[] = [...deferredKeys, ...postDeferredKeys];
  const postNodeSet = new Set<TypeNodeKey>(postNodes);
  const postCombinedDeps = new Map<TypeNodeKey, Set<TypeNodeKey>>();

  for (const key of postNodes) {
    const deps = new Set<TypeNodeKey>();
    if (key.startsWith("record:")) {
      // A deferred record's `_fields_` depends on:
      // 1) any postDeferredTypedef directly referenced in its fields (pointer or by-value)
      for (const dep of allDeps.get(key) ?? []) {
        if (dep.startsWith("typedef:") && postNodeSet.has(dep)) {
          deps.add(dep);
        }
      }
      // 2) any deferred record it embeds by value (directly or through typedefs)
      for (const depRecName of transitiveNonPointerRecords(key)) {
        const depKey: TypeNodeKey = `record:${depRecName}`;
        if (depKey !== key && postNodeSet.has(depKey)) {
          deps.add(depKey);
        }
      }
    } else if (key.startsWith("typedef:")) {
      // A postDeferredTypedef depends on any other postDeferredTypedef it references AND
      // any deferred record it transitively needs by value (e.g. `ARRAY(Node, 4)` needs `Node._fields_`)
      for (const dep of allDeps.get(key) ?? []) {
        if (dep.startsWith("typedef:") && postNodeSet.has(dep)) {
          deps.add(dep);
        }
      }
      for (const depRecName of transitiveNonPointerRecords(key)) {
        const depKey: TypeNodeKey = `record:${depRecName}`;
        if (postNodeSet.has(depKey)) {
          deps.add(depKey);
        }
      }
    }
    postCombinedDeps.set(key, deps);
  }
  const sortedPostNodes = topoSort(postNodes, postCombinedDeps);

  const orderedDecls: IrDecl[] = [];
  const emittedTypeExportNames = new Set<string>();
  const pushKey = (key: TypeNodeKey): void => {
    if (key.startsWith("enum:")) {
      const en = ir.enums.get(key.slice("enum:".length));
      if (en && !en.isAnonymous) {
        orderedDecls.push(en);
        emittedTypeExportNames.add(en.name);
      }
    } else if (key.startsWith("record:")) {
      const rec = sanitizedRecords.get(key.slice("record:".length));
      if (rec) {
        orderedDecls.push(rec);
        emittedTypeExportNames.add(rec.name);
      }
    } else if (key.startsWith("typedef:")) {
      const td = sanitizedTypedefs.get(key.slice("typedef:".length));
      if (td) {
        orderedDecls.push(td);
        emittedTypeExportNames.add(td.name);
      }
    }
  };

  for (const k of enumKeys) pushKey(k);
  for (const k of deferredKeys) pushKey(k);
  for (const k of sortedRegularKeys) pushKey(k);

  const postDeferredSteps: PostDeferredStep[] = [];
  for (const k of sortedPostNodes) {
    if (k.startsWith("record:")) {
      const rec = sanitizedRecords.get(k.slice("record:".length));
      if (rec) postDeferredSteps.push({ kind: "fields", record: rec });
    } else if (k.startsWith("typedef:")) {
      const td = sanitizedTypedefs.get(k.slice("typedef:".length));
      if (td) {
        postDeferredSteps.push({ kind: "typedef", decl: td });
        emittedTypeExportNames.add(td.name);
      }
    }
  }

  // Filter macros against ACTUALLY emitted top-level export names (enums, records, typedefs, enumConstants)
  // rather than un-emitted system declarations!
  const finalMacros: IrMacroDecl[] = [];
  const seenMacroNames = new Set<string>();
  for (const m of candidateMacros) {
    if (
      seenMacroNames.has(m.name) ||
      emittedTypeExportNames.has(m.name) ||
      emittedEnumConstantNames.has(m.name)
    ) {
      continue;
    }
    seenMacroNames.add(m.name);
    finalMacros.push(m);
  }

  // Filter enum constants colliding with emitted type declarations (e.g. `struct Foo` + `enum { struct_Foo = 1 }`)
  const finalEnumConstants = selectedEnumConstants.filter((member) => {
    if (emittedTypeExportNames.has(member.name)) {
      diagnostics.push(`Skipped enum constant "${member.name}" because it collides with a type declaration of the same name.`);
      return false;
    }
    return true;
  });

  return {
    orderedDecls,
    deferredRecords,
    postDeferredSteps,
    enumConstants: finalEnumConstants,
    functions: finalFunctions,
    variables: finalVariables,
    macros: finalMacros,
    diagnostics,
  };
}
