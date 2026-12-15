import type { EngineQuery, EngineResponse } from '../../packages/engine/src/types';
import type { AndroidWorkspaceSource } from './android/source';
import type { FileNode } from '@/types';
import type { LoadedCodeIndex } from './code-index';
import type { FileFetchResult } from './file-fetch-debug';

/** Optional host-provided data for the shared repository interface. */
export interface RepositoryDataSource {
  owner: string;
  repo: string;
  revision: string;
  /** Show README.md selections in the guide instead of opening editor tabs. */
  readmeInGuide?: boolean;
  workspace?: AndroidWorkspaceSource;
  tree(): Promise<FileNode[]>;
  file(path: string, signal?: AbortSignal): Promise<FileFetchResult>;
  image?(path: string, signal?: AbortSignal): Promise<Blob>;
  index(): Promise<LoadedCodeIndex>;
  codeMapFile?(file: string, signal?: AbortSignal): Promise<unknown>;
  query?(request: EngineQuery, signal?: AbortSignal): Promise<EngineResponse>;
}

let source: RepositoryDataSource | undefined;

export function registerRepositoryDataSource(next: RepositoryDataSource): void {
  source = next;
}

export function getRepositoryDataSource(
  owner: string,
  repo: string
): RepositoryDataSource | undefined {
  return source?.owner === owner && source.repo === repo ? source : undefined;
}

export function directoryFromTree(tree: FileNode[], path: string): FileNode[] {
  let entries = tree;
  for (const part of path.split('/').filter(Boolean)) {
    entries =
      entries.find((entry) => entry.name === part && entry.type === 'directory')?.children ?? [];
  }
  return entries;
}
