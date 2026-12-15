'use client';

import {
  useState,
  useCallback,
  useMemo,
  useRef,
  useEffect,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import RepositoryWorkspaceExplorer, {
  type InitialFileTarget,
} from './components/RepositoryWorkspaceExplorer';
import GuidePanel from './components/GuidePanel';
import RightPanelRail from './components/RightPanelRail';
import ExplorerIcon from './components/ExplorerIcon';
import RepositoryRightPanel from './components/RepositoryRightPanel';
import StatusBar from './components/StatusBar';
import { useRepositoryGuide } from './useRepositoryGuide';
import { getRepositoryDataSource } from '@/lib/repository-data-source';
import { getProjectConfig, createGenericGuide } from '@/lib/project-guides';
import { parseGuideMarkdown } from '@/features/guides/parser';
import { debugLog } from '@/lib/browser-debug';
import { useRepository } from '@/contexts/RepositoryContext';
import { getCuratedRepoAccent, getCuratedRepoPath } from '@/lib/curated-repos';
import type { GitHubUrlTarget } from '@/lib/github-url';
import { resolveRepositoryNavigation } from '@/lib/github-url';
import { resolveCuratedRepoSourceMode, type CuratedRepoSourceMode } from '@/lib/repo-static';
import '@/app/vscode.css';

const GUIDE_DEFAULT_WIDTH = 440;
const GUIDE_MIN_WIDTH = 200;
const GUIDE_MAX_WIDTH = 960;
const LEFT_PANE_DEFAULT_WIDTH = 300;
const LEFT_PANE_MIN_WIDTH = 200;
const LEFT_PANE_MAX_WIDTH = 520;
const LEFT_PANE_WIDTH_STORAGE_KEY = 'repository-workspace-explorer-sidebar-width';
const GUIDE_SIDEBAR_OPEN_STORAGE_KEY = 'repository-explorer-guide-sidebar-open';
const ACTIVE_CHAPTER_STORAGE_KEY_PREFIX = 'repository-explorer-active-chapter';
const WORKSPACE_THEME_STORAGE_KEY = 'repository-workspace-explorer-theme';
const RIGHT_PANEL_STORAGE_KEY = 'repository-explorer-right-panel';
type RightPanel = 'guide' | 'map' | null;
let navigationNonceCounter = 0;

const subscribeToHydration = () => () => {};

const EntityView = dynamic(
  () => import('./components/EntityView').then((module) => module.EntityView),
  { loading: () => null }
);

const CodeMap = dynamic(() => import('./components/CodeMap'), {
  loading: () => <p role="status">Loading code map…</p>,
});

function createOpenFileTarget(
  fileId: string,
  searchPattern?: string,
  scrollToLine?: number,
  searchScope?: string[]
): InitialFileTarget | string[] {
  const paths = fileId.includes('|||') ? fileId.split('|||') : null;
  return (
    paths ?? {
      path: fileId,
      searchPattern,
      scrollToLine,
      searchScope,
      navigationNonce: createNavigationNonce(),
    }
  );
}

type WorkspaceTheme = 'dark' | 'light';

function resolveRequestedPaths(
  searchParams: Pick<URLSearchParams, 'get'>,
  directTarget?: Pick<GitHubUrlTarget, 'filePath' | 'targetType'>
) {
  const requestedDirectory = searchParams.get('dir')?.trim();
  const requestedFile = searchParams.get('file')?.trim();
  return {
    filePath: requestedFile || directTarget?.filePath,
    directoryPath:
      requestedDirectory ||
      (directTarget?.targetType === 'directory' ? directTarget.filePath : undefined) ||
      (requestedFile?.endsWith('/') ? requestedFile.replace(/\/+$/, '') : undefined),
  };
}

function createNavigationNonce(): number {
  navigationNonceCounter = (navigationNonceCounter + 1) % Number.MAX_SAFE_INTEGER;
  return Date.now() + navigationNonceCounter / 1000000;
}

function isExpectedCancellation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  return name === 'Canceled' || message === 'Canceled: Canceled';
}

