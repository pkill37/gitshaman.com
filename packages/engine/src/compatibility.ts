/** Transitional SQLite export for existing editor features; native artifacts remain authoritative. */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SCHEMA_SQL, extractGuideLinks } from '../../../scripts/code-index-schema';
import { CODE_INDEX_VERSION } from '../../../src/lib/code-index';
import type { EngineCall, EngineDocument, EngineManifest } from './types';

export function exportCompatibilityIndex(options: {
  includeGuides?: boolean;
  artifact: string;
  source: string;
  output: string;
  manifest: EngineManifest;
  owner: string;
  repo: string;
  revision: string;
}): void {
  const input = new Database(path.join(options.artifact, 'build.sqlite'), {
    readonly: true,
  });
  const output = new Database(options.output);
  let sourceSpool: number | undefined;
  try {
    const hasSpoolColumns = (input.pragma('table_info(Files)') as Array<{ name: string }>).some(
      (column) => column.name === 'ContentOffset'
    );
    const fileRows = hasSpoolColumns
      ? 'SELECT Path,Language,ContentOffset,ContentLength FROM Files ORDER BY Path'
      : 'SELECT Path,Language,NULL AS ContentOffset,NULL AS ContentLength FROM Files ORDER BY Path';
    output.exec(SCHEMA_SQL);
    output
      .prepare('INSERT INTO Metadata VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        CODE_INDEX_VERSION,
        options.manifest.signature,
        new Date().toISOString(),
        options.owner,
        options.repo,
        options.revision,
        options.manifest.stats.fileCount
      );
    output.exec(
      'CREATE TABLE EngineSymbols(StableId TEXT PRIMARY KEY, SymbolId INTEGER NOT NULL); CREATE TABLE AnalysisCapabilities(Id INTEGER PRIMARY KEY, Language TEXT, Feature TEXT, Provider TEXT, Status TEXT, Detail TEXT);'
    );
    const files = new Map<string, number>();
    const fileInsert = output.prepare(
      'INSERT INTO Files(Path,Size,IsDocumentation,Language,Extension,ContentTruncated) VALUES(?,?,?,?,?,0)'
    );
    const fileSearch = output.prepare('INSERT INTO FileSearch VALUES(?,?,?)');
    const symbols = output.prepare(
      'INSERT INTO Symbols(FileId,Name,Kind,Language,Signature,Doc,StartLine,StartColumn,EndLine,EndColumn,IsDefinition,IsDeclaration) VALUES(?,?,?,?,?,NULL,?,1,?,1,1,0)'
    );
    const symbolSearch = output.prepare('INSERT INTO SymbolSearch VALUES(?,?,?,?,?,?,?,?)');
    const ids = output.prepare('INSERT OR IGNORE INTO EngineSymbols VALUES(?,?)');
    const kinds = (kind: string) =>
      /class/.test(kind)
        ? 'class'
        : /struct/.test(kind)
          ? 'struct'
          : /interface|trait/.test(kind)
            ? 'interface'
            : /enum/.test(kind)
              ? 'enum'
              : /method|constructor/.test(kind)
                ? 'method'
                : /function|variable_declarator/.test(kind)
                  ? 'function'
                  : kind;
    output.transaction(() => {
      for (const file of input.prepare(fileRows).iterate()) {
        let content: string;
        if (typeof file.ContentOffset === 'number' && typeof file.ContentLength === 'number') {
          sourceSpool ??= fs.openSync(path.join(options.artifact, 'source-content.bin'), 'r');
          const bytes = Buffer.allocUnsafe(file.ContentLength);
          let offset = 0;
          while (offset < bytes.length) {
            const read = fs.readSync(
              sourceSpool,
              bytes,
              offset,
              bytes.length - offset,
              file.ContentOffset + offset
            );
            if (!read) throw new Error(`Truncated source spool for ${String(file.Path)}`);
            offset += read;
          }
          content = bytes.toString('utf8');
        } else {
          content = fs.readFileSync(path.join(options.source, String(file.Path)), 'utf8');
        }
        const id = Number(
          fileInsert.run(
            file.Path,
            Buffer.byteLength(content),
            /\.(md|rst|txt)$/i.test(String(file.Path)) ? 1 : 0,
            file.Language,
            path.extname(String(file.Path))
          ).lastInsertRowid
        );
        files.set(String(file.Path), id);
        fileSearch.run(id, file.Path, content);
      }
      for (const row of input
        .prepare(
          "SELECT Data FROM Documents WHERE Kind!='text' AND Parent IS NULL ORDER BY Path,Name,Id"
        )
        .iterate()) {
        const doc = JSON.parse(String(row.Data)) as EngineDocument;
        const kind = kinds(doc.kind);
        const id = Number(
          symbols.run(
            files.get(doc.path),
            doc.name,
            kind,
            doc.language,
            doc.signature,
            doc.startLine,
            doc.endLine
          ).lastInsertRowid
        );
        ids.run(doc.id, id);
        symbolSearch.run(
          id,
          doc.name,
          doc.signature,
          null,
          doc.path,
          doc.signature,
          kind,
          doc.language
        );
      }
      const edgeInsert = output.prepare(
        'INSERT INTO Edges(SourceFileId,TargetFileId,Type,Symbols) VALUES(?,?,?,?)'
      );
      const references = output.prepare(
        'INSERT INTO "References"(SymbolId,FileId,Line,Column) VALUES(?,?,?,1)'
      );
      const targetQuery = input.prepare('SELECT Path FROM Documents WHERE Id=?');
      const symbolQuery = output.prepare('SELECT SymbolId FROM EngineSymbols WHERE StableId=?');
      for (const row of input
        .prepare('SELECT Data FROM Calls WHERE Target IS NOT NULL ORDER BY Path,Byte')
        .iterate()) {
        const call = JSON.parse(String(row.Data)) as EngineCall;
        const target = targetQuery.get(call.target);
        if (!target) continue;
        edgeInsert.run(files.get(call.path), files.get(String(target.Path)), 'calls', call.name);
        const symbol = symbolQuery.get(call.target);
        if (symbol) references.run(symbol.SymbolId, files.get(call.path), call.line);
      }
      if (options.includeGuides !== false) {
        const guideInsert = output.prepare(
          'INSERT INTO GuideLinks(GuideId,SectionId,SectionTitle,SectionOrder,Path,FileId,SymbolName,SymbolId,Line,Ordinal) VALUES(?,?,?,?,?,?,?,?,?,?)'
        );
        const symbolLookup = output.prepare(
          'SELECT Id FROM Symbols WHERE FileId=? AND Name=? ORDER BY Id LIMIT 1'
        );
        const conceptInsert = output.prepare(
          'INSERT OR IGNORE INTO Concepts(Name,Kind) VALUES(?,?)'
        );
        const conceptLookup = output.prepare('SELECT Id FROM Concepts WHERE Name=?');
        const linkInsert = output.prepare(
          'INSERT INTO ConceptLinks(ConceptId,TargetType,FileId,SymbolId,GuideId,SectionId,Weight) VALUES(?,?,?,?,?,?,?)'
        );
        for (const link of extractGuideLinks(options.owner, options.repo)) {
          const fileId = files.get(link.path) ?? null;
          const symbolId =
            fileId && link.symbolName
              ? (symbolLookup.get(fileId, link.symbolName)?.Id ?? null)
              : null;
          guideInsert.run(
            link.guideId,
            link.sectionId,
            link.sectionTitle,
            link.sectionOrder,
            link.path,
            fileId,
            link.symbolName,
            symbolId,
            link.line,
            link.ordinal
          );
          if (link.sectionTitle.trim()) {
            conceptInsert.run(link.sectionTitle.trim(), 'guide');
            const conceptId = conceptLookup.get(link.sectionTitle.trim())!.Id;
            linkInsert.run(conceptId, 'guide', fileId, symbolId, link.guideId, link.sectionId, 40);
          }
        }
      }
      const capability = output.prepare(
        'INSERT INTO AnalysisCapabilities(Language,Feature,Provider,Status,Detail) VALUES(?,?,?,?,?)'
      );
      for (const language of options.manifest.languages)
        for (const feature of [
          'definition',
          'references',
          'documentSymbols',
          'relationships',
          'calls',
        ])
          capability.run(
            language,
            feature,
            'tree-sitter',
            language === 'text' ? 'unavailable' : 'partial',
            'Source-only syntax resolution; ambiguous or unknown receiver types remain unresolved.'
          );
    })();
    output.exec('ANALYZE;');
  } finally {
    if (sourceSpool !== undefined) fs.closeSync(sourceSpool);
    input.close();
    output.close();
  }
}
