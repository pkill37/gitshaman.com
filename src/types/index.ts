// GitShaman - Type Definitions

export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: FileNode[];
  size?: number;
  isExpanded?: boolean;
  isLoaded?: boolean;
}

export interface EditorTab {
  id: string;
  title: string;
  path: string;
  kind?: 'repo-file';
  isActive: boolean;
  isDirty: boolean;
  viewMode?: 'source' | 'preview';
  content?: string;
  isLoading: boolean;
  scrollToLine?: number; // Line number to scroll to when opening
  searchPattern?: string; // Pattern to search for and highlight
  navigationNonce?: number; // Bumped for repeated navigation to same target
}

type WorkspaceSearchMatchType = 'filename' | 'quoted' | 'content';

export interface WorkspaceSearchResult {
  file: string;
  line: number;
  column: number;
  preview: string;
  key: string;
  matchType: WorkspaceSearchMatchType;
  relevanceScore: number;
}

/** Symbol lookup displayed by the workspace's existing file-search view. */
export interface ReferenceSearchState {
  kind?: 'references' | 'definitions';
  requestId: number;
  workspaceId: string;
  symbolName: string;
  results: WorkspaceSearchResult[];
  selectedResultKey: string | null;
  isLoading: boolean;
  error: string | null;
}

export interface GitHubApiResponse {
  name: string;
  path: string;
  sha: string;
  size: number;
  url: string;
  html_url: string;
  git_url: string;
  download_url: string | null;
  type: 'file' | 'dir';
  content?: string;
  encoding?: string;
}

// Cloudflare Pages runtime types
declare global {
  interface R2Object {
    body: BodyInit | null;
    writeHttpMetadata(headers: Headers): void;
  }

  interface R2Bucket {
    get(key: string): Promise<R2Object | null>;
  }

  interface PagesFunctionContext<
    Env = unknown,
    Params extends Record<string, string | string[]> = Record<string, string | string[]>,
  > {
    env: Env;
    params: Params;
    request: Request;
  }

  type PagesFunction<
    Env = unknown,
    Params extends Record<string, string | string[]> = Record<string, string | string[]>,
  > = (context: PagesFunctionContext<Env, Params>) => Response | Promise<Response>;
}

// GitHub API constants
export const GITHUB_CONFIG = {
  owner: 'torvalds',
  repo: 'linux',
  branch: 'v6.1', // Very stable 6.x LTS branch
} as const;
