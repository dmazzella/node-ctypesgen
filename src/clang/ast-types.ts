export interface ClangSourceLoc {
  offset?: number;
  file?: string;
  line?: number;
  col?: number;
  tokLen?: number;
  includedFrom?: { file?: string };
  spellingLoc?: ClangSourceLoc;
  expansionLoc?: ClangSourceLoc;
}

export interface ClangSourceRange {
  begin?: ClangSourceLoc;
  end?: ClangSourceLoc;
}

export interface ClangTypeRef {
  qualType: string;
  desugaredQualType?: string;
  typeAliasDeclId?: string;
}

export interface ClangNode {
  id: string;
  kind: string;
  loc?: ClangSourceLoc;
  range?: ClangSourceRange;
  isImplicit?: boolean;
  isReferenced?: boolean;
  name?: string;
  mangledName?: string;
  tagUsed?: "struct" | "union" | "enum" | "class";
  completeDefinition?: boolean;
  type?: ClangTypeRef;
  fixedUnderlyingType?: ClangTypeRef;
  storageClass?: string;
  inline?: boolean;
  variadic?: boolean;
  isBitfield?: boolean;
  value?: string | number | boolean;
  valueCategory?: string;
  opcode?: string;
  text?: string;
  param?: string;
  paramIdx?: number;
  args?: string[];
  previousDecl?: string;
  decl?: {
    id: string;
    kind: string;
    name?: string;
    tagUsed?: string;
  };
  ownedTagDecl?: {
    id: string;
    kind: string;
    name?: string;
  };
  inner?: ClangNode[];
}

export interface ClangTranslationUnit extends ClangNode {
  kind: "TranslationUnitDecl";
  inner?: ClangNode[];
}
