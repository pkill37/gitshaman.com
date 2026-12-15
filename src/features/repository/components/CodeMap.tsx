'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ENTITY_HEIGHT, ENTITY_WIDTH } from '@/lib/entity-graph-dimensions';
import type { CuratedRepoSourceMode } from '@/lib/repo-static';
import { buildCuratedRepoUrlForSource } from '@/lib/curated-content-url';
import { getRepositoryDataSource } from '@/lib/repository-data-source';
import type { CodeMapChunk, CodeMapLayout, CodeMapManifest } from '@/lib/code-map-data';
import './code-map.css';

const MAX_VISIBLE_MAP_CHUNKS = 6;
const EMPTY_LAYOUT: CodeMapLayout = { width: 1, height: 1, nodes: [], edges: [] };

type MapView = { zoom: number; x: number; y: number };

function zoomAt(view: MapView, factor: number, x: number, y: number): MapView {
  const zoom = Math.min(4, Math.max(0.005, view.zoom * factor));
  return {
    zoom,
    x: x - ((x - view.x) * zoom) / view.zoom,
    y: y - ((y - view.y) * zoom) / view.zoom,
  };
}

export default function CodeMap({
  owner,
  repo,
  revision,
  sourceMode,
  onOpenFile,
  initialPath,
}: {
  owner: string;
  repo: string;
  revision: string;
  sourceMode: CuratedRepoSourceMode;
  onOpenFile: (path: string, searchPattern?: string, line?: number) => void;
  initialPath?: string;
}) {
  const [result, setResult] = useState<{
    key: string;
    request: string;
    complete: boolean;
    layout: CodeMapLayout;
    loadMoreError?: string;
    error?: string;
  }>();
  const chunkCache = useRef<{ key: string; chunks: Map<string, CodeMapChunk> }>({
    key: '',
    chunks: new Map(),
  });
  const [focus, setFocus] = useState<{ key: string; id: string } | null>(null);
  const [selected, setSelected] = useState<{ key: string; id: string; name: string } | null>(null);
  const initialPathRef = useRef(initialPath);
  const marker = useId().replace(/:/g, '');
  const overviewCache = useRef<typeof result>(undefined);
  const stage = useRef<HTMLDivElement>(null);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const fitPending = useRef(false);
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const { zoom } = view;
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  const [drag, setDrag] = useState<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const key = `${owner}/${repo}@${revision}:${sourceMode}`;
  const request = focus?.key === key ? focus.id : '*';
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      if (request === '*' && overviewCache.current?.key === key) {
        setResult(overviewCache.current);
        return;
      }
      if (chunkCache.current.key !== key) chunkCache.current = { key, chunks: new Map() };
      const base = buildCuratedRepoUrlForSource(
        owner,
        repo,
        revision,
        'engine/code-map',
        sourceMode
      );
      const local = getRepositoryDataSource(owner, repo);
      const readMapFile = async (file: string): Promise<unknown> => {
        if (local) {
          if (!local.codeMapFile)
            throw new Error(
              'No precomputed code map is available for this repository. Rebuild its index to generate one.'
            );
          return local.codeMapFile(file, controller.signal);
        }
        const response = await fetch(`${base}/${file}`, { signal: controller.signal });
        if (response.status === 404 && file === 'manifest.json')
          throw new Error(
            'No precomputed code map is available for this repository. Rebuild its index to generate one.'
          );
        if (!response.ok) throw new Error(`Code map unavailable (${response.status})`);
        return response.json();
      };
      const manifest = (await readMapFile('manifest.json')) as CodeMapManifest;
      if (manifest.version !== 2 || !Array.isArray(manifest.chunks))
        throw new Error(
          'The precomputed code map is incompatible. Rebuild its index to update it.'
        );
      const files = new Set(manifest.chunks.map((chunk) => chunk.file));
      const loadChunk = async (file: string): Promise<CodeMapChunk> => {
        if (!files.has(file) || !/^\d+\.json$/.test(file))
          throw new Error('Invalid code map chunk.');
        const cached = chunkCache.current.chunks.get(file);
        if (cached) return cached;
        const data = (await readMapFile(file)) as CodeMapChunk;
        controller.signal.throwIfAborted();
        chunkCache.current.chunks.set(file, data);
        return data;
      };
      if (request !== '*') {
        const source = [...chunkCache.current.chunks.values()].find((chunk) =>
          chunk.nodes.some((node) => node.id === request)
        );
        if (!source || !source.neighbors?.[request])
          throw new Error('The selected symbol is not in this code map.');
        const links = source.neighbors[request];
        const linked = await Promise.all(
          [...new Set(links.map((link) => link.file))].map(loadChunk)
        );
        const ids = new Set([request, ...links.map((link) => link.id)]);
        const parts = [source, ...linked];
        const nodes = [
          ...new Map(
            parts
              .flatMap((part) => part.nodes)
              .filter((node) => ids.has(node.id))
              .map((node) => [node.id, node])
          ).values(),
        ];
        const edges = [
          ...new Map(
            parts
              .flatMap((part) => part.edges)
              .filter(
                (edge) =>
                  ids.has(edge.source) &&
                  ids.has(edge.target) &&
                  (edge.source === request || edge.target === request)
              )
              .map((edge) => [edge.id, edge])
          ).values(),
        ];
        if (nodes.length !== ids.size)
          throw new Error('The selected symbol’s map connections are incomplete.');
        const xs = [
          ...nodes.flatMap((node) => [node.x, node.x + ENTITY_WIDTH]),
          ...edges.flatMap((edge) => edge.points.map((point) => point.x)),
        ];
        const ys = [
          ...nodes.flatMap((node) => [node.y, node.y + ENTITY_HEIGHT]),
          ...edges.flatMap((edge) => edge.points.map((point) => point.y)),
        ];
        const left = Math.min(...xs) - 24,
          top = Math.min(...ys) - 24;
        const layout = {
          width: Math.max(...xs) - left + 24,
          height: Math.max(...ys) - top + 24,
          nodes: nodes.map((node) => ({ ...node, x: node.x - left, y: node.y - top })),
          edges: edges.map((edge) => ({
            ...edge,
            points: edge.points.map((point) => ({ x: point.x - left, y: point.y - top })),
          })),
        };
        controller.signal.throwIfAborted();
        setResult({ key, request, layout, complete: true });
        return;
      }
      const preferred = initialPathRef.current;
      const chunks = [...manifest.chunks].sort(
        (a, b) =>
          Number(b.paths.includes(preferred ?? '')) - Number(a.paths.includes(preferred ?? ''))
      );
      const allChunks = [...chunks];
      const nodes: CodeMapLayout['nodes'] = [];
      const edges: CodeMapLayout['edges'] = [];
      let first = true;
      while (chunks.length) {
        controller.signal.throwIfAborted();
        const viewport = stage.current;
        if (!first && !viewport) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 16));
          continue;
        }
        const position = viewRef.current;
        const margin = 180 / position.zoom;
        const left = -position.x / position.zoom - margin;
        const top = -position.y / position.zoom - margin;
        const right = ((viewport?.clientWidth ?? 0) - position.x) / position.zoom + margin;
        const bottom = ((viewport?.clientHeight ?? 0) - position.y) / position.zoom + margin;
        const centerX = (left + right) / 2,
          centerY = (top + bottom) / 2;
        const nearby = first
          ? []
          : allChunks
              .filter(
                ({ bounds }) =>
                  bounds &&
                  bounds.right >= left &&
                  bounds.left <= right &&
                  bounds.bottom >= top &&
                  bounds.top <= bottom
              )
              .sort((a, b) => {
                const distance = (bounds: typeof a.bounds) =>
                  Math.hypot(
                    (bounds.left + bounds.right) / 2 - centerX,
                    (bounds.top + bounds.bottom) / 2 - centerY
                  );
                return distance(a.bounds) - distance(b.bounds);
              })
              .slice(0, MAX_VISIBLE_MAP_CHUNKS);
        const index = first ? 0 : chunks.findIndex((chunk) => nearby.includes(chunk));
        if (index < 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 200));
          continue;
        }
        const [chunk] = chunks.splice(index, 1);
        const data = await loadChunk(chunk.file);
        nodes.push(...data.nodes);
        edges.push(...data.edges);
        const ids = new Set(nodes.map((node) => node.id));
        const next = {
          key,
          request,
          complete: chunks.length === 0,
          layout: {
            width: manifest.width,
            height: manifest.height,
            nodes: [...nodes],
            edges: edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
          },
        };
        if (first && preferred) {
          const target = nodes.find((node) => node.path === preferred);
          if (target) {
            const nextView = { zoom: 1, x: -target.x + 24, y: -target.y + 24 };
            viewRef.current = nextView;
            setView(nextView);
          }
        }
        first = false;
        if (next.complete) overviewCache.current = next;
        setResult(next);
        if (!next.complete) await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
      if (first) {
        const next = {
          key,
          request,
          complete: true,
          layout: { width: manifest.width, height: manifest.height, nodes: [], edges: [] },
        };
        overviewCache.current = next;
        setResult(next);
      }
    })().catch((error) => {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : 'Unable to load code map.';
        setResult((previous) =>
          previous?.key === key && previous.request === request
            ? { ...previous, loadMoreError: message }
            : { key, request, layout: EMPTY_LAYOUT, complete: true, error: message }
        );
      }
    });
    return () => controller.abort();
  }, [owner, repo, revision, sourceMode, key, request]);
  const current = result?.key === key && result.request === request ? result : undefined;
  const layout = current?.layout ?? EMPTY_LAYOUT;
  useEffect(() => {
    const viewport = stage.current;
    if (!viewport) return;
    const update = () =>
      setViewportSize({ width: viewport.clientWidth, height: viewport.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [current]);
  const visible = useMemo(() => {
    // Keep small graphs intact; large graphs mount only nodes near the viewport.
    if (layout.nodes.length <= 80)
      return { nodes: layout.nodes, edges: layout.edges, dense: false };
    if (!viewportSize.width || !viewportSize.height) return { nodes: [], edges: [], dense: false };
    const margin = 180 / view.zoom;
    const left = -view.x / view.zoom - margin;
    const top = -view.y / view.zoom - margin;
    const right = (viewportSize.width - view.x) / view.zoom + margin;
    const bottom = (viewportSize.height - view.y) / view.zoom + margin;
    const candidates = layout.nodes.filter(
      (node) =>
        node.x + ENTITY_WIDTH >= left &&
        node.x <= right &&
        node.y + ENTITY_HEIGHT >= top &&
        node.y <= bottom
    );
    const dense = candidates.length > 200;
    const centerX = (left + right) / 2,
      centerY = (top + bottom) / 2;
    const nodes = dense
      ? candidates
          .sort(
            (a, b) =>
              Math.hypot(a.x - centerX, a.y - centerY) - Math.hypot(b.x - centerX, b.y - centerY)
          )
          .slice(0, 200)
      : candidates;
    const ids = new Set(nodes.map((node) => node.id));
    const edges = layout.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target));
    return { nodes, edges, dense };
  }, [layout, view, viewportSize]);
  const fitGraph = useCallback(() => {
    const viewport = stage.current;
    if (!viewport || !layout.nodes.length) return;
    const width = viewport.clientWidth,
      height = viewport.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(
      2,
      Math.max(0.005, Math.min((width - 24) / layout.width, (height - 24) / layout.height))
    );
    setView({
      zoom: scale,
      x: (width - layout.width * scale) / 2,
      y: (height - layout.height * scale) / 2,
    });
  }, [layout]);
  useEffect(() => {
    if (fitPending.current && current && stage.current) {
      fitPending.current = false;
      fitGraph();
    }
  }, [current, fitGraph]);
  useEffect(() => {
    const viewport = stage.current;
    if (!viewport) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const x = event.clientX - rect.left,
        y = event.clientY - rect.top;
      const delta =
        event.deltaMode === 1
          ? event.deltaY * 16
          : event.deltaMode === 2
            ? event.deltaY * viewport.clientHeight
            : event.deltaY;
      setView((old) => zoomAt(old, Math.exp(-delta * 0.0015), x, y));
    };
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => viewport.removeEventListener('wheel', wheel);
  }, [current]);
  const zoomBy = (factor: number) => {
    const viewport = stage.current;
    if (!viewport) return;
    const x = viewport.clientWidth / 2,
      y = viewport.clientHeight / 2;
    setView((old) => zoomAt(old, factor, x, y));
  };
  return (
    <section className="code-map" aria-label="Code map">
      <header>
        <div>
          <strong>Code map</strong>
          <small>Calls and indexed symbols</small>
        </div>
        <div className="code-map-controls" role="toolbar" aria-label="Map controls">
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out"
            onClick={() => zoomBy(1 / 1.25)}
          >
            −
          </button>
          <span className="code-map-zoom" aria-label="Zoom level">
            {Math.round(zoom * 100)}%
          </span>
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1.25)}>
            +
          </button>
          <button
            type="button"
            className="code-map-fit"
            onClick={fitGraph}
            disabled={!layout.nodes.length}
          >
            Fit
          </button>
          <button
            type="button"
            className="code-map-fit"
            onClick={() => {
              setSelected(null);
              if (request === '*') fitGraph();
              else {
                fitPending.current = true;
                setFocus(null);
              }
            }}
          >
            Overview
          </button>
        </div>
      </header>
      {selected?.key === key && current && !current.error && (
        <div className="code-map-selection">
          <span>{selected.name}</span>
          <button
            type="button"
            onClick={() => {
              fitPending.current = true;
              setFocus({ key, id: selected.id });
              setView({ zoom: 1, x: 0, y: 0 });
            }}
          >
            Explore callers &amp; callees
          </button>
          {focus?.key === key && (
            <button type="button" onClick={() => setFocus(null)}>
              Overview
            </button>
          )}
        </div>
      )}
      {!current ? (
        <p className="code-map-message" role="status">
          Loading code map…
        </p>
      ) : current.error ? (
        <p className="code-map-message" role="alert">
          {current.error}
        </p>
      ) : !layout.nodes.length ? (
        <p className="code-map-message">No indexed definitions found.</p>
      ) : (
        <>
          <div
            className="code-map-stage"
            ref={stage}
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).closest('button')) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag({ x: e.clientX, y: e.clientY, ox: view.x, oy: view.y });
            }}
            onPointerMove={(e) => {
              if (drag)
                setView((old) => ({
                  ...old,
                  x: drag.ox + e.clientX - drag.x,
                  y: drag.oy + e.clientY - drag.y,
                }));
            }}
            onPointerUp={() => setDrag(null)}
            onPointerCancel={() => setDrag(null)}
          >
            <div
              className="code-map-world"
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate(${view.x}px, ${view.y}px) scale(${zoom})`,
              }}
            >
              <svg
                className="code-map-edges"
                width={layout.width}
                height={layout.height}
                aria-label="Call relationships"
                role="img"
              >
                <defs>
                  <marker
                    id={marker}
                    markerWidth="8"
                    markerHeight="8"
                    refX="7"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M0 0 L8 4 L0 8 Z" />
                  </marker>
                </defs>
                {visible.edges.map((edge) => (
                  <path
                    key={edge.id}
                    data-source={edge.source}
                    data-target={edge.target}
                    data-relationship={
                      edge.sites.some((site) => site.evidence === 'Declared in enclosing type')
                        ? 'contains'
                        : 'calls'
                    }
                    d={edge.points
                      .map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`)
                      .join(' ')}
                    markerEnd={`url(#${marker})`}
                  >
                    <title>
                      {edge.sites
                        .map((site) => `${site.path}:${site.line} · ${site.evidence}`)
                        .join('\n')}
                    </title>
                  </path>
                ))}
              </svg>
              {visible.nodes.map((node) => (
                <button
                  key={node.id}
                  className="code-map-building"
                  data-entity-id={node.id}
                  style={{ left: node.x, top: node.y }}
                  title={`${node.signature}\n${node.path}:${node.line}`}
                  onClick={() => {
                    setSelected({ key, id: node.id, name: node.name });
                    onOpenFile(node.path, node.name, node.line);
                  }}
                >
                  <span>
                    {/class|struct/.test(node.kind)
                      ? 'TYPE'
                      : /function|method/.test(node.kind)
                        ? 'ROUTINE'
                        : node.kind === 'file'
                          ? 'FILE'
                          : 'SYMBOL'}
                  </span>
                  <strong>{node.name}</strong>
                  <small>
                    {node.path.split('/').pop()}:{node.line}
                  </small>
                </button>
              ))}
            </div>
          </div>
          <footer>
            Solid arrows: calls · Dashed arrows: type contains symbol · Drag to pan · Scroll to zoom
            · Select a symbol to open source
            {visible.dense ? ' · Zoom in to reveal more symbols' : ''}
            {!current.complete ? ' · Pan or zoom to load more symbols' : ''}
            {current.loadMoreError ? ` · Could not load the rest: ${current.loadMoreError}` : ''}
          </footer>
        </>
      )}
    </section>
  );
}