interface RepositoryExplorerClientProps {
  owner: string;
  repo: string;
  initialSourceMode: CuratedRepoSourceMode;
  directTarget?: GitHubUrlTarget;
  guideContent?: string;
  guideDefaultOpenIds?: string[];
  loadingTitle?: string;
  loadingDescription?: string;
}

export default function RepositoryExplorerClient({
  owner,
  repo,
  initialSourceMode,
  directTarget,
  guideContent,
  guideDefaultOpenIds,
  loadingTitle: _loadingTitle,
  loadingDescription: _loadingDescription,
}: RepositoryExplorerClientProps) {
  const projectConfig = getProjectConfig(owner, repo);

  const router = useRouter();
  const searchParams = useSearchParams();
  const queryString = searchParams.toString();
  const [browserTarget, setBrowserTarget] = useState<GitHubUrlTarget | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const target = resolveRepositoryNavigation(
      window.location.pathname,
      queryString,
      window.location.hash
    );
    const timeoutId = window.setTimeout(() => setBrowserTarget(target), 0);
    return () => window.clearTimeout(timeoutId);
  }, [queryString]);
  const effectiveDirectTarget = directTarget ?? browserTarget ?? undefined;
  // Curated routes always use their seeded revision. Arbitrary routes keep
  // the explicit URL ref and resolve a default branch only when absent.
  const requestedBranch = projectConfig
    ? undefined
    : searchParams.get('ref') || effectiveDirectTarget?.branch;
  const { currentBranch, identifier } = useRepository();
  const [guideLocation, setGuideLocation] = useState('');
  const [guideReadmePath, setGuideReadmePath] = useState('');
  const readmeInGuide = !!getRepositoryDataSource(owner, repo)?.readmeInGuide;
  const [mode, setMode] = useState<'editor' | 'search' | 'entities' | 'semantic' | null>('editor');
  const [mobileExplorerRequest, setMobileExplorerRequest] = useState(0);
  const sourceRevision = projectConfig?.defaultRevision;
  const sourceKey = `${owner}/${repo}@${sourceRevision ?? ''}`;
  const usesLocalAdapter = !!getRepositoryDataSource(owner, repo);
  const [sourceSelection, setSourceSelection] = useState<{
    key: string;
    mode: CuratedRepoSourceMode;
  } | null>(null);
  const sourceReady = usesLocalAdapter || !sourceRevision || sourceSelection?.key === sourceKey;
  const fileSourceMode = usesLocalAdapter
    ? 'local-filesystem'
    : sourceSelection?.key === sourceKey
      ? sourceSelection.mode
      : initialSourceMode;
  const [savedWorkspaceTheme, setWorkspaceTheme] = useState<WorkspaceTheme>(() => {
    try {
      if (typeof window === 'undefined') return 'dark';
      const savedTheme = localStorage.getItem(WORKSPACE_THEME_STORAGE_KEY);
      if (savedTheme === 'dark' || savedTheme === 'light') {
        return savedTheme;
      }
    } catch {
      // Keep the default dark workspace.
    }
    return 'dark';
  });
  const [initialFile, setInitialFile] = useState<InitialFileTarget | null>(() => {
    const { filePath, directoryPath } = resolveRequestedPaths(searchParams, effectiveDirectTarget);
    if (directoryPath) {
      return {
        kind: 'directory',
        path: directoryPath,
        navigationNonce: 0,
      };
    }
    if (!filePath) return null;
    const lineValue = searchParams.get('line');
    const parsedLine = lineValue ? parseInt(lineValue, 10) : Number.NaN;
    return {
      path: filePath,
      exactPath: true,
      searchPattern: searchParams.get('search') || undefined,
      scrollToLine: Number.isFinite(parsedLine) ? parsedLine : effectiveDirectTarget?.line,
      navigationNonce: 0,
    };
  });
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState('');
  const activateFileSearch = useCallback(() => setMode('search'), []);

  useEffect(() => {
    const suppressExpectedCancellation = (event: PromiseRejectionEvent) => {
      if (isExpectedCancellation(event.reason)) {
        event.preventDefault();
      }
    };

    window.addEventListener('unhandledrejection', suppressExpectedCancellation);
    return () => window.removeEventListener('unhandledrejection', suppressExpectedCancellation);
  }, []);

  const hasHydrated = useSyncExternalStore(
    subscribeToHydration,
    () => true,
    () => false
  );
  const workspaceTheme = hasHydrated ? savedWorkspaceTheme : 'dark';
  const [savedRightPanel, setRightPanel] = useState<RightPanel>(() => {
    try {
      if (typeof window === 'undefined') return 'guide';
      const saved = localStorage.getItem(RIGHT_PANEL_STORAGE_KEY);
      if (saved === 'guide' || saved === 'map') return saved;
      if (saved === 'closed') return null;
      return localStorage.getItem(GUIDE_SIDEBAR_OPEN_STORAGE_KEY) === 'false' ? null : 'guide';
    } catch {
      return 'guide';
    }
  });
  // Keep the server and hydration pass consistent, then restore the selected panel.
  const rightPanel = hasHydrated ? savedRightPanel : 'guide';
  const isGuideSidebarOpen = rightPanel === 'guide';
  const [savedLeftPaneWidth, setLeftPaneWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(LEFT_PANE_WIDTH_STORAGE_KEY));
      if (Number.isFinite(saved) && saved > 0) {
        return Math.min(LEFT_PANE_MAX_WIDTH, Math.max(LEFT_PANE_MIN_WIDTH, saved));
      }
    } catch {
      // Use the default when storage is unavailable.
    }
    return LEFT_PANE_DEFAULT_WIDTH;
  });
  const leftPaneWidth = hasHydrated ? savedLeftPaneWidth : LEFT_PANE_DEFAULT_WIDTH;
  const leftPaneDrag = useRef<{ x: number; width: number } | null>(null);
  const resizeLeftPane = (width: number) => {
    setLeftPaneWidth(Math.min(LEFT_PANE_MAX_WIDTH, Math.max(LEFT_PANE_MIN_WIDTH, width)));
  };
  useEffect(() => {
    if (!hasHydrated) return;
    try {
      localStorage.setItem(LEFT_PANE_WIDTH_STORAGE_KEY, String(savedLeftPaneWidth));
    } catch {
      // Resizing remains available without persistence.
    }
  }, [hasHydrated, savedLeftPaneWidth]);
  // Keep EntityView mounted once first activated to preserve indexed graph queries
  const [entitiesMounted, setEntitiesMounted] = useState(false);
  const urlInitialFile = useMemo<InitialFileTarget | null>(() => {
    const requestedFile = searchParams.get('file')?.trim() || effectiveDirectTarget?.filePath;
    if (!requestedFile) return null;
    const lineValue = searchParams.get('line');
    const parsedLine = lineValue ? parseInt(lineValue, 10) : Number.NaN;
    return {
      path: requestedFile,
      exactPath: true,
      searchPattern: searchParams.get('search') || undefined,
      scrollToLine: Number.isFinite(parsedLine) ? parsedLine : effectiveDirectTarget?.line,
      navigationNonce: 0,
    };
  }, [effectiveDirectTarget?.filePath, effectiveDirectTarget?.line, searchParams]);

  const navigateToRepoTarget = useCallback(
    (
      fileId: string,
      searchPattern?: string,
      scrollToLine?: number,
      repoTarget?: { owner: string; repo: string }
    ) => {
      if (repoTarget && (repoTarget.owner !== owner || repoTarget.repo !== repo)) {
        const params = new URLSearchParams({ file: fileId });
        if (searchPattern) params.set('search', searchPattern);
        if (typeof scrollToLine === 'number') params.set('line', String(scrollToLine));
        try {
          sessionStorage.setItem(
            'explorar:repo-switch-flash',
            JSON.stringify({
              from: `${owner}/${repo}`,
              to: `${repoTarget.owner}/${repoTarget.repo}`,
              ts: Date.now(),
            })
          );
        } catch {
          // Ignore storage failures; the navigation itself still succeeds.
        }
        router.push(`${getCuratedRepoPath(repoTarget.owner, repoTarget.repo)}?${params}`);
        return true;
      }

      return false;
    },
    [owner, repo, router]
  );

  const handleEnterFile = useCallback(
    (
      fileId: string,
      searchPattern?: string,
      scrollToLine?: number,
      searchScope?: string[],
      repoTarget?: { owner: string; repo: string }
    ) => {
      debugLog('[explorar:open-file] guide-request', {
        fileId,
        searchPattern,
        scrollToLine,
        searchScope,
        repoTarget,
      });
      if (window.innerWidth < 1024) setRightPanel(null);
      if (navigateToRepoTarget(fileId, searchPattern, scrollToLine, repoTarget)) {
        return;
      }

      // Paired nodes encode both paths as "primary|||header".
      setInitialFile(createOpenFileTarget(fileId, searchPattern, scrollToLine, searchScope));
      setMode('editor');
    },
    [navigateToRepoTarget]
  );

  const handleOpenFileInCurrentMode = useCallback(
    (
      fileId: string,
      searchPattern?: string,
      scrollToLine?: number,
      searchScope?: string[],
      repoTarget?: { owner: string; repo: string }
    ) => {
      debugLog('[explorar:open-file] context-request', {
        fileId,
        searchPattern,
        scrollToLine,
        searchScope,
        repoTarget,
      });
      if (navigateToRepoTarget(fileId, searchPattern, scrollToLine, repoTarget)) {
        return;
      }

      setInitialFile(createOpenFileTarget(fileId, searchPattern, scrollToLine, searchScope));
    },
    [navigateToRepoTarget]
  );

  useEffect(() => {
    const { filePath, directoryPath } = resolveRequestedPaths(searchParams, {
      filePath: effectiveDirectTarget?.filePath,
      targetType: effectiveDirectTarget?.targetType,
    });
    if (directoryPath) {
      const timeoutId = window.setTimeout(() => {
        setInitialFile({
          kind: 'directory',
          path: directoryPath,
          navigationNonce: createNavigationNonce(),
        });
      }, 0);
      return () => window.clearTimeout(timeoutId);
    }
    if (!filePath) {
      const timeoutId = window.setTimeout(() => setInitialFile(null), 0);
      return () => window.clearTimeout(timeoutId);
    }

    const lineValue = searchParams.get('line');
    const parsedLine = lineValue ? parseInt(lineValue, 10) : Number.NaN;
    const timeoutId = window.setTimeout(() => {
      setInitialFile({
        path: filePath,
        exactPath: true,
        searchPattern: searchParams.get('search') || undefined,
        scrollToLine: Number.isFinite(parsedLine) ? parsedLine : effectiveDirectTarget?.line,
        navigationNonce: createNavigationNonce(),
      });
      setMode('editor');
    }, 0);

    return () => window.clearTimeout(timeoutId);
  }, [
    effectiveDirectTarget?.filePath,
    effectiveDirectTarget?.line,
    effectiveDirectTarget?.targetType,
    queryString,
    searchParams,
  ]);

  // ── Guide sections ──────────────────────────────────────────────────────────
  const handleDiscoveredFile = useCallback((path: string) => {
    setInitialFile(
      path.endsWith('/')
        ? {
            kind: 'directory',
            path: path.replace(/\/+$/, ''),
            navigationNonce: createNavigationNonce(),
          }
        : { path, exactPath: true, navigationNonce: createNavigationNonce() }
    );
    setMode('editor');
  }, []);
  const discoveredGuide = useRepositoryGuide({
    owner,
    repo,
    revision: requestedBranch || (identifier === `${owner}~${repo}` ? currentBranch : null),
    enabled: !projectConfig && !guideContent,
    onOpen: handleDiscoveredFile,
    location: guideLocation,
    readmePath: guideReadmePath,
  });
  const guideSections = useMemo(() => {
    if (guideContent) {
      try {
        return parseGuideMarkdown(guideContent, handleEnterFile);
      } catch {
        // fall through to generic
      }
    }
    return projectConfig ? createGenericGuide(owner, repo) : discoveredGuide;
  }, [guideContent, owner, repo, handleEnterFile, projectConfig, discoveredGuide]);

  const defaultOpenIds = useMemo(
    () =>
      guideDefaultOpenIds ||
      projectConfig?.guides?.[0]?.defaultOpenIds ||
      (guideSections.length > 0 ? [guideSections[0].id] : []),
    [guideDefaultOpenIds, projectConfig, guideSections]
  );
  const repoLabel = `${owner}/${repo}`;
  const repoAccent = getCuratedRepoAccent(owner, repo);
  const statusBranch = currentBranch || projectConfig?.defaultRevision || requestedBranch || 'main';

  // ── Chapter graph state ─────────────────────────────────────────────────────
  const [activeChapterId, setActiveChapterId] = useState<string | null>(
    () => defaultOpenIds[0] ?? guideSections[0]?.id ?? null
  );
  const handleReadmeSelect = useCallback((path: string) => {
    setGuideReadmePath(path);
    setRightPanel('guide');
    setActiveChapterId('repository-overview');
  }, []);
  const activeChapterStorageKey = useMemo(() => {
    const sectionIds = guideSections.map((section) => section.id).join('|');
    return `${ACTIVE_CHAPTER_STORAGE_KEY_PREFIX}:${owner}/${repo}:${sectionIds}`;
  }, [guideSections, owner, repo]);
  const activeChapterStateInitKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!hasHydrated || !guideSections.length) return;
    if (activeChapterStateInitKeyRef.current === activeChapterStorageKey) return;

    let nextActiveChapterId = defaultOpenIds[0] ?? guideSections[0]?.id ?? null;
    try {
      const savedActiveChapterId = localStorage.getItem(activeChapterStorageKey);
      if (
        savedActiveChapterId &&
        guideSections.some((section) => section.id === savedActiveChapterId)
      ) {
        nextActiveChapterId = savedActiveChapterId;
      }
    } catch {
      // Ignore storage failures.
    }

    setActiveChapterId(nextActiveChapterId);
    activeChapterStateInitKeyRef.current = activeChapterStorageKey;
  }, [activeChapterStorageKey, defaultOpenIds, guideSections, hasHydrated]);

  useEffect(() => {
    if (!hasHydrated || activeChapterStateInitKeyRef.current !== activeChapterStorageKey) {
      return;
    }
    try {
      if (activeChapterId) {
        localStorage.setItem(activeChapterStorageKey, activeChapterId);
      } else {
        localStorage.removeItem(activeChapterStorageKey);
      }
    } catch {
      // Ignore storage failures.
    }
  }, [activeChapterId, activeChapterStorageKey, hasHydrated]);

  useEffect(() => {
    if (!hasHydrated) return;
    try {
      localStorage.setItem(RIGHT_PANEL_STORAGE_KEY, savedRightPanel ?? 'closed');
    } catch {
      // Ignore storage failures.
    }
  }, [hasHydrated, savedRightPanel]);

  useEffect(() => {
    if (usesLocalAdapter || !sourceRevision) return;
    let cancelled = false;
    void resolveCuratedRepoSourceMode(owner, repo, sourceRevision).then((mode) => {
      if (!cancelled) setSourceSelection({ key: sourceKey, mode });
    });
    return () => {
      cancelled = true;
    };
  }, [owner, repo, sourceRevision, sourceKey, usesLocalAdapter]);

  useEffect(() => {
    if (!hasHydrated) return;
    try {
      localStorage.setItem(WORKSPACE_THEME_STORAGE_KEY, workspaceTheme);
    } catch {
      // Ignore storage failures.
    }
  }, [hasHydrated, workspaceTheme]);

  // ── Guide panel resize ──────────────────────────────────────────────────────
  const [guideWidth, setGuideWidth] = useState(GUIDE_DEFAULT_WIDTH);
  const isResizingGuide = useRef(false);
  const resizeStartX = useRef(0);
  const resizeStartWidth = useRef(0);
  const pendingClientX = useRef(0);
  const resizeRaf = useRef<number | null>(null);

  const handleGuideResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      isResizingGuide.current = true;
      resizeStartX.current = e.clientX;
      resizeStartWidth.current = guideWidth;
      e.currentTarget.setPointerCapture(e.pointerId);
      e.preventDefault();
    },
    [guideWidth]
  );

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!isResizingGuide.current) return;
      // Capture latest X but only schedule one RAF per frame
      pendingClientX.current = e.clientX;
      if (resizeRaf.current !== null) return;
      resizeRaf.current = requestAnimationFrame(() => {
        resizeRaf.current = null;
        const delta = resizeStartX.current - pendingClientX.current;
        const next = Math.min(
          GUIDE_MAX_WIDTH,
          Math.max(GUIDE_MIN_WIDTH, resizeStartWidth.current + delta)
        );
        setGuideWidth(next);
      });
    };
    const onUp = () => {
      isResizingGuide.current = false;
      if (resizeRaf.current !== null) {
        cancelAnimationFrame(resizeRaf.current);
        resizeRaf.current = null;
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  return (
    <main
      className={`vscode-theme-${workspaceTheme} shaman-workspace-enter repository-workspace`}
      suppressHydrationWarning
      style={
        {
          width: '100vw',
          height: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          background: 'var(--vscode-bg-primary)',
          color: 'var(--vscode-text-primary)',
          '--repo-accent': repoAccent,
          '--repo-selection-bg':
            'color-mix(in srgb, var(--repo-accent, var(--vscode-text-accent)) 24%, var(--vscode-bg-primary))',
        } as CSSProperties
      }
    >
      <p
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          padding: 0,
          margin: -1,
          overflow: 'hidden',
          clip: 'rect(0,0,0,0)',
          whiteSpace: 'nowrap',
          border: 0,
        }}
      >
        {owner}/{repo} Explorer
      </p>
      {_loadingDescription && (
        <p
          style={{
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0,0,0,0)',
            whiteSpace: 'nowrap',
            border: 0,
          }}
        >
          {_loadingDescription}
        </p>
      )}
      <div
        className="repository-workspace-body"
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'row',
          position: 'relative',
        }}
      >
        {/* ── Activity bar ── */}
        <div
          className="workspace-activity-bar"
          style={{
            width: 48,
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'stretch',
            gap: 8,
            padding: '10px 8px',
            background: 'var(--vscode-bg-secondary)',
          }}
        >
          <Link className="workspace-mobile-repo" href="/" title="Go to GitShaman home">
            {repo}
          </Link>
          {[
            {
              id: 'editor',
              title: 'File editor',
              icon: (
                <>
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                  <path d="M14 2v6h6M10 12l-3 3 3 3m4-6 3 3-3 3" />
                </>
              ),
            },
            {
              id: 'search',
              title: 'File search',
              icon: (
                <>
                  <circle cx="10.5" cy="10.5" r="6.5" />
                  <path d="m16 16 5 5" />
                </>
              ),
            },
            {
              id: 'entities',
              title: 'Entities',
              icon: (
                <>
                  <rect x="9" y="3" width="6" height="6" rx="1" />
                  <rect x="3" y="15" width="6" height="6" rx="1" />
                  <rect x="15" y="15" width="6" height="6" rx="1" />
                  <path d="M12 9v3M6 15v-3h12v3" />
                </>
              ),
            },
          ].map((tab) => {
            const isActive = mode === tab.id;
            return (
              <button
                className="workspace-activity-button"
                key={tab.id}
                onClick={() => {
                  if (tab.id === 'entities') {
                    setEntitiesMounted(true);
                  }
                  if (window.innerWidth < 1024) {
                    setRightPanel(null);
                    setMode(tab.id as typeof mode);
                    if (tab.id === 'editor' || tab.id === 'search') {
                      setMobileExplorerRequest((request) => request + 1);
                    }
                    return;
                  }
                  setMode((current) => (current === tab.id ? null : (tab.id as typeof mode)));
                }}
                title={tab.title}
                aria-label={tab.title}
                aria-pressed={isActive}
                aria-expanded={isActive}
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 6,
                  border: 0,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {tab.icon}
                </svg>
              </button>
            );
          })}
        </div>

        {/* ── Main content area ── */}
        <div
          className="repository-workspace-content"
          style={{ flex: 1, minWidth: 0, position: 'relative', overflow: 'hidden' }}
        >
          {mode !== null && mode !== 'semantic' && (
            <div
              role="separator"
              aria-label="Resize left pane"
              aria-orientation="vertical"
              aria-valuemin={LEFT_PANE_MIN_WIDTH}
              aria-valuemax={LEFT_PANE_MAX_WIDTH}
              aria-valuenow={leftPaneWidth}
              tabIndex={0}
              className="workspace-left-pane-resizer"
              style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: leftPaneWidth,
                width: 4,
                zIndex: 3,
                cursor: 'col-resize',
                touchAction: 'none',
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                leftPaneDrag.current = { x: event.clientX, width: leftPaneWidth };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const drag = leftPaneDrag.current;
                if (drag) resizeLeftPane(drag.width + event.clientX - drag.x);
              }}
              onPointerUp={(event) => {
                leftPaneDrag.current = null;
                event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onLostPointerCapture={() => {
                leftPaneDrag.current = null;
              }}
              onKeyDown={(event) => {
                const delta = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
                if (!delta) return;
                event.preventDefault();
                resizeLeftPane(leftPaneWidth + delta);
              }}
            />
          )}
          {/* Explorer surface — used by both editor and search tabs */}
          <div
            className="repository-workspace-editor"
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              bottom: 0,
              left: mode === 'entities' ? leftPaneWidth + 4 : 0,
              opacity: 1,
              pointerEvents: 'auto',
              transition: 'opacity 0.35s ease',
              zIndex: 1,
            }}
          >
            {sourceReady ? (
              <RepositoryWorkspaceExplorer
                key={`${owner}/${repo}@${requestedBranch ?? 'default'}:${fileSourceMode}`}
                owner={owner}
                repo={repo}
                branch={requestedBranch}
                initialFile={initialFile ?? urlInitialFile}
                hideGuidePanel
                leftPaneWidth={leftPaneWidth}
                onSelectedFileChange={setGuideLocation}
                onReadmeSelect={readmeInGuide ? handleReadmeSelect : undefined}
                layoutMode={
                  mode === 'search'
                    ? 'search'
                    : mode === 'entities' || mode === null
                      ? 'viewer'
                      : mode === 'semantic'
                        ? 'semantic'
                        : 'editor'
                }
                sourceMode={fileSourceMode}
                workspaceTheme={workspaceTheme}
                workspaceSearchQuery={sidebarSearchQuery}
                onWorkspaceSearchQueryChange={setSidebarSearchQuery}
                onActivateFileSearch={activateFileSearch}
                mobileExplorerRequest={mobileExplorerRequest}
              />
            ) : (
              <div role="status">Loading repository…</div>
            )}
          </div>

          {/* Entities context — kept mounted to preserve indexed graph queries */}
          <div
            hidden={mode !== 'entities'}
            className="repository-panel-entities"
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: 0,
              width: leftPaneWidth,
              opacity: mode === 'entities' ? 1 : 0,
              pointerEvents: mode === 'entities' ? 'auto' : 'none',
              transition: 'opacity 0.35s ease',
              zIndex: mode === 'entities' ? 2 : 0,
              background: 'var(--vscode-bg-secondary)',
            }}
          >
            {sourceReady && (mode === 'entities' || entitiesMounted) && (
              <EntityView
                owner={owner}
                repo={repo}
                revision={
                  requestedBranch ||
                  (identifier === `${owner}~${repo}` ? currentBranch : undefined) ||
                  projectConfig?.defaultRevision
                }
                onOpenFile={handleOpenFileInCurrentMode}
                isActive={mode === 'entities'}
                sourceMode={fileSourceMode}
                searchQuery={sidebarSearchQuery}
                onSearchQueryChange={setSidebarSearchQuery}
              />
            )}
          </div>
        </div>

        {/* ── Right sidebar resize handle ── */}
        {rightPanel !== null && (
          <div
            className="repository-guide-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize guide sidebar"
            aria-valuemin={GUIDE_MIN_WIDTH}
            aria-valuemax={GUIDE_MAX_WIDTH}
            aria-valuenow={guideWidth}
            tabIndex={0}
            onPointerDown={handleGuideResizeStart}
            onKeyDown={(event) => {
              const delta = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0;
              if (!delta) return;
              event.preventDefault();
              setGuideWidth((width) =>
                Math.min(GUIDE_MAX_WIDTH, Math.max(GUIDE_MIN_WIDTH, width + delta))
              );
            }}
            style={{
              width: 4,
              cursor: 'col-resize',
              background: 'transparent',
              flexShrink: 0,
              transition: 'background 0.15s',
            }}
            onMouseEnter={(e) =>
              ((e.currentTarget as HTMLElement).style.background = 'var(--vscode-bg-quaternary)')
            }
            onMouseLeave={(e) =>
              ((e.currentTarget as HTMLElement).style.background = 'transparent')
            }
          />
        )}

        {/* ── Persistent right sidebar ── */}
        <div
          className="repository-right-sidebar"
          style={{
            width: guideWidth,
            minWidth: GUIDE_MIN_WIDTH,
            maxWidth: `min(${GUIDE_MAX_WIDTH}px, calc(100vw - 48px))`,
            height: '100%',
            display: rightPanel !== null ? 'flex' : 'none',
            flexDirection: 'column',
            overflow: 'hidden',
            flexShrink: 0,
            background: 'var(--vscode-bg-secondary)',
            transition: 'width 0.18s ease',
          }}
        >
          <RepositoryRightPanel onClose={() => setRightPanel(null)}>
            <div
              id="repository-guide-panel"
              className="repository-guide-sidebar"
              hidden={!isGuideSidebarOpen}
              style={{
                flex: 1,
                minHeight: 0,
                overflow: 'hidden',
                display: isGuideSidebarOpen ? 'flex' : 'none',
                flexDirection: 'column',
              }}
            >
              <GuidePanel
                sections={guideSections}
                activeChapterId={activeChapterId}
                onActiveChapterChange={setActiveChapterId}
              />
            </div>
            {rightPanel === 'map' && sourceReady && (
              <div
                id="repository-code-map-panel"
                style={{ display: 'flex', flex: 1, minHeight: 0 }}
              >
                <CodeMap
                  owner={owner}
                  repo={repo}
                  revision={requestedBranch || sourceRevision || 'main'}
                  sourceMode={fileSourceMode}
                  initialPath={
                    guideLocation ||
                    (typeof initialFile === 'string'
                      ? initialFile
                      : initialFile &&
                          !Array.isArray(initialFile) &&
                          initialFile.kind !== 'directory'
                        ? initialFile.path
                        : undefined)
                  }
                  onOpenFile={handleOpenFileInCurrentMode}
                />
              </div>
            )}
          </RepositoryRightPanel>
        </div>
        <RightPanelRail
          tabs={[
            {
              id: 'guide',
              label: 'Guide',
              controls: 'repository-guide-panel',
              icon: <ExplorerIcon kind="book" size={20} />,
            },
            {
              id: 'map',
              label: 'Code map',
              controls: 'repository-code-map-panel',
              icon: <span aria-hidden="true">◇</span>,
            },
          ]}
          activePanel={rightPanel}
          onSelect={(id) =>
            setRightPanel((current) => (current === id ? null : id === 'map' ? 'map' : 'guide'))
          }
        />
      </div>
      <StatusBar
        repoLabel={repoLabel}
        branch={statusBranch}
        workspaceTheme={workspaceTheme}
        onWorkspaceThemeChange={setWorkspaceTheme}
      />
    </main>
  );
}
