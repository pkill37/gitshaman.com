import { IndexedLanguageBackend } from './language-backends';
import type { StructuralSearch } from './structural-search';
import type {
  BackendDefinition,
  BackendHover,
  LanguageBackendContext,
  SemanticQuery,
  SemanticQueryKind,
  SemanticQueryResult,
  SemanticRelationship,
} from './semantic-backend-contract';
import type { Location, SymbolReference } from './cross-reference';
import type { EngineDocument } from '../../packages/engine/src/types';
const kind = (value: string) =>
  /class/.test(value)
    ? 'class'
    : /struct/.test(value)
      ? 'struct'
      : /enum/.test(value)
        ? 'enum'
        : /interface|trait/.test(value)
          ? 'interface'
          : 'function';
const definition = (doc: EngineDocument): BackendDefinition => ({
  name: doc.name,
  kind: kind(doc.kind),
  file: doc.path,
  line: doc.startLine,
  column: 1,
  signature: doc.signature,
});
export class StructuralLanguageBackend extends IndexedLanguageBackend {
  override id = 'structural';
  override languageIds = [
    'c',
    'cpp',
    'rust',
    'go',
    'python',
    'javascript',
    'typescript',
    'java',
    'php',
  ];
  constructor(private source: StructuralSearch) {
    super(null);
    this.capabilities = {
      definition: 'partial',
      references: 'partial',
      hover: 'partial',
      documentSymbols: 'partial',
      relationships: 'partial',
      diagnostics: 'unavailable',
      typeMembers: 'unavailable',
      includeChains: 'unavailable',
    };
  }
  override async query<T extends SemanticQueryKind>(
    query: Extract<SemanticQuery, { kind: T }>
  ): Promise<SemanticQueryResult<T>> {
    let items: unknown[] = [];
    const request = query as SemanticQuery;
    switch (request.kind) {
      case 'definition': {
        const value = await this.getDefinition(request.symbolName, request);
        items = value ? [value] : [];
        break;
      }
      case 'references':
        items = await this.getReferences(request.symbolName, request);
        break;
      case 'hover': {
        const value = await this.getHover(request.symbolName, request);
        items = value ? [value] : [];
        break;
      }
      case 'documentSymbols':
        items = await this.getDocumentSymbols(query);
        break;
      case 'relationships':
        items = await this.getRelationships(query);
        break;
    }
    return {
      kind: query.kind as T,
      items: items as SemanticQueryResult<T>['items'],
      provider: this.id,
      confidence: 'medium',
      complete: false,
    };
  }
  override async getDefinition(
    name: string,
    context: LanguageBackendContext
  ): Promise<BackendDefinition | null> {
    const response = await this.source.query({
      query: name,
      mode: 'definition',
      sourcePath: context.filePath,
      line: context.position?.line,
    });
    const values = response.definitions ?? [];
    return values.length === 1 ? definition(values[0]) : null;
  }
  override async getReferences(name: string, context: LanguageBackendContext): Promise<Location[]> {
    const response = await this.source.query({
      query: name,
      mode: 'references',
      sourcePath: context.filePath,
    });
    return [
      ...(response.calls ?? []).map((call) => ({ file: call.path, line: call.line, column: 1 })),
      ...(context.includeDeclaration
        ? (response.definitions ?? []).map((doc) => ({
            file: doc.path,
            line: doc.startLine,
            column: 1,
          }))
        : []),
    ];
  }
  override async getHover(
    name: string,
    context: LanguageBackendContext
  ): Promise<BackendHover | null> {
    const value = await this.getDefinition(name, context);
    return value ? { markdown: [`\`\`\`\n${value.signature}\n\`\`\``] } : null;
  }
  override async getDocumentSymbols(context: LanguageBackendContext): Promise<SymbolReference[]> {
    const response = await this.source.query({ query: context.filePath, mode: 'definition' });
    return (response.definitions ?? []).map((doc) => ({
      name: doc.name,
      type: kind(doc.kind) as SymbolReference['type'],
      file: doc.path,
      line: doc.startLine,
      column: 1,
      isDefinition: true,
      isDeclaration: false,
      signature: doc.signature,
      references: [],
      relatedSymbols: [],
    }));
  }
  override async getRelationships(
    context: LanguageBackendContext
  ): Promise<SemanticRelationship[]> {
    const response = await this.source.query({ query: context.filePath, mode: 'callees' });
    const docs = new Map((response.relatedDocuments ?? []).map((doc) => [doc.id, doc]));
    return (response.calls ?? []).flatMap((call) => {
      const target = call.target ? docs.get(call.target) : null;
      return target
        ? [
            {
              kind: 'call' as const,
              direction: 'outgoing' as const,
              sourcePath: call.path,
              targetPath: target.path,
              symbols: [call.name],
              indexedType: 'syntax:calls',
              provider: this.id,
              confidence: 'medium' as const,
            },
          ]
        : [];
    });
  }
}
