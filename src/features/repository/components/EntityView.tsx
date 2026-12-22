'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import SidebarSearchHeader from './SidebarSearchHeader';
import { getStructuralSearch } from '@/lib/structural-search';
import { getCodeIndexFromStatic, type CuratedRepoSourceMode } from '@/lib/repo-static';
import { getRepositoryDataSource } from '@/lib/repository-data-source';
import { getProjectConfig } from '@/lib/project-guides';
import { graphFromLegacyIndex, graphFromResponse, type EntityGraph } from '@/lib/entity-graph';
import './entity-list.css';

interface EntityViewProps {
  owner: string;
  repo: string;
  revision?: string;
  onOpenFile: (path: string, searchPattern?: string, scrollToLine?: number) => void;
  isActive?: boolean;
  sourceMode?: CuratedRepoSourceMode;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
}
const EMPTY: EntityGraph = {
  nodes: [],
  edges: [],
  total: 0,
  complete: true,
  relationshipsAvailable: true,
};
export function EntityView({
  owner,
  repo,
  revision,
  isActive = true,
  sourceMode = 'r2-bucket',
  searchQuery = '',
  onSearchQueryChange,
  onOpenFile,
}: EntityViewProps) {
  const branch =
    getRepositoryDataSource(owner, repo)?.revision ||
    revision ||
    getProjectConfig(owner, repo)?.defaultRevision ||
    'main';
  const context = `${owner}/${repo}@${branch}:${sourceMode}`;
  const list = useRef<HTMLUListElement>(null);
  const request = searchQuery.trim() || '*';
  const key = `${context}:${request}`;
  const cache = useRef(new Map<string, EntityGraph>());
  const [state, setState] = useState<{
    key: string;
    data: EntityGraph;
    loading: boolean;
    error: string | null;
  }>({ key: '', data: EMPTY, loading: false, error: null });
  const data = state.key === key ? state.data : EMPTY;
  const loading = state.key !== key || state.loading;
  const error = state.key === key ? state.error : null;
  const entities = useMemo(
    () =>
      [...data.nodes].sort(
        (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path) || a.line - b.line
      ),
    [data.nodes]
  );
  useEffect(() => {
    if (!isActive) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        const hit = cache.current.get(key);
        if (hit) {
          setState({ key, data: hit, loading: false, error: null });
          return;
        }
        setState({ key, data: EMPTY, loading: true, error: null });
        void (async () => {
          const source = await getStructuralSearch(owner, repo, branch, sourceMode);
          controller.signal.throwIfAborted();
          let graph: EntityGraph;
          if (source)
            graph = graphFromResponse(
              await source.query(
                { query: request, mode: 'entities', entityFilter: 'records', limit: 80 },
                controller.signal
              )
            );
          else {
            const index = await getCodeIndexFromStatic(owner, repo, branch, { sourceMode });
            controller.signal.throwIfAborted();
            if (!index)
              throw new Error(
                'No symbol index is available. Analyze this repository or rebuild its corpus index to explore entities.'
              );
            graph = graphFromLegacyIndex(index, request === '*' ? '' : request);
          }
          controller.signal.throwIfAborted();
          if (cache.current.size >= 12) cache.current.delete(cache.current.keys().next().value!);
          cache.current.set(key, graph);
          setState({ key, data: graph, loading: false, error: null });
        })().catch((error) => {
          if (!controller.signal.aborted)
            setState({
              key,
              data: EMPTY,
              loading: false,
              error: error instanceof Error ? error.message : 'Failed to load entities',
            });
        });
      },
      searchQuery.trim() ? 200 : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [owner, repo, branch, sourceMode, key, request, isActive, searchQuery]);
  useEffect(() => {
    list.current?.scrollTo(0, 0);
  }, [data]);
  return (
    <section className="entity-view" aria-label="Entities">
      <div className="entity-list-heading">
        <h2>Entities</h2>
        <span className="entity-list-count" role="status" aria-label="Entity count">
          {loading
            ? 'Loading…'
            : error
              ? 'Unavailable'
              : `${data.nodes.length}${!data.complete ? '+' : ''}`}
        </span>
      </div>
      <SidebarSearchHeader
        query={searchQuery}
        onQueryChange={(query) => onSearchQueryChange?.(query)}
        placeholder="Filter structs, classes, types, paths…"
        ariaLabel="Search entities"
      />
      {error ? (
        <p className="entity-list-message" role="alert">
          {error}
        </p>
      ) : loading ? (
        <p className="entity-list-message" role="status">
          Loading entities…
        </p>
      ) : !entities.length ? (
        <p className="entity-list-message">No structs, classes, or types match this query.</p>
      ) : (
        <ul className="entity-list" aria-label="Entity definitions" ref={list}>
          {entities.map((entity) => (
            <li key={entity.id}>
              <button
                type="button"
                className="entity-list-row"
                data-entity-id={entity.id}
                data-kind={entity.kind}
                aria-label={`${entity.name}, ${entity.kind}, ${entity.path}:${entity.line}`}
                title={`${entity.signature}\n${entity.path}:${entity.line}\nOpen source`}
                onClick={() => onOpenFile(entity.path, entity.name, entity.line)}
              >
                <span className="entity-list-kind" aria-hidden="true">
                  {entity.kind === 'struct' ? 'S' : entity.kind === 'class' ? 'C' : 'T'}
                </span>
                <span className="entity-list-description">
                  <span className="entity-list-name">{entity.name}</span>
                  <span className="entity-list-location">
                    <span>{entity.path}</span>
                    <span>:{entity.line}</span>
                  </span>
                </span>
                <span className="entity-list-open" aria-hidden="true">
                  ↗
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!loading && !error && !data.complete && (
        <p className="entity-list-limit">
          Showing {entities.length}
          {data.relationshipsAvailable && data.total > entities.length ? ` of ${data.total}` : '+'}.
          Refine your search to see more.
        </p>
      )}
    </section>
  );
}
