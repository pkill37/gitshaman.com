'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import SidebarSearchHeader from './SidebarSearchHeader';
import { getStructuralSearch } from '@/lib/structural-search';
import { getCodeIndexFromStatic, type CuratedRepoSourceMode } from '@/lib/repo-static';
import { getRepositoryDataSource } from '@/lib/repository-data-source';
import { getProjectConfig } from '@/lib/project-guides';
import {
  ENTITY_HEIGHT,
  ENTITY_WIDTH,
  graphFromLegacyIndex,
  graphFromResponse,
  layoutEntityGraph,
  type EntityGraph,
} from '@/lib/entity-graph';
import './entity-graph.css';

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
  const [focus, setFocus] = useState<{ context: string; query: string; id: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);
  const marker = useId().replace(/:/g, '');
  const focused = focus?.context === context && focus.query === searchQuery ? focus.id : null;
  const request = focused || searchQuery.trim() || '*';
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
  const selected = data.nodes.find((node) => node.id === selectedId);
  const layout = useMemo(() => layoutEntityGraph(data), [data]);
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
              await source.query({ query: request, mode: 'entities', limit: 80 }, controller.signal)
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
              error: error instanceof Error ? error.message : 'Failed to load entity graph',
            });
        });
      },
      searchQuery.trim() && !focused ? 200 : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [owner, repo, branch, sourceMode, key, request, isActive, searchQuery, focused]);
  useEffect(() => {
    viewport.current?.scrollTo(0, 0);
  }, [data]);
  const fit = () => {
    if (viewport.current)
      setZoom(Math.max(0.2, Math.min(1, (viewport.current.clientWidth - 16) / layout.width)));
  };
  return (
    <section className="entity-view" aria-label="Entity relationships">
      <SidebarSearchHeader
        titleLabel="Entities"
        query={searchQuery}
        onQueryChange={(query) => {
          setFocus(null);
          setSelectedId(null);
          onSearchQueryChange?.(query);
        }}
        placeholder="Search symbols or paths…"
        ariaLabel="Search entities"
        statusVisible={loading}
        statusLoading={loading}
        statusReady={!loading && !error}
        statusError={!!error}
        statusLabel={loading ? 'Loading entity graph' : 'Entity graph ready'}
      />
      <div className="entity-graph-toolbar" role="toolbar" aria-label="Entity graph controls">
        <button
          type="button"
          aria-label="Zoom out entity graph"
          onClick={() => setZoom((z) => Math.max(0.2, z - 0.15))}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Zoom in entity graph"
          onClick={() => setZoom((z) => Math.min(2, z + 0.15))}
        >
          +
        </button>
        <button type="button" onClick={fit}>
          Fit graph
        </button>
        <button
          type="button"
          onClick={() => {
            setFocus(null);
            setSelectedId(null);
            onSearchQueryChange?.('');
            setZoom(1);
          }}
        >
          Overview
        </button>
      </div>
      <div className="entity-graph-summary" role="status" aria-label="Entity graph status">
        {loading
          ? 'Loading indexed symbols…'
          : error
            ? 'Entity graph unavailable'
            : `${data.nodes.length}${data.relationshipsAvailable && data.total > data.nodes.length ? ` of ${data.total}` : ''} entities · ${data.edges.length} relationships${!data.complete ? ' · limited view' : ''}`}
      </div>
      {!loading && !error && !data.relationshipsAvailable && (
        <p className="entity-graph-notice">
          This index contains symbols without confirmed symbol relationships. Rebuild the repository
          index to load connections.
        </p>
      )}
      <div
        className="entity-graph-viewport"
        ref={viewport}
        aria-busy={loading}
        tabIndex={0}
        aria-label="Pan entity graph"
      >
        {error ? (
          <p className="entity-graph-empty" role="alert">
            {error}
          </p>
        ) : loading ? (
          <p className="entity-graph-empty">Loading entity graph…</p>
        ) : !data.nodes.length ? (
          <p className="entity-graph-empty">No indexed entities match this query.</p>
        ) : (
          <div style={{ width: layout.width * zoom, height: layout.height * zoom }}>
            <div
              className="entity-graph-canvas"
              style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}
            >
              <svg
                width={layout.width}
                height={layout.height}
                role="img"
                aria-label="Entity relationship graph"
              >
                <defs>
                  <marker
                    id={marker}
                    markerWidth="10"
                    markerHeight="8"
                    refX="9"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M0,0 L10,4 L0,8 Z" />
                  </marker>
                </defs>
                {layout.edges.map((edge) => (
                  <path
                    key={edge.id}
                    className="entity-graph-edge"
                    data-source={edge.source}
                    data-target={edge.target}
                    d={edge.points
                      .map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`)
                      .join(' ')}
                    markerEnd={`url(#${marker})`}
                  >
                    <title>{`${data.nodes.find((node) => node.id === edge.source)?.name} calls ${data.nodes.find((node) => node.id === edge.target)?.name}\n${edge.sites.map((site) => `${site.path}:${site.line} · ${site.evidence}`).join('\n')}`}</title>
                  </path>
                ))}
              </svg>
              {layout.nodes.map((node) => (
                <button
                  type="button"
                  key={node.id}
                  className="entity-graph-node"
                  data-entity-id={node.id}
                  data-kind={node.kind}
                  aria-pressed={node.id === selectedId}
                  aria-label={`${node.name}, ${node.kind}, ${node.path}:${node.line}`}
                  title={`${node.signature}\n${node.path}:${node.line}`}
                  onClick={() => setSelectedId(node.id)}
                  onDoubleClick={() => onOpenFile(node.path, node.name, node.line)}
                  style={{ left: node.x, top: node.y, width: ENTITY_WIDTH, height: ENTITY_HEIGHT }}
                >
                  <span className="entity-graph-node-kind">{node.kind}</span>
                  <strong>{node.name}</strong>
                  <small>
                    {node.path}:{node.line}
                  </small>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {selected && (
        <aside className="entity-graph-inspector" aria-label="Selected entity">
          <button
            type="button"
            aria-label="Close entity details"
            onClick={() => setSelectedId(null)}
          >
            Close details
          </button>
          <strong>{selected.name}</strong>
          <code>{selected.signature}</code>
          <span>
            {selected.path}:{selected.line}
          </span>
          <div>
            <button
              type="button"
              onClick={() => onOpenFile(selected.path, selected.name, selected.line)}
            >
              Open source
            </button>
            {data.relationshipsAvailable && (
              <button
                type="button"
                onClick={() => setFocus({ context, query: searchQuery, id: selected.id })}
              >
                Explore connections
              </button>
            )}
          </div>
          <ul aria-label="Selected entity relationships">
            {data.edges
              .filter((edge) => edge.source === selected.id || edge.target === selected.id)
              .map((edge) => (
                <li key={edge.id}>
                  {edge.source === selected.id ? 'Calls ' : 'Called by '}
                  {
                    data.nodes.find(
                      (node) =>
                        node.id === (edge.source === selected.id ? edge.target : edge.source)
                    )?.name
                  }
                  {edge.sites.map((site) => (
                    <button
                      key={`${site.path}:${site.line}`}
                      type="button"
                      title={site.evidence}
                      onClick={() => onOpenFile(site.path, undefined, site.line)}
                    >
                      Call site · {site.path}:{site.line}
                    </button>
                  ))}
                </li>
              ))}
          </ul>
        </aside>
      )}
      {!loading && !error && data.nodes.length > 0 && (
        <p className="entity-graph-notice">
          Arrows show confirmed calls. Select a node to inspect evidence or open its source.
        </p>
      )}
    </section>
  );
}
