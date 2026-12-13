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
  id?: string;
  kind: string;
  loc?: ClangSourceLoc;
  range?: ClangSourceRange;
  name?: string;
  mangledName?: string;
  isImplicit?: boolean;
  implicit?: boolean;
  isUsed?: boolean;
  isReferenced?: boolean;
  tagUsed?: "struct" | "union" | "class" | "enum";
  completeDefinition?: boolean;
  isBitfield?: boolean;
  variadic?: boolean;
  storageClass?: string;
  inline?: boolean;
  type?: ClangTypeRef;
  fixedUnderlyingType?: ClangTypeRef;
  value?: string | number | boolean;
  text?: string;
  param?: string;
  size?: number;
  decl?: { id?: string; kind?: string; name?: string };
  ownedTagDecl?: { id?: string; kind?: string; name?: string };
  previousDecl?: string;
  parentDeclContextId?: string;
  inner?: ClangNode[];
}

export interface ClangTranslationUnit extends ClangNode {
  kind: "TranslationUnitDecl";
  inner?: ClangNode[];
}
