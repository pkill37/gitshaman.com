import path from 'node:path';
import Database from 'better-sqlite3';
import type { Snapshot } from './analysis';

export type SearchResult = {
  path: string;
  startLine: number;
  endLine: number;
  snippet: string;
  score: number;
  provider: 'lexical' | 'structural';
  snapshot: string;
};
function chunkSearchResult(
  row: Record<string, unknown>,
  score: number,
  provider: SearchResult['provider'],
  snapshot: string
): SearchResult {
  return {
    path: String(row.Path),
    startLine: Number(row.StartLine),
    endLine: Number(row.EndLine),
    snippet: String(row.Content),
    score,
    provider,
    snapshot,
  };
}

export async function search(
  directory: string,
  snapshot: Snapshot,
  text: string,
  signal?: AbortSignal
): Promise<SearchResult[]> {
  if (!text.trim() || text.length > 2000) throw new Error('Search requires 1–2000 characters.');
  if (snapshot.version === 2) {
    const { queryGeneration } = await import('./query');
    const response = await queryGeneration(
      directory,
      snapshot,
      { query: text, mode: 'structural' },
      signal
    );
    return response.results.map((hit) => ({
      path: hit.path,
      startLine: hit.startLine,
      endLine: hit.endLine,
      snippet: hit.snippet,
      score: hit.score,
      provider: 'structural' as const,
      snapshot: response.snapshot,
    }));
  }
  const db = new Database(path.join(directory, 'retrieval.sqlite'), { readonly: true });
  try {
    const terms = text.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 20) ?? [];
    const rows = terms.length
      ? db
          .prepare(
            `SELECT c.*, bm25(ChunkSearch) AS Rank FROM ChunkSearch JOIN Chunks c ON c.Id = ChunkSearch.rowid WHERE ChunkSearch MATCH ? ORDER BY Rank LIMIT 100`
          )
          .bind(terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR '))
          .all()
      : [];
    const results = new Map<number, SearchResult>();
    rows.forEach((row, rank) =>
      results.set(
        Number(row.Id),
        chunkSearchResult(row, 1 / (rank + 1), 'lexical', snapshot.signature)
      )
    );
    return [...results.values()].sort((a, b) => b.score - a.score).slice(0, 30);
  } finally {
    db.close();
  }
}
