'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { getCuratedRepoAccent } from '@/lib/curated-repos';
import {
  REPOSITORY_HISTORY_KEY,
  LEGACY_REPOSITORY_HISTORY_KEY,
  repositoryIdentity,
  createRepositoryVisit,
  readRepositoryHistory,
  recordRepositoryVisit,
  type RepositoryVisit,
} from '@/lib/repository-history';
import { buildRepositoryExploration } from '@/lib/repository-relationships';
import { layoutRepositoryExploration } from '@/lib/repository-exploration-layout';
import './repository-history.css';

let visits: RepositoryVisit[] = [];
let loaded = false;
let activeVisit: { repository: string; id: string } | null = null;
const emptyVisits: RepositoryVisit[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => visits;
const getServerSnapshot = () => emptyVisits;

function publishHistory(next: RepositoryVisit[]) {
  visits = next;
  try {
    localStorage.setItem(REPOSITORY_HISTORY_KEY, JSON.stringify(visits));
  } catch {
    // Navigation and removal still work when browser storage is unavailable.
  }
  listeners.forEach((listener) => listener());
}

export function useRepositoryHistory() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export default function RepositoryHistory({
  owner,
  repo,
  file,
  branch,
  targetFile,
  expanded,
}: {
  owner: string;
  repo: string;
  file: string;
  branch: string;
  targetFile?: string;
  expanded: boolean;
}) {
  const history = useRepositoryHistory();
  const search = useSearchParams().toString();
  const viewportRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [zoom, setZoom] = useState(0.8);
  const [selected, setSelected] = useState<string | null>(null);
  const graph = useMemo(() => {
    const data = buildRepositoryExploration(history);
    return layoutRepositoryExploration(data.nodes, data.edges);
  }, [history]);
  const currentId = repositoryIdentity(owner, repo);
  const focusCurrent = () => {
    const node = graph.nodes.find((entry) => entry.id === currentId);
    const viewport = viewportRef.current;
    if (node && viewport)
      viewport.scrollTo({
        left: Math.max(0, (node.x + 98) * zoom - viewport.clientWidth / 2),
        top: Math.max(0, (node.y + 46) * zoom - viewport.clientHeight / 2),
      });
  };
  useEffect(() => {
    const node = graph.nodes.find((entry) => entry.id === currentId);
    const viewport = viewportRef.current;
    if (expanded && node && viewport)
      viewport.scrollTo({
        left: Math.max(0, (node.x + 98) * zoom - viewport.clientWidth / 2),
        top: Math.max(0, (node.y + 46) * zoom - viewport.clientHeight / 2),
      });
  }, [expanded, currentId, graph, zoom]);

  useEffect(() => {
    const repository = repositoryIdentity(owner, repo);
    const currentVisit = activeVisit;
    if (
      currentVisit?.repository === repository &&
      !visits.some((visit) => visit.id === currentVisit.id)
    )
      return; // Do not recreate a dismissed visit as the current workspace updates.
    if (!loaded) {
      loaded = true;
      try {
        visits = readRepositoryHistory(
          localStorage.getItem(REPOSITORY_HISTORY_KEY) ??
            localStorage.getItem(LEGACY_REPOSITORY_HISTORY_KEY)
        );
      } catch {
        // The trail still works in memory when browser storage is unavailable.
      }
    }
    const params = new URLSearchParams(search);
    if (targetFile && !params.has('file') && !params.has('dir')) params.set('file', targetFile);
    const visit = createRepositoryVisit(
      owner,
      repo,
      file || params.get('file') || '',
      branch,
      params.toString()
    );
    const next = recordRepositoryVisit(visits, visit);
    activeVisit = { repository, id: repository };
    publishHistory(next);
  }, [owner, repo, file, branch, search, targetFile]);

  const selectedEdge = graph.edges.find((edge) => edge.id === selected);
  return (
    <nav
      id="repository-exploration-panel"
      className="repository-history"
      aria-label="Exploration Graph"
      hidden={!expanded}
    >
      <div className="exploration-toolbar">
        <strong>Exploration Graph</strong>
        <span>
          {history.length} explored · {graph.nodes.length} repositories
        </span>
        <button
          type="button"
          aria-label="Zoom out"
          onClick={() => setZoom(Math.max(0.05, zoom / 1.25))}
        >
          −
        </button>
        <span>{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          aria-label="Zoom in"
          onClick={() => setZoom(Math.min(2, zoom * 1.25))}
        >
          +
        </button>
        <button
          type="button"
          onClick={() => {
            const viewport = viewportRef.current;
            if (viewport)
              setZoom(
                Math.max(
                  0.05,
                  Math.min(
                    1,
                    viewport.clientWidth / graph.width,
                    viewport.clientHeight / graph.height
                  )
                )
              );
          }}
        >
          Fit
        </button>
        <button type="button" onClick={focusCurrent}>
          Current
        </button>
      </div>
      <div
        className="exploration-viewport"
        ref={viewportRef}
        tabIndex={0}
        role="region"
        aria-label="Repository graph; scroll to explore"
        onPointerDown={(event) => {
          if (
            event.pointerType !== 'mouse' ||
            event.button !== 0 ||
            (event.target as Element).closest('a, button')
          )
            return;
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            left: event.currentTarget.scrollLeft,
            top: event.currentTarget.scrollTop,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (drag.current) {
            event.currentTarget.scrollLeft = drag.current.left + drag.current.x - event.clientX;
            event.currentTarget.scrollTop = drag.current.top + drag.current.y - event.clientY;
          }
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        <div style={{ width: graph.width * zoom, height: graph.height * zoom }}>
          <div
            className="exploration-canvas"
            style={{ width: graph.width, height: graph.height, transform: `scale(${zoom})` }}
          >
            <svg
              width={graph.width}
              height={graph.height}
              className="exploration-edges"
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="exploration-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" />
                </marker>
              </defs>
              {graph.edges.map((edge) => (
                <polyline
                  key={edge.id}
                  data-source={edge.source}
                  data-target={edge.target}
                  data-kind={edge.kind}
                  points={edge.points
                    .map((point: { x: number; y: number }) => `${point.x},${point.y}`)
                    .join(' ')}
                  markerEnd="url(#exploration-arrow)"
                />
              ))}
            </svg>
            {graph.edges.map((edge) => (
              <button
                key={edge.id}
                type="button"
                className="exploration-edge-label"
                style={{ left: edge.x, top: edge.y }}
                onClick={() => setSelected(edge.id)}
                aria-label={`${edge.source} ${edge.label} ${edge.target}; show evidence`}
                aria-pressed={selected === edge.id}
              >
                {edge.label}
              </button>
            ))}
            {graph.nodes.map((node) => (
              <div
                key={node.id}
                className="repository-history-preview"
                data-node-id={node.id}
                data-current={node.id === currentId || undefined}
                data-explored={!!node.visit || undefined}
                style={
                  {
                    left: node.x,
                    top: node.y,
                    '--history-accent':
                      node.owner && node.repo
                        ? getCuratedRepoAccent(node.owner, node.repo)
                        : '#7e899b',
                  } as CSSProperties
                }
              >
                <a
                  href={node.visit?.href ?? node.url}
                  className="repository-history-link"
                  aria-current={node.id === currentId ? 'location' : undefined}
                  target={node.external ? '_blank' : undefined}
                  rel={node.external ? 'noopener noreferrer' : undefined}
                  title={`${node.id}\n${node.visit?.file || 'Repository overview'}`}
                >
                  <span className="repository-history-preview-top">
                    {node.id === currentId
                      ? 'Current'
                      : node.visit
                        ? 'Explored'
                        : node.external
                          ? 'Upstream ↗'
                          : 'Unvisited'}
                  </span>
                  <strong>{node.name}</strong>
                  <span className="repository-history-file">{node.visit?.file || node.id}</span>
                </a>
                {node.visit && (
                  <button
                    type="button"
                    className="repository-history-remove"
                    aria-label={`Remove ${node.id} from exploration`}
                    onClick={() => publishHistory(visits.filter((entry) => entry.id !== node.id))}
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      {selectedEdge && (
        <div className="exploration-evidence" aria-live="polite">
          <button
            type="button"
            aria-label="Close relationship evidence"
            onClick={() => setSelected(null)}
          >
            ×
          </button>
          <strong>
            {selectedEdge.source} → {selectedEdge.target}: {selectedEdge.label}
          </strong>
          <p>{selectedEdge.context}</p>
          <span>Declared dependency · </span>
          {selectedEdge.evidence.map((item) => (
            <a
              key={`${item.url}|${item.description}`}
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {item.description}
              {` (source ${item.revision.slice(0, 12)})`}
            </a>
          ))}
        </div>
      )}
      <details className="exploration-relationships">
        <summary>Dependencies and evidence ({graph.edges.length})</summary>
        <ul>
          {graph.edges.map((edge) => (
            <li key={edge.id}>
              <button type="button" onClick={() => setSelected(edge.id)}>
                {edge.source} → {edge.target}: {edge.label}
              </button>
              <span>{edge.context}</span>
            </li>
          ))}
        </ul>
      </details>
    </nav>
  );
}
