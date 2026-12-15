import type { EngineQuery, EngineResponse } from '../../engine/src/types';
import initSqlJs from 'sql.js';
import {
  CODE_INDEX_VERSION,
  type LoadedCodeIndex,
  type CodeIndexDatabaseLike,
} from '../../../src/lib/code-index';
import type { RepositoryDataSource } from '../../../src/lib/repository-data-source';
import type { FileNode } from '../../../src/types';
import type { Snapshot } from '../src/analysis';
import type { SearchResult } from '../src/search';

export type LocalStatus = {
  snapshot: Snapshot;
  stale: boolean;
  changed: string[];
  name: string;
  identity: string;
};
export class LocalRepositorySource implements RepositoryDataSource {
  readonly owner = 'local';
  readonly readmeInGuide = true;
  repo = 'repository';
  revision = '';
  private treePromise?: Promise<FileNode[]>;
  private indexPromise?: Promise<LoadedCodeIndex>;
  private snapshot?: Snapshot;
  readonly token: string;
  constructor() {
    const sessionToken = /^#[a-f0-9]{64}$/.test(location.hash) ? location.hash.slice(1) : '';
    this.token = sessionToken || sessionStorage.getItem('gitshaman-session') || '';
    sessionStorage.setItem('gitshaman-session', this.token);
    if (sessionToken) history.replaceState(null, '', location.pathname + location.search);
  }
  private async request(url: string, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal,
    });
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        message = (JSON.parse(body) as { error?: string }).error ?? body;
      } catch {
        /* Plain text error. */
      }
      throw new Error(message || `Request failed (${response.status}).`);
    }
    return response;
  }
  configure(status: LocalStatus): void {
    if (this.snapshot?.generation !== status.snapshot.generation) {
      this.treePromise = undefined;
      this.indexPromise = undefined;
    }
    this.snapshot = status.snapshot;
    this.repo = `${status.name}-${status.snapshot.rootIdentity.slice(0, 8)}`;
    this.revision = status.snapshot.generation;
  }
  async status(): Promise<LocalStatus> {
    return (await this.request('/api/status')).json();
  }
  tree(): Promise<FileNode[]> {
    return (this.treePromise ??= this.request('/api/tree')
      .then((response) => response.json())
      .then((nodes: FileNode[]) => {
        const convert = (entries: FileNode[]): FileNode[] =>
          entries.map((node) => ({
            name: node.name,
            path: node.path,
            type: node.children ? 'directory' : 'file',
            isLoaded: true,
            children: node.children ? convert(node.children) : undefined,
          }));
        return convert(nodes);
      }));
  }
  async file(file: string, signal?: AbortSignal): Promise<{ content: string }> {
    return (await this.request(`/api/file?path=${encodeURIComponent(file)}`, signal)).json();
  }
  async image(file: string, signal?: AbortSignal): Promise<Blob> {
    return (await this.request(`/api/image?path=${encodeURIComponent(file)}`, signal)).blob();
  }
  index(): Promise<LoadedCodeIndex> {
    return (this.indexPromise ??= Promise.all([
      this.request('/api/index').then((response) => response.arrayBuffer()),
      initSqlJs({ locateFile: (file) => `/sqljs/${file}` }),
    ]).then(([bytes, SQL]) => ({
      db: new SQL.Database(new Uint8Array(bytes)) as unknown as CodeIndexDatabaseLike,
      version: CODE_INDEX_VERSION,
      fileCount: this.snapshot?.stats.fileCount ?? 0,
      buildSignature: this.snapshot?.signature ?? '',
    })));
  }
  async codeMapFile(file: string, signal?: AbortSignal): Promise<unknown> {
    return (await this.request(`/api/code-map?file=${encodeURIComponent(file)}`, signal)).json();
  }
  async query(request: EngineQuery, signal?: AbortSignal): Promise<EngineResponse> {
    return (
      await this.request(
        `/api/query?request=${encodeURIComponent(JSON.stringify(request))}`,
        signal
      )
    ).json();
  }
  async search(text: string, signal?: AbortSignal): Promise<SearchResult[]> {
    return (await this.request(`/api/search?q=${encodeURIComponent(text)}`, signal)).json();
  }
}
