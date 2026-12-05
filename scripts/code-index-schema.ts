/** SQLite compatibility schema and guide metadata for the native index export. */
import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

type IndexedGuideLink = {
  guideId: string;
  sectionId: string;
  sectionTitle: string;
  sectionOrder: number;
  path: string;
  symbolName: string | null;
  line: number | null;
  ordinal: number;
};

export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS Metadata (
  Version INTEGER NOT NULL,
  BuildSignature TEXT NOT NULL,
  CreatedAt TEXT NOT NULL,
  Owner TEXT NOT NULL,
  Repo TEXT NOT NULL,
  Branch TEXT NOT NULL,
  FileCount INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS Files (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  Path TEXT NOT NULL UNIQUE,
  Size INTEGER NOT NULL,
  IsDocumentation INTEGER NOT NULL,
  Language TEXT NOT NULL,
  Extension TEXT NOT NULL,
  ContentTruncated INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS Symbols (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  FileId INTEGER NOT NULL,
  Name TEXT NOT NULL,
  Kind TEXT NOT NULL,
  Language TEXT NOT NULL,
  Signature TEXT,
  Doc TEXT,
  StartLine INTEGER NOT NULL,
  StartColumn INTEGER NOT NULL,
  EndLine INTEGER NOT NULL,
  EndColumn INTEGER NOT NULL,
  IsDefinition INTEGER NOT NULL,
  IsDeclaration INTEGER NOT NULL,
  FOREIGN KEY (FileId) REFERENCES Files(Id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS Members (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SymbolId INTEGER NOT NULL,
  Name TEXT NOT NULL,
  Type TEXT NOT NULL,
  Line INTEGER NOT NULL,
  Ordinal INTEGER NOT NULL,
  FOREIGN KEY (SymbolId) REFERENCES Symbols(Id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS Parameters (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SymbolId INTEGER NOT NULL,
  Name TEXT NOT NULL,
  Type TEXT NOT NULL,
  Ordinal INTEGER NOT NULL,
  FOREIGN KEY (SymbolId) REFERENCES Symbols(Id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS "References" (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SymbolId INTEGER NOT NULL,
  FileId INTEGER NOT NULL,
  Line INTEGER NOT NULL,
  Column INTEGER NOT NULL,
  FOREIGN KEY (SymbolId) REFERENCES Symbols(Id) ON DELETE CASCADE,
  FOREIGN KEY (FileId) REFERENCES Files(Id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS FileSearch (
  rowid INTEGER PRIMARY KEY,
  Path TEXT NOT NULL,
  Content TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_FileSearch_Path ON FileSearch(Path);

CREATE TABLE IF NOT EXISTS SymbolSearch (
  rowid INTEGER PRIMARY KEY,
  Name TEXT NOT NULL,
  Signature TEXT,
  Doc TEXT,
  Path TEXT NOT NULL,
  Content TEXT NOT NULL,
  Kind TEXT NOT NULL,
  Language TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_SymbolSearch_Name ON SymbolSearch(Name);
CREATE INDEX IF NOT EXISTS idx_SymbolSearch_Path ON SymbolSearch(Path);

CREATE TABLE IF NOT EXISTS Edges (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SourceFileId INTEGER NOT NULL,
  TargetFileId INTEGER NOT NULL,
  Type TEXT NOT NULL,
  Symbols TEXT NOT NULL,
  FOREIGN KEY (SourceFileId) REFERENCES Files(Id) ON DELETE CASCADE,
  FOREIGN KEY (TargetFileId) REFERENCES Files(Id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_Edges_Source ON Edges(SourceFileId);
CREATE INDEX IF NOT EXISTS idx_Edges_Target ON Edges(TargetFileId);
CREATE INDEX IF NOT EXISTS idx_Edges_Type ON Edges(Type);

CREATE TABLE IF NOT EXISTS GuideLinks (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  GuideId TEXT NOT NULL,
  SectionId TEXT NOT NULL,
  SectionTitle TEXT NOT NULL,
  SectionOrder INTEGER NOT NULL,
  Path TEXT NOT NULL,
  FileId INTEGER,
  SymbolName TEXT,
  SymbolId INTEGER,
  Line INTEGER,
  Ordinal INTEGER NOT NULL,
  FOREIGN KEY (FileId) REFERENCES Files(Id) ON DELETE SET NULL,
  FOREIGN KEY (SymbolId) REFERENCES Symbols(Id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_GuideLinks_Guide ON GuideLinks(GuideId, SectionOrder);
CREATE INDEX IF NOT EXISTS idx_GuideLinks_File ON GuideLinks(FileId);
CREATE INDEX IF NOT EXISTS idx_GuideLinks_Symbol ON GuideLinks(SymbolName);

CREATE TABLE IF NOT EXISTS Concepts (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  Name TEXT NOT NULL UNIQUE,
  Kind TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ConceptLinks (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  ConceptId INTEGER NOT NULL,
  TargetType TEXT NOT NULL,
  FileId INTEGER,
  SymbolId INTEGER,
  GuideId TEXT,
  SectionId TEXT,
  Weight INTEGER NOT NULL,
  FOREIGN KEY (ConceptId) REFERENCES Concepts(Id) ON DELETE CASCADE,
  FOREIGN KEY (FileId) REFERENCES Files(Id) ON DELETE CASCADE,
  FOREIGN KEY (SymbolId) REFERENCES Symbols(Id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ConceptLinks_Concept ON ConceptLinks(ConceptId);
CREATE INDEX IF NOT EXISTS idx_ConceptLinks_File ON ConceptLinks(FileId);
CREATE INDEX IF NOT EXISTS idx_ConceptLinks_Symbol ON ConceptLinks(SymbolId);

CREATE VIEW IF NOT EXISTS Functions AS
SELECT
  s.Id AS SymbolId,
  s.FileId AS FileId,
  f.Path AS Path,
  s.Name AS Name,
  s.Signature AS Signature,
  s.Doc AS Doc,
  s.StartLine AS StartLine,
  s.EndLine AS EndLine,
  s.StartColumn AS StartColumn,
  s.EndColumn AS EndColumn,
  s.Language AS Language,
  s.Kind AS Kind,
  s.IsDefinition AS IsDefinition,
  s.IsDeclaration AS IsDeclaration
FROM Symbols s
JOIN Files f ON f.Id = s.FileId
WHERE s.Kind = 'function';

CREATE VIEW IF NOT EXISTS Structs AS
SELECT
  s.Id AS SymbolId,
  s.FileId AS FileId,
  f.Path AS Path,
  s.Name AS Name,
  s.Signature AS Signature,
  s.Doc AS Doc,
  s.StartLine AS StartLine,
  s.EndLine AS EndLine,
  s.StartColumn AS StartColumn,
  s.EndColumn AS EndColumn,
  s.Language AS Language,
  s.Kind AS Kind,
  s.IsDefinition AS IsDefinition,
  s.IsDeclaration AS IsDeclaration
FROM Symbols s
JOIN Files f ON f.Id = s.FileId
WHERE s.Kind = 'struct';

CREATE VIEW IF NOT EXISTS Classes AS
SELECT
  s.Id AS SymbolId,
  s.FileId AS FileId,
  f.Path AS Path,
  s.Name AS Name,
  s.Signature AS Signature,
  s.Doc AS Doc,
  s.StartLine AS StartLine,
  s.EndLine AS EndLine,
  s.StartColumn AS StartColumn,
  s.EndColumn AS EndColumn,
  s.Language AS Language,
  s.Kind AS Kind,
  s.IsDefinition AS IsDefinition,
  s.IsDeclaration AS IsDeclaration
FROM Symbols s
JOIN Files f ON f.Id = s.FileId
WHERE s.Kind = 'class';

CREATE VIEW IF NOT EXISTS Interfaces AS
SELECT
  s.Id AS SymbolId,
  s.FileId AS FileId,
  f.Path AS Path,
  s.Name AS Name,
  s.Signature AS Signature,
  s.Doc AS Doc,
  s.StartLine AS StartLine,
  s.EndLine AS EndLine,
  s.StartColumn AS StartColumn,
  s.EndColumn AS EndColumn,
  s.Language AS Language,
  s.Kind AS Kind,
  s.IsDefinition AS IsDefinition,
  s.IsDeclaration AS IsDeclaration
FROM Symbols s
JOIN Files f ON f.Id = s.FileId
WHERE s.Kind = 'interface';

CREATE VIEW IF NOT EXISTS Types AS
SELECT
  s.Id AS SymbolId,
  s.FileId AS FileId,
  f.Path AS Path,
  s.Name AS Name,
  s.Signature AS Signature,
  s.Doc AS Doc,
  s.StartLine AS StartLine,
  s.EndLine AS EndLine,
  s.StartColumn AS StartColumn,
  s.EndColumn AS EndColumn,
  s.Language AS Language,
  s.Kind AS Kind,
  s.IsDefinition AS IsDefinition,
  s.IsDeclaration AS IsDeclaration
FROM Symbols s
JOIN Files f ON f.Id = s.FileId
WHERE s.Kind IN ('type', 'typedef', 'enum');

CREATE VIEW IF NOT EXISTS Macros AS
SELECT
  s.Id AS SymbolId,
  s.FileId AS FileId,
  f.Path AS Path,
  s.Name AS Name,
  s.Signature AS Signature,
  s.Doc AS Doc,
  s.StartLine AS StartLine,
  s.EndLine AS EndLine,
  s.StartColumn AS StartColumn,
  s.EndColumn AS EndColumn,
  s.Language AS Language,
  s.Kind AS Kind,
  s.IsDefinition AS IsDefinition,
  s.IsDeclaration AS IsDeclaration
FROM Symbols s
JOIN Files f ON f.Id = s.FileId
WHERE s.Kind = 'macro';
`;

function getGuideMarkdownPath(owner: string, repo: string): string | null {
  const docsPath = path.join(process.cwd(), 'docs', `${owner}_${repo}.md`);
  return fs.existsSync(docsPath) ? docsPath : null;
}

function parseSectionBlocks(content: string): Array<{ frontmatter: string; content: string }> {
  const sections: Array<{ frontmatter: string; content: string }> = [];
  const lines = content.split('\n');
  let index = 0;

  while (index < lines.length) {
    if (lines[index]?.trim() !== '---') {
      index++;
      continue;
    }

    index++;
    while (index < lines.length && lines[index]?.trim() === '') index++;

    const frontmatterLines: string[] = [];
    while (index < lines.length && lines[index]?.trim() !== '---') {
      frontmatterLines.push(lines[index] ?? '');
      index++;
    }

    if (index < lines.length && lines[index]?.trim() === '---') index++;
    while (index < lines.length && lines[index]?.trim() === '') index++;

    const contentLines: string[] = [];
    while (index < lines.length && lines[index]?.trim() !== '---') {
      contentLines.push(lines[index] ?? '');
      index++;
    }

    const frontmatter = frontmatterLines.join('\n').trim();
    if (
      frontmatter.includes('id:') ||
      frontmatter.includes('title:') ||
      frontmatter.includes('fileRecommendations:')
    ) {
      sections.push({
        frontmatter,
        content: contentLines.join('\n').trim(),
      });
    }
  }

  return sections;
}

function normalizeGuidePath(
  rawPath: string
): { path: string; symbolName: string | null; line: number | null } | null {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (
    !trimmed ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('#')
  ) {
    return null;
  }

  const [pathAndMaybeSymbol, hash] = trimmed.split('#', 2);
  const [pathPart, query] = pathAndMaybeSymbol.split('?', 2);
  const pathValue = pathPart.replace(/^\.\//, '');
  if (!pathValue || pathValue.startsWith('#')) {
    return null;
  }

  const params = new URLSearchParams(query ?? '');
  const symbolName = params.get('symbol') ?? params.get('search') ?? null;
  const lineParam = params.get('line') ?? params.get('L') ?? hash?.match(/^L?(\d+)$/)?.[1] ?? null;
  const line = lineParam ? Number(lineParam) : null;

  return {
    path: pathValue,
    symbolName,
    line: Number.isFinite(line) ? line : null,
  };
}

function collectGuidePaths(
  sectionContent: string,
  sectionMeta: Record<string, unknown>
): Array<{
  path: string;
  symbolName: string | null;
  line: number | null;
}> {
  const output: Array<{ path: string; symbolName: string | null; line: number | null }> = [];
  const seen = new Set<string>();
  const push = (rawPath: unknown) => {
    if (typeof rawPath !== 'string') return;
    const normalized = normalizeGuidePath(rawPath);
    if (!normalized) return;
    const key = `${normalized.path}:${normalized.symbolName ?? ''}:${normalized.line ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    output.push(normalized);
  };

  const recommendations = sectionMeta.fileRecommendations as
    Record<string, Array<{ path?: unknown }> | undefined> | undefined;
  for (const list of Object.values(recommendations ?? {})) {
    for (const item of list ?? []) {
      push(item.path);
    }
  }

  const markdownLinkRe = /\[[^\]]+\]\(([^)\s]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = markdownLinkRe.exec(sectionContent)) !== null) {
    push(match[1]);
  }

  const codeSpanRe = /`([^`\n]+)`/g;
  while ((match = codeSpanRe.exec(sectionContent)) !== null) {
    push(match[1]);
  }

  return output;
}

export function extractGuideLinks(owner: string, repo: string): IndexedGuideLink[] {
  const markdownPath = getGuideMarkdownPath(owner, repo);
  if (!markdownPath) {
    return [];
  }

  const markdown = fs.readFileSync(markdownPath, 'utf8');
  const { data, content } = matter(markdown);
  const guideId = String(data.guideId ?? `${owner}-${repo}`);
  const links: IndexedGuideLink[] = [];

  parseSectionBlocks(content).forEach((section, sectionIndex) => {
    const sectionMeta = matter(`---\n${section.frontmatter}\n---\n`).data as Record<
      string,
      unknown
    >;
    const sectionId = String(sectionMeta.id ?? `section-${sectionIndex + 1}`);
    const sectionTitle = String(sectionMeta.title ?? sectionId);
    const paths = collectGuidePaths(section.content, sectionMeta);
    paths.forEach((target, ordinal) => {
      links.push({
        guideId,
        sectionId,
        sectionTitle,
        sectionOrder: sectionIndex,
        path: target.path,
        symbolName: target.symbolName,
        line: target.line,
        ordinal,
      });
    });
  });

  return links;
}
