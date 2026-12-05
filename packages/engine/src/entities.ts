import type { EngineDocument } from './types';

/** Record declarations model entities; routines, aliases and enum values do not. */
export const RECORD_KINDS = [
  'struct',
  'struct_specifier',
  'struct_item',
  'class',
  'class_specifier',
  'class_definition',
  'class_declaration',
] as const;

export function isRecordEntity(doc: Pick<EngineDocument, 'kind' | 'name'>) {
  return !!doc.name.trim() && RECORD_KINDS.some((kind) => kind === doc.kind);
}
