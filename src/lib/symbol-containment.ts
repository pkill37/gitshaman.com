import type { EngineDocument } from '../../packages/engine/src/types';

/** Scope names are syntactic evidence; only link a unique enclosing type in the same file. */
export function symbolContainment(
  documents: Array<
    Pick<EngineDocument, 'id' | 'path' | 'kind' | 'qualifiedName' | 'scope' | 'startLine'>
  >
) {
  const types = new Map<string, typeof documents>();
  for (const doc of documents) {
    if (
      !/^(class_specifier|class_definition|class_declaration|struct_specifier|struct_item|interface_declaration|trait_item)$/.test(
        doc.kind
      )
    )
      continue;
    const key = `${doc.path}\0${doc.qualifiedName}`;
    types.set(key, [...(types.get(key) ?? []), doc]);
  }
  return documents.flatMap((doc) => {
    if (!doc.scope) return [];
    const ancestors = doc.scope.split('::');
    while (ancestors.length) {
      const candidates = types.get(`${doc.path}\0${ancestors.join('::')}`) ?? [];
      if (candidates.length === 1 && candidates[0].id !== doc.id)
        return [
          {
            source: candidates[0].id,
            target: doc.id,
            path: doc.path,
            line: doc.startLine,
            evidence: 'Declared in enclosing type',
          },
        ];
      if (candidates.length > 1) return [];
      ancestors.pop();
    }
    return [];
  });
}
