'use client';
import { getStructuralSearch, type StructuralSearch } from '@/lib/structural-search';
import { useRef, useEffect, useMemo, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import FileTree from './FileTree';
import { getAndroidWorkspaceSource, type AndroidWorkspaceSource } from '@/lib/android/source';
import {
  androidProjectForPath,
  androidUpstreamUrl,
  resolveAndroidAlias,
} from '@/lib/android/workspace';
import { directoryFromTree } from '@/lib/repository-data-source';
import { getCuratedRepo } from '@/lib/curated-repos';
import { getRepositoryDataSource } from '@/lib/repository-data-source';
import TabBar from './TabBar';
import CodeEditorContainer from './CodeEditorContainer';
import GuidePanel from './GuidePanel';
import RepositoryRightPanel from './RepositoryRightPanel';
import SemanticGraphTab from './SemanticGraphTab';
import { EditorTab, FileNode, WorkspaceSearchResult, type ReferenceSearchState } from '@/types';
import {
  buildFileTree,
  fetchRepositoryFile,
  getTrustedVersion,
  getRepoIdentifier,
  getGitHubDefaultBranch,
} from '@/lib/github-api';
import { getProjectConfig, createGenericGuide } from '@/lib/project-guides';
import { useRepositoryGuide } from '../useRepositoryGuide';
import { getCuratedRepoPath } from '@/lib/curated-repos';
import { loadGuideFromMarkdown } from '@/features/guides/guide-loader';
import { useRepository } from '@/contexts/RepositoryContext';
import { findSymbolsInFile } from '@/lib/cross-reference';
import { findPedagogicalLandingLine } from '@/lib/file-landing';
import {
  isCuratedRepo,
  getCodeIndexFromStatic,
  getTreeStructureFromStatic,
  resolveCorpusPathFromKnownFiles,
  type CuratedRepoSourceMode,
} from '@/lib/repo-static';
import { normalizeCuratedRepoSourceMode } from '@/lib/curated-content-url';
import { getStoredCuratedRepoSourceMode } from '@/lib/repository-preferences';
import {
  buildSearchOccurrences,
  CODE_INDEX_SEARCH_RESULT_LIMIT,
  searchCodeIndexFiles,
  type LoadedCodeIndex,
} from '@/lib/code-index';
import { debugLog } from '@/lib/browser-debug';
import { downloadDirectoryContents } from '@/lib/github-archive';
import { resolveRepositoryNavigation } from '@/lib/github-url';
import '@/app/vscode.css';

// Helper functions for safe localStorage operations
const saveToLocalStorage = (key: string, value: unknown) => {
  try {
    if (typeof window !== 'undefined') {
      const serialized = JSON.stringify(value);
      try {
        localStorage.setItem(key, serialized);
      } catch (error) {
        localStorage.removeItem(key);
        localStorage.setItem(key, serialized);
        console.warn(`Reclaimed localStorage space while saving ${key}:`, error);
      }
    }
  } catch (error) {
    console.warn(`Failed to save ${key} to localStorage:`, error);
  }
};

const loadFromLocalStorage = <T,>(
  key: string,
  defaultValue: T,
  isValid: (value: unknown) => value is T
): T => {
  try {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed: unknown = JSON.parse(saved);
        return isValid(parsed) ? parsed : defaultValue;
      }
    }
  } catch (error) {
    console.warn(`Failed to load ${key} from localStorage:`, error);
  }
  return defaultValue;
};

const isEditorTabArray = (value: unknown): value is EditorTab[] => Array.isArray(value);
const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';
const isString = (value: unknown): value is string => typeof value === 'string';

// Helper function to get repository-scoped localStorage key
const getRepoScopedKey = (baseKey: string, repoIdentifier: string | null): string => {
  if (!repoIdentifier) {
    return baseKey; // Fallback to non-scoped key if no repository
  }
  return `${baseKey}-${repoIdentifier}`;
};

const EXPLORER_STORAGE_KEY_PREFIX = 'repository-workspace-explorer';
type WorkspaceTheme = 'dark' | 'light';
type StoredEditorTab = Omit<EditorTab, 'content' | 'isLoading'> & {
  isLoading?: boolean;
};

const isPreviewableMarkupFile = (path: string) => /\.(md|rst)$/i.test(path);

function flattenFilePaths(nodes: FileNode[]): string[] {
  const paths: string[] = [];

  const visit = (entries: FileNode[]) => {
    for (const entry of entries) {
      if (entry.type === 'file') {
        paths.push(entry.path);
      }
      if (entry.children?.length) {
        visit(entry.children);
      }
    }
  };

  visit(nodes);
  return paths;
}

function resolveWorkspaceFilePath(filePath: string, workspaceFilePaths: string[]): string | null {
  return resolveCorpusPathFromKnownFiles(filePath, workspaceFilePaths);
}

function stripTabContentForStorage(tab: EditorTab): StoredEditorTab {
  const storedTab = { ...tab, isLoading: false };
  delete storedTab.content;
  return { ...storedTab, isLoading: false };
}

function normalizeStoredTabs(tabs: EditorTab[]): EditorTab[] {
  return tabs.map((tab) => ({
    ...stripTabContentForStorage(tab),
    content: undefined,
    isLoading: false,
  }));
}

export type InitialFileTarget =
  | string
  | string[]
  | {
      kind?: 'repo-file';
      path: string;
      exactPath?: boolean;
      searchPattern?: string;
      scrollToLine?: number;
      searchScope?: string[];
      navigationNonce?: number;
    }
  | {
      kind: 'directory';
      path: string;
      navigationNonce?: number;
    }
  | null;

interface RepositoryWorkspaceExplorerProps {
  owner?: string;
  repo?: string;
  branch?: string;
  initialFile?: InitialFileTarget;
  /** When true, suppresses the internal right guide panel (guide is shown by parent layout) */
  hideGuidePanel?: boolean;
  leftPaneWidth?: number;
  onSelectedFileChange?: (path: string) => void;
  onReadmeSelect?: (path: string) => void;
  layoutMode?: 'editor' | 'search' | 'viewer' | 'semantic';
  sourceMode?: CuratedRepoSourceMode;
  workspaceTheme: WorkspaceTheme;
  workspaceSearchQuery?: string;
  onWorkspaceSearchQueryChange?: (query: string) => void;
  onActivateFileSearch?: () => void;
  mobileExplorerRequest?: number;
}

export default function RepositoryWorkspaceExplorer({
  owner,
  repo,
  branch,
  initialFile,
  hideGuidePanel = false,
  leftPaneWidth,
  onSelectedFileChange,
  onReadmeSelect,
  layoutMode = 'editor',
  sourceMode,
  workspaceTheme,
  workspaceSearchQuery: controlledWorkspaceSearchQuery,
  onWorkspaceSearchQueryChange,
  onActivateFileSearch,
  mobileExplorerRequest = 0,
}: RepositoryWorkspaceExplorerProps) {
  const router = useRouter();
  const {
    setRepository,
    currentBranch,
    error: repoError,
    identifier: repoIdentifier,
  } = useRepository();

  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [setupError, setSetupError] = useState<string | null>(null);
  const setupKey = JSON.stringify([owner, repo, branch, sourceMode]);
  const [resolvedSetupKey, setResolvedSetupKey] = useState<string | null>(null);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string>('');
  useEffect(() => {
    onSelectedFileChange?.(selectedFile);
  }, [selectedFile, onSelectedFileChange]);
  const [directoryExpandRequest, setDirectoryExpandRequest] = useState<{
    path: string;
    id: number;
  } | null>(null);
  // Initialize with consistent values for SSR (will be updated after hydration)
  const [repoLabel, setRepoLabel] = useState<string>(() =>
    owner && repo ? `${owner}/${repo}` : ''
  );

  // Repository version state - use default branch from project config.
  const [selectedVersion, setSelectedVersion] = useState<string>(() => {
    const config = owner && repo ? getProjectConfig(owner, repo) : null;
    const trusted = owner && repo ? getTrustedVersion(owner, repo) : '';
    const defaultBranch = config?.defaultRevision || trusted || 'main';
    // Curated repositories have one local corpus revision. GitHub links may
    // point at main, master, or a tag, but the file focus remains useful on the
    // trusted local revision.
    const effectiveBranch = branch || defaultBranch;
    return effectiveBranch;
  });

  // Get project config
  const projectConfig = useMemo(() => {
    return owner && repo ? getProjectConfig(owner, repo) : null;
  }, [owner, repo]);

  const [activeChapterId, setActiveChapterId] = useState<string | null>(null);

  // Panel width state - start with defaults to avoid hydration mismatch
  const [sidebarWidth, setSidebarWidth] = useState<number>(220);
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(400);
  const [isResizing, setIsResizing] = useState<string | null>(null);
  const [isHydrated, setIsHydrated] = useState<boolean>(false);
  const [tabsRestored, setTabsRestored] = useState<boolean>(false);

  const [localFileSourceMode] = useState<CuratedRepoSourceMode>(getStoredCuratedRepoSourceMode);
  const fileSourceMode = normalizeCuratedRepoSourceMode(sourceMode ?? localFileSourceMode);
  const editorTheme = workspaceTheme === 'light' ? 'vs' : 'vs-dark';
  const [androidSource, setAndroidSource] = useState<AndroidWorkspaceSource | null>(null);
  const [androidProject, setAndroidProject] = useState('');
  const androidConfigured = !!getCuratedRepo(owner ?? '', repo ?? '')?.androidWorkspace;
  const workspaceId = `${fileSourceMode}:${repoLabel}@${selectedVersion}:${androidSource?.metadata.snapshot ?? ''}`;
  const [referenceSearch, setReferenceSearch] = useState<ReferenceSearchState | null>(null);
  const referenceSearchRef = useRef<ReferenceSearchState | null>(null);

  // Mobile panel state
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(false);
  const [isRightPanelOpen, setIsRightPanelOpen] = useState<boolean>(false);
  const [isMobile, setIsMobile] = useState<boolean>(false);
  // Mobile view state: 'explorer' | 'editor' | 'guide'
  const [mobileView, setMobileView] = useState<'explorer' | 'editor' | 'guide'>('editor');

  useEffect(() => {
    if (!mobileExplorerRequest || window.innerWidth >= 1024) return;
    const timeout = window.setTimeout(() => setMobileView('explorer'), 0);
    return () => window.clearTimeout(timeout);
  }, [mobileExplorerRequest]);

  // Tree structure readiness state
  const [isTreeStructureReady, setIsTreeStructureReady] = useState<boolean>(false);
  const [workspaceFilePaths, setWorkspaceFilePaths] = useState<string[]>([]);
  const [localWorkspaceSearchQuery, setLocalWorkspaceSearchQuery] = useState<string>('');
  const workspaceSearchQuery = controlledWorkspaceSearchQuery ?? localWorkspaceSearchQuery;
  const setWorkspaceSearchQuery = useCallback(
    (query: string) => {
      if (onWorkspaceSearchQueryChange) {
        onWorkspaceSearchQueryChange(query);
        return;
      }
      setLocalWorkspaceSearchQuery(query);
    },
    [onWorkspaceSearchQueryChange]
  );
  const activeReferenceSearch =
    referenceSearch?.workspaceId === workspaceId &&
    referenceSearch.symbolName === workspaceSearchQuery
      ? referenceSearch
      : null;
  const handleReferenceSearch = useCallback(
    (next: ReferenceSearchState) => {
      if (next.workspaceId !== workspaceId) return;
      referenceSearchRef.current = next;
      setReferenceSearch((current) =>
        next.isLoading || current?.requestId === next.requestId ? next : current
      );
      if (next.isLoading) {
        setWorkspaceSearchQuery(next.symbolName);
        onActivateFileSearch?.();
        setIsSidebarOpen(true);
        setMobileView('explorer');
      }
    },
    [setWorkspaceSearchQuery, onActivateFileSearch, workspaceId]
  );
  const clearReferenceSearch = useCallback(() => setReferenceSearch(null), []);
  const changeSearchQuery = useCallback(
    (query: string) => {
      setReferenceSearch(null);
      setWorkspaceSearchQuery(query);
    },
    [setWorkspaceSearchQuery]
  );

  const [workspaceSearchResults, setWorkspaceSearchResults] = useState<WorkspaceSearchResult[]>([]);
  const [workspaceSearchLoading, setWorkspaceSearchLoading] = useState<boolean>(false);
  const [workspaceSearchError, setWorkspaceSearchError] = useState<string | null>(null);
  const [workspaceSearchHasMore, setWorkspaceSearchHasMore] = useState<boolean>(false);
  const [structuralSearch, setStructuralSearch] = useState<StructuralSearch | null>(null);
  const [workspaceSearchIndex, setWorkspaceSearchIndex] = useState<LoadedCodeIndex | null>(null);
  const [workspaceSearchIndexLoading, setWorkspaceSearchIndexLoading] = useState(false);
  const [workspaceSearchIndexError, setWorkspaceSearchIndexError] = useState<string | null>(null);
  const [workspaceSearchIndexProgress, setWorkspaceSearchIndexProgress] = useState<number>(0);
  const [workspaceSearchIndexCached, setWorkspaceSearchIndexCached] = useState(false);
  const workspaceSearchIndexLoadKey = `${fileSourceMode}:${owner || ''}/${repo || ''}@${selectedVersion}`;
  const shouldLoadWorkspaceSearchIndex = Boolean(
    owner &&
    repo &&
    selectedVersion &&
    !androidSource &&
    (layoutMode === 'search' || layoutMode === 'semantic' || activeTabId)
  );
  const previousSearchIndexLoadKeyRef = useRef(workspaceSearchIndexLoadKey);

  // Refs for cleanup
  const workspaceSearchIndexRequestIdRef = useRef(0);
  const workspaceSearchResultsRequestIdRef = useRef(0);
  const workspaceSearchIndexProgressRef = useRef<number>(0);
  const workspaceSearchIndexPendingProgressRef = useRef<number | null>(null);
  const workspaceSearchIndexProgressFrameRef = useRef<number | null>(null);
  const workspaceSearchIndexCachedRef = useRef<boolean>(false);
  const workspaceSearchIndexCacheHitRef = useRef<boolean>(false);
  const workspaceSearchIndexProgressSeenRef = useRef<boolean>(false);
  const workspaceSearchPreviewCacheRef = useRef<Map<string, string>>(new Map());
  // Track which initialFile has already been opened so we don't re-open on re-renders
  const lastOpenedInitialFileRef = useRef<string | null>(null);

  useEffect(() => {
    if (previousSearchIndexLoadKeyRef.current === workspaceSearchIndexLoadKey) {
      return;
    }

    previousSearchIndexLoadKeyRef.current = workspaceSearchIndexLoadKey;
    workspaceSearchIndexRequestIdRef.current += 1;
    workspaceSearchPreviewCacheRef.current.clear();
    queueMicrotask(() => {
      setWorkspaceSearchIndex(null);
      setStructuralSearch(null);
      setWorkspaceSearchIndexError(null);
      setWorkspaceSearchIndexLoading(false);
      setWorkspaceSearchIndexProgress(0);
      setWorkspaceSearchIndexCached(false);
    });
  }, [workspaceSearchIndexLoadKey]);

  // Check if mobile on mount and resize
  // Using 1024px as breakpoint for "small laptop" - below this is mobile/tablet
  useEffect(() => {
    const checkViewport = () => {
      if (typeof window !== 'undefined') {
        const isMobileView = window.innerWidth < 1024;
        setIsMobile(isMobileView);
        // On mobile, ensure only one panel is visible at a time
        if (isMobileView) {
          if (mobileView === 'explorer') {
            setIsSidebarOpen(true);
            setIsRightPanelOpen(false);
          } else if (mobileView === 'guide') {
            setIsSidebarOpen(false);
            setIsRightPanelOpen(true);
          } else {
            setIsSidebarOpen(false);
            setIsRightPanelOpen(false);
          }
        } else {
          // Desktop: show all panels
          setIsSidebarOpen(true);
          setIsRightPanelOpen(true);
        }
      }
    };
    checkViewport();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', checkViewport);
      return () => window.removeEventListener('resize', checkViewport);
    }
    return;
  }, [mobileView]);

  // Check repository setup and tree structure readiness
  useEffect(() => {
    if (typeof window === 'undefined') return;

    let cancelled = false;
    const checkRepositorySetup = async () => {
      if (!owner || !repo) {
        // No repository specified in URL, redirect to main page
        router.push('/');
        return;
      }

      try {
        const isCurated = isCuratedRepo(owner, repo);
        const usesRuntimeBranch = Boolean(branch);
        const identifier = getRepoIdentifier(owner, repo);
        const config = getProjectConfig(owner, repo);
        const trustedBranch = isCurated ? getTrustedVersion(owner, repo) : '';
        const defaultBranch =
          (usesRuntimeBranch
            ? branch
            : isCurated
              ? config?.defaultRevision || trustedBranch
              : branch) || (isCurated ? trustedBranch : await getGitHubDefaultBranch(owner, repo));
        const targetBranch = branch || defaultBranch;
        if (cancelled) return;

        // Repository exists, set it in context
        await setRepository('github', identifier, `${owner}/${repo}`, targetBranch);
        if (cancelled) return;

        const hosted = getRepositoryDataSource(owner, repo);
        const android = hosted
          ? (hosted.workspace ?? null)
          : await getAndroidWorkspaceSource(owner, repo, targetBranch, fileSourceMode);
        if (cancelled) return;
        setAndroidSource(android);
        if (android) setWorkspaceSearchIndexError(null);
        setAndroidProject('');
        setReferenceSearch(null);
        setRepoLabel(`${owner}/${repo}`);

        // Curated repositories always use their trusted local revision. For
        // runtime repositories, the requested URL ref is authoritative.
        // setRepository initialized the context with the URL ref (when one
        // was supplied), so do not route it through local branch validation.
        setSelectedVersion(targetBranch);

        if ((isCurated && !usesRuntimeBranch) || getRepositoryDataSource(owner, repo)) {
          const staticTree = await getTreeStructureFromStatic(owner, repo, targetBranch, {
            sourceMode: fileSourceMode,
          });
          if (cancelled) return;
          setIsTreeStructureReady(staticTree !== null && staticTree.length > 0);
          setWorkspaceFilePaths(staticTree ? flattenFilePaths(staticTree) : []);
        } else {
          // FileTree fetches the root listing immediately. Do not recursively
          // download or duplicate that request here; directories and files are
          // fetched lazily as the user explores them.
          setIsTreeStructureReady(true);
          setWorkspaceFilePaths([]);
        }
        setSetupError(null);
        setResolvedSetupKey(setupKey);
      } catch (error) {
        if (cancelled) return;
        console.error('Failed to setup repository:', error);
        setSetupError(error instanceof Error ? error.message : 'Failed to load repository');
      }
    };

    checkRepositorySetup();
    return () => {
      cancelled = true;
    };
  }, [owner, repo, branch, router, setRepository, fileSourceMode, setupKey]);

  useEffect(() => {
    if (!shouldLoadWorkspaceSearchIndex) {
      workspaceSearchIndexRequestIdRef.current += 1;
      queueMicrotask(() => setWorkspaceSearchIndexLoading(false));
      return;
    }

    let cancelled = false;
    const loadKey = `${fileSourceMode}:${owner || ''}/${repo || ''}@${selectedVersion}`;
    // Every effect setup must subscribe, including Strict Mode's setup/cleanup replay.
    // getCodeIndexFromStatic already deduplicates the underlying index load.
    workspaceSearchIndexRequestIdRef.current += 1;
    const requestId = workspaceSearchIndexRequestIdRef.current;
    debugLog('[explorar:search-index] load-start', {
      requestId,
      owner,
      repo,
      branch: selectedVersion,
      loadKey,
    });
    workspaceSearchIndexProgressRef.current = 0;
    workspaceSearchIndexPendingProgressRef.current = null;
    if (workspaceSearchIndexProgressFrameRef.current !== null) {
      cancelAnimationFrame(workspaceSearchIndexProgressFrameRef.current);
      workspaceSearchIndexProgressFrameRef.current = null;
    }
    workspaceSearchIndexCachedRef.current = false;
    workspaceSearchIndexCacheHitRef.current = false;
    workspaceSearchIndexProgressSeenRef.current = false;
    workspaceSearchPreviewCacheRef.current.clear();
    queueMicrotask(() => {
      if (!cancelled && workspaceSearchIndexRequestIdRef.current === requestId) {
        setWorkspaceSearchIndexLoading(true);
      }
    });

    void (async () => {
      const scheduleProgressUpdate = (nextProgress: number): void => {
        const roundedProgress = Math.max(0, Math.min(100, Math.round(nextProgress / 10) * 10));
        if (workspaceSearchIndexProgressRef.current === roundedProgress) {
          return;
        }

        workspaceSearchIndexProgressRef.current = roundedProgress;
        workspaceSearchIndexPendingProgressRef.current = roundedProgress;

        if (workspaceSearchIndexProgressFrameRef.current !== null) {
          return;
        }

        workspaceSearchIndexProgressFrameRef.current = requestAnimationFrame(() => {
          workspaceSearchIndexProgressFrameRef.current = null;
          const pendingProgress = workspaceSearchIndexPendingProgressRef.current;
          if (pendingProgress === null) return;
          setWorkspaceSearchIndexProgress(pendingProgress);
        });
      };

      try {
        const structural = await getStructuralSearch(
          owner || '',
          repo || '',
          selectedVersion,
          fileSourceMode
        );
        if (cancelled || workspaceSearchIndexRequestIdRef.current !== requestId) return;
        if (structural && layoutMode !== 'semantic') {
          setStructuralSearch(structural);
          setWorkspaceSearchIndexLoading(false);
          setWorkspaceSearchIndexError(null);
          return;
        }
        const payload = await getCodeIndexFromStatic(owner || '', repo || '', selectedVersion, {
          sourceMode: fileSourceMode,
          onProgress: (progress) => {
            if (cancelled || workspaceSearchIndexRequestIdRef.current !== requestId) return;
            const computedProgress =
              progress.source === 'cache'
                ? 100
                : progress.totalBytes && progress.totalBytes > 0
                  ? Math.min(100, (progress.loadedBytes / progress.totalBytes) * 100)
                  : 0;
            debugLog('[explorar:search-index] progress', {
              requestId,
              owner,
              repo,
              branch: selectedVersion,
              source: progress.source,
              loadedBytes: progress.loadedBytes,
              totalBytes: progress.totalBytes,
              computedProgress,
            });
            scheduleProgressUpdate(computedProgress);
            workspaceSearchIndexProgressSeenRef.current = true;
            const isCached = progress.source === 'cache';
            if (isCached) {
              workspaceSearchIndexCacheHitRef.current = true;
            }
            if (workspaceSearchIndexCachedRef.current !== isCached) {
              workspaceSearchIndexCachedRef.current = isCached;
              setWorkspaceSearchIndexCached(isCached);
            }
          },
        });
        if (cancelled || workspaceSearchIndexRequestIdRef.current !== requestId) return;
        if (!payload) {
          debugLog('[explorar:search-index] load-empty', {
            requestId,
            owner,
            repo,
            branch: selectedVersion,
          });
          setWorkspaceSearchIndexError('Search index is unavailable for this repository.');
          setWorkspaceSearchIndex(null);
          setWorkspaceSearchIndexProgress(0);
          setWorkspaceSearchIndexCached(false);
          return;
        }
        debugLog('[explorar:search-index] load-success', {
          requestId,
          owner,
          repo,
          branch: selectedVersion,
          fileCount: payload.fileCount,
          buildSignature: payload.buildSignature,
        });
        if (!workspaceSearchIndexProgressSeenRef.current) {
          debugLog('[explorar:search-index] synthetic-progress', {
            requestId,
            owner,
            repo,
            branch: selectedVersion,
            progress: 100,
          });
          scheduleProgressUpdate(100);
        }
        setWorkspaceSearchIndex(payload);
        if (
          workspaceSearchIndexCacheHitRef.current ||
          !workspaceSearchIndexProgressSeenRef.current
        ) {
          debugLog('[explorar:search-index] frame-hold', {
            requestId,
            owner,
            repo,
            branch: selectedVersion,
            cacheHit: workspaceSearchIndexCacheHitRef.current,
            progressSeen: workspaceSearchIndexProgressSeenRef.current,
            progress: workspaceSearchIndexProgressRef.current,
          });
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve());
          });
        }
      } catch (error) {
        if (cancelled || workspaceSearchIndexRequestIdRef.current !== requestId) return;
        debugLog('[explorar:search-index] load-error', {
          requestId,
          owner,
          repo,
          branch: selectedVersion,
          error: error instanceof Error ? error.message : String(error),
        });
        setWorkspaceSearchIndexError(
          error instanceof Error ? error.message : 'Failed to load search index'
        );
        setWorkspaceSearchIndex(null);
        setWorkspaceSearchIndexProgress(0);
        setWorkspaceSearchIndexCached(false);
      } finally {
        if (!cancelled && workspaceSearchIndexRequestIdRef.current === requestId) {
          debugLog('[explorar:search-index] load-settled', {
            requestId,
            owner,
            repo,
            branch: selectedVersion,
            loading: false,
            cacheHit: workspaceSearchIndexCacheHitRef.current,
          });
          setWorkspaceSearchIndexLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (workspaceSearchIndexProgressFrameRef.current !== null) {
        cancelAnimationFrame(workspaceSearchIndexProgressFrameRef.current);
        workspaceSearchIndexProgressFrameRef.current = null;
      }
    };
  }, [owner, repo, selectedVersion, fileSourceMode, shouldLoadWorkspaceSearchIndex, layoutMode]);

  useEffect(() => {
    // Use setTimeout to avoid synchronous setState in effect
    setTimeout(() => {
      setIsHydrated(true);
      setRepoLabel(owner && repo ? `${owner}/${repo}` : '');
    }, 0);

    if (typeof window !== 'undefined') {
      // Restore panel widths (these are global, not repository-specific)
      const savedSidebarWidth = localStorage.getItem(
        `${EXPLORER_STORAGE_KEY_PREFIX}-sidebar-width`
      );
      const savedRightPanelWidth = localStorage.getItem(
        `${EXPLORER_STORAGE_KEY_PREFIX}-right-panel-width`
      );

      // Use setTimeout to avoid synchronous setState in effect
      setTimeout(() => {
        if (savedSidebarWidth) {
          setSidebarWidth(parseInt(savedSidebarWidth, 10));
        }
        if (savedRightPanelWidth) {
          setRightPanelWidth(parseInt(savedRightPanelWidth, 10));
        }
      }, 0);
    }
  }, [owner, repo]);

  // Load repository-specific tabs when repository changes
  useEffect(() => {
    const scheduledTimers: number[] = [];
    const scheduleStateUpdate = (callback: () => void) => {
      scheduledTimers.push(window.setTimeout(callback, 0));
    };

    scheduleStateUpdate(() => setTabsRestored(false));

    if (!isHydrated || !repoIdentifier) {
      // Clear tabs if no repository is set
      if (!repoIdentifier) {
        scheduleStateUpdate(() => {
          setTabs([]);
          setActiveTabId(null);
          setSelectedFile('');
          setTabsRestored(true);
        });
      }
      return () => scheduledTimers.forEach((timer) => window.clearTimeout(timer));
    }

    // Load tabs for this specific repository
    const tabsKey = getRepoScopedKey(`${EXPLORER_STORAGE_KEY_PREFIX}-tabs`, repoIdentifier);
    const activeTabKey = getRepoScopedKey(
      `${EXPLORER_STORAGE_KEY_PREFIX}-active-tab`,
      repoIdentifier
    );
    const selectedFileKey = getRepoScopedKey(
      `${EXPLORER_STORAGE_KEY_PREFIX}-selected-file`,
      repoIdentifier
    );

    const storedTabs = normalizeStoredTabs(loadFromLocalStorage(tabsKey, [], isEditorTabArray));
    const savedTabs = onReadmeSelect
      ? storedTabs.filter((tab) => !/(^|\/)readme\.md$/i.test(tab.path))
      : storedTabs;
    const storedActiveTabId = loadFromLocalStorage(activeTabKey, null, isStringOrNull);
    const savedActiveTabId = savedTabs.some((tab) => tab.id === storedActiveTabId)
      ? storedActiveTabId
      : (savedTabs[0]?.id ?? null);
    const savedSelectedFile = loadFromLocalStorage(selectedFileKey, '', isString);
    const hasExplicitInitialFile =
      Boolean(initialFile) ||
      (() => {
        if (typeof window === 'undefined') return false;
        const urlTarget = resolveRepositoryNavigation(
          window.location.pathname,
          window.location.search.slice(1),
          window.location.hash
        );
        return Boolean(
          urlTarget && urlTarget.owner === owner && urlTarget.repo === repo && urlTarget.filePath
        );
      })();

    scheduleStateUpdate(() => {
      if (savedTabs.length > 0) {
        setTabs(savedTabs);
      } else if (!hasExplicitInitialFile) {
        setTabs([]);
      }
      if (savedActiveTabId) {
        setActiveTabId(savedActiveTabId);
      } else if (!hasExplicitInitialFile) {
        setActiveTabId(null);
      }
      if (savedSelectedFile) {
        if (onReadmeSelect && /(^|\/)readme\.md$/i.test(savedSelectedFile)) {
          if (!hasExplicitInitialFile) onReadmeSelect(savedSelectedFile);
        } else setSelectedFile(savedSelectedFile);
      } else if (!hasExplicitInitialFile) {
        setSelectedFile('');
      }
      setTabsRestored(true);
    });

    return () => scheduledTimers.forEach((timer) => window.clearTimeout(timer));
  }, [repoIdentifier, isHydrated, initialFile, owner, repo, onReadmeSelect]);

  // Save state to localStorage (only after hydration)
  useEffect(() => {
    if (isHydrated && leftPaneWidth === undefined) {
      saveToLocalStorage(`${EXPLORER_STORAGE_KEY_PREFIX}-sidebar-width`, sidebarWidth);
    }
  }, [sidebarWidth, isHydrated, leftPaneWidth]);

  useEffect(() => {
    if (isHydrated) {
      saveToLocalStorage(`${EXPLORER_STORAGE_KEY_PREFIX}-right-panel-width`, rightPanelWidth);
    }
  }, [rightPanelWidth, isHydrated]);

  useEffect(() => {
    if (isHydrated && repoIdentifier) {
      const tabsKey = getRepoScopedKey(`${EXPLORER_STORAGE_KEY_PREFIX}-tabs`, repoIdentifier);
      saveToLocalStorage(tabsKey, tabs.map(stripTabContentForStorage));
    }
  }, [tabs, isHydrated, repoIdentifier]);

  useEffect(() => {
    if (isHydrated && repoIdentifier) {
      const activeTabKey = getRepoScopedKey(
        `${EXPLORER_STORAGE_KEY_PREFIX}-active-tab`,
        repoIdentifier
      );
      saveToLocalStorage(activeTabKey, activeTabId);
    }
  }, [activeTabId, isHydrated, repoIdentifier]);

  useEffect(() => {
    if (isHydrated && repoIdentifier) {
      const selectedFileKey = getRepoScopedKey(
        `${EXPLORER_STORAGE_KEY_PREFIX}-selected-file`,
        repoIdentifier
      );
      saveToLocalStorage(selectedFileKey, selectedFile);
    }
  }, [selectedFile, isHydrated, repoIdentifier]);

  useEffect(() => {
    if (isHydrated && repoIdentifier) {
      const selectedVersionKey = getRepoScopedKey(
        `${EXPLORER_STORAGE_KEY_PREFIX}-selected-version`,
        repoIdentifier
      );
      saveToLocalStorage(selectedVersionKey, selectedVersion);
    }
  }, [selectedVersion, isHydrated, repoIdentifier]);

  useEffect(() => {
    if (!isHydrated || !repoIdentifier) {
      if (!repoIdentifier) {
        queueMicrotask(() => {
          setWorkspaceSearchQuery('');
          setWorkspaceSearchResults([]);
          setWorkspaceSearchLoading(false);
          setWorkspaceSearchError(null);
          setWorkspaceSearchHasMore(false);
        });
      }
      return;
    }

    const searchKey = getRepoScopedKey(
      `${EXPLORER_STORAGE_KEY_PREFIX}-workspace-search`,
      repoIdentifier
    );
    const savedSearchQuery = loadFromLocalStorage(searchKey, '', isString);
    // Find References can open before storage hydration completes. Preserve its
    // symbol query instead of replacing it with the previous free-text query.
    if (referenceSearchRef.current?.workspaceId === workspaceId) return;
    queueMicrotask(() => setWorkspaceSearchQuery(savedSearchQuery));
  }, [isHydrated, repoIdentifier, setWorkspaceSearchQuery, workspaceId]);

  useEffect(() => {
    if (isHydrated && repoIdentifier) {
      const searchKey = getRepoScopedKey(
        `${EXPLORER_STORAGE_KEY_PREFIX}-workspace-search`,
        repoIdentifier
      );
      saveToLocalStorage(searchKey, workspaceSearchQuery);
    }
  }, [isHydrated, repoIdentifier, workspaceSearchQuery]);

  const listDirectoryFromSelectedSource = useCallback(
    async (path: string) => {
      if (androidSource) return directoryFromTree(androidSource.tree(), path);
      if (owner && repo && (Boolean(branch) || !isCuratedRepo(owner, repo))) {
        const entries = await downloadDirectoryContents(owner, repo, selectedVersion, path);
        return entries.map((entry) => ({
          name: entry.name,
          path: entry.path,
          type: entry.type,
          size: entry.size,
          isExpanded: false,
          isLoaded: false,
          children: undefined,
        }));
      }
      return buildFileTree(path, {
        sourceMode: fileSourceMode,
        repository: { owner: owner || '', repo: repo || '', branch: selectedVersion },
      });
    },
    [branch, fileSourceMode, owner, repo, selectedVersion, androidSource]
  );

  const fetchFileFromSelectedSource = useCallback(
    (path: string) =>
      fetchRepositoryFile(owner || '', repo || '', selectedVersion, path, {
        sourceMode: fileSourceMode,
        allowGitHubFallback: Boolean(branch),
      }),
    [branch, owner, repo, selectedVersion, fileSourceMode]
  );

  // Resize handlers
  const handleMouseDown = useCallback((panel: 'sidebar' | 'rightPanel') => {
    setIsResizing(panel);
  }, []);

  const handleMouseMove = useCallback(
    (e: MouseEvent) => {
      if (!isResizing) return;

      const containerWidth = typeof window !== 'undefined' ? window.innerWidth : 1920;
      const minWidth = 200;
      const maxSidebarWidth = containerWidth * 0.4;
      const maxRightPanelWidth = containerWidth * 0.4;

      if (isResizing === 'sidebar') {
        const newWidth = Math.min(Math.max(e.clientX, minWidth), maxSidebarWidth);
        setSidebarWidth(newWidth);
      } else if (isResizing === 'rightPanel') {
        const newWidth = Math.min(
          Math.max(containerWidth - e.clientX, minWidth),
          maxRightPanelWidth
        );
        setRightPanelWidth(newWidth);
      }
    },
    [isResizing]
  );

  const handleMouseUp = useCallback(() => {
    setIsResizing(null);
  }, []);

  useEffect(() => {
    if (isResizing) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';

      return () => {
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
      };
    }
    return;
  }, [isResizing, handleMouseMove, handleMouseUp]);

  // Tabs helpers
  const activeTab = tabs.find((t) => t.id === activeTabId) || null;
  const shouldRenderRestoredTabs = isHydrated && tabsRestored;
  const renderedTabs = shouldRenderRestoredTabs ? tabs : [];
  const renderedActiveTabId = shouldRenderRestoredTabs ? activeTabId : null;
  const renderedActiveTab = shouldRenderRestoredTabs ? activeTab : null;
  const generateTabId = (path: string) => `tab-${path.replace(/[^a-zA-Z0-9]/g, '-')}-${Date.now()}`;
  const navigationNonceRef = useRef(0);

  const resolveSymbolNavigationLine = useCallback(
    async (
      filePath: string,
      searchPattern?: string,
      scrollToLine?: number,
      searchScope?: string[]
    ) => {
      if (scrollToLine || !owner || !repo) {
        return {
          resolvedFilePath: filePath,
          resolvedSearchPattern: searchPattern,
          resolvedScrollToLine: scrollToLine,
        };
      }

      const candidatePaths = Array.from(
        new Set((searchScope && searchScope.length > 0 ? searchScope : [filePath]).filter(Boolean))
      );
      const branchToUse =
        currentBranch || branch || selectedVersion || projectConfig?.defaultRevision || 'main';
      for (const candidatePath of candidatePaths) {
        try {
          const resolvedCandidatePath =
            resolveWorkspaceFilePath(candidatePath, workspaceFilePaths) ?? candidatePath;
          if (resolvedCandidatePath === candidatePath && !candidatePath.includes('/')) {
            continue;
          }
          const fileResult = await fetchFileFromSelectedSource(resolvedCandidatePath);

          if (!searchPattern) {
            const landingLine = findPedagogicalLandingLine(
              resolvedCandidatePath,
              fileResult.content
            );
            if (landingLine) {
              debugLog('[explorar:open-file] resolved-default-landing-line', {
                filePath: resolvedCandidatePath,
                branch: branchToUse,
                line: landingLine,
                candidatePathCount: candidatePaths.length,
              });
              return {
                resolvedFilePath: resolvedCandidatePath,
                resolvedSearchPattern: undefined,
                resolvedScrollToLine: landingLine,
              };
            }
            continue;
          }

          const parsedSymbols = findSymbolsInFile(fileResult.content, resolvedCandidatePath);
          const normalizedQuery = searchPattern
            .trim()
            .replace(/\(\)$/, '')
            .replace(/^(struct|class|enum)\s+/, '');
          const symbolMatch =
            parsedSymbols.find(
              (symbol) => symbol.isDefinition && symbol.name === normalizedQuery && symbol.line > 0
            ) ?? parsedSymbols.find((symbol) => symbol.name === normalizedQuery && symbol.line > 0);

          if (symbolMatch?.line) {
            debugLog('[explorar:open-file] resolved-symbol-line:local-parse', {
              filePath: resolvedCandidatePath,
              searchPattern,
              branch: branchToUse,
              line: symbolMatch.line,
              symbolType: symbolMatch.type,
              isDefinition: symbolMatch.isDefinition,
              candidatePathCount: candidatePaths.length,
            });
            return {
              resolvedFilePath: resolvedCandidatePath,
              resolvedSearchPattern: undefined,
              resolvedScrollToLine: symbolMatch.line,
            };
          }
        } catch (error) {
          debugLog('[explorar:open-file] symbol-line-resolution-failed', {
            filePath: candidatePath,
            searchPattern,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      debugLog('[explorar:open-file] unresolved-symbol-line', {
        filePath,
        searchPattern,
        branch: branchToUse,
        candidatePathCount: candidatePaths.length,
      });
      return {
        resolvedFilePath: candidatePaths[0] || filePath,
        resolvedSearchPattern: searchPattern,
        resolvedScrollToLine: scrollToLine,
      };
    },
    [
      owner,
      repo,
      currentBranch,
      branch,
      selectedVersion,
      projectConfig,
      workspaceFilePaths,
      fetchFileFromSelectedSource,
    ]
  );

  const openFileInTab = useCallback(
    async (
      filePath: string,
      searchPattern?: string,
      scrollToLine?: number,
      searchScope?: string[],
      repoTarget?: { owner: string; repo: string },
      options?: { exactPath?: boolean }
    ) => {
      if (repoTarget && (repoTarget.owner !== owner || repoTarget.repo !== repo)) {
        const params = new URLSearchParams({ file: filePath });
        if (searchPattern) params.set('search', searchPattern);
        if (typeof scrollToLine === 'number') params.set('line', String(scrollToLine));
        router.push(`${getCuratedRepoPath(repoTarget.owner, repoTarget.repo)}?${params}`);
        return;
      }

      // Sidebar entries and URL targets contain exact repository-relative paths, even when
      // a lazy repository has no complete workspace file list.
      const resolvedWorkspacePath = options?.exactPath
        ? filePath
        : resolveWorkspaceFilePath(filePath, workspaceFilePaths);
      if (!resolvedWorkspacePath && !filePath.includes('/') && !filePath.endsWith('/')) {
        debugLog('[explorar:open-file] unresolved-bare-path', {
          filePath,
          searchPattern,
          scrollToLine,
          searchScope,
        });
        return;
      }

      let normalizedPath = (resolvedWorkspacePath ?? filePath).replace(/\/+$/, '');

      // Check if this is a Documentation folder - open index.rst instead
      if (filePath.startsWith('Documentation/') && filePath.endsWith('/')) {
        normalizedPath = `${normalizedPath}/index.rst`;
        // Continue to open the file instead of expanding directory
      } else if (filePath.endsWith('/')) {
        // For other directories, check if downloaded and download if needed, then expand
        setSelectedFile(normalizedPath);

        const handleDirectoryExpand = async () => {
          try {
            setDirectoryExpandRequest({ path: normalizedPath, id: Date.now() });
          } catch (error) {
            console.error('Failed to download directory:', error);
            setDirectoryExpandRequest({ path: normalizedPath, id: Date.now() });
          }
        };

        handleDirectoryExpand();
        return;
      }

      const { resolvedFilePath, resolvedSearchPattern, resolvedScrollToLine } = options?.exactPath
        ? {
            resolvedFilePath: normalizedPath,
            resolvedSearchPattern: searchPattern,
            resolvedScrollToLine: scrollToLine,
          }
        : await resolveSymbolNavigationLine(
            normalizedPath,
            searchPattern,
            scrollToLine,
            searchScope
          );
      normalizedPath = resolvedFilePath.replace(/\/+$/, '');
      if (onReadmeSelect && /(^|\/)readme\.md$/i.test(normalizedPath)) {
        onReadmeSelect(normalizedPath);
        return;
      }
      const navigationNonce = ++navigationNonceRef.current;
      debugLog('[explorar:open-file] request', {
        filePath,
        normalizedPath,
        searchPattern: resolvedSearchPattern,
        scrollToLine: resolvedScrollToLine,
        navigationNonce,
        searchScope,
      });

      // For files: expand all parent directories recursively to make the file visible
      // Extract the parent directory path from the file path
      const pathParts = normalizedPath.split('/');
      if (pathParts.length > 1) {
        // File is in a subdirectory - expand the parent directory
        const parentDirPath = pathParts.slice(0, -1).join('/');
        setDirectoryExpandRequest({ path: parentDirPath, id: Date.now() });
      }

      setSelectedFile(normalizedPath);
      const existing = tabs.find((t) => t.path === normalizedPath);
      if (existing) {
        debugLog('[explorar:open-file] activate-existing-tab', {
          path: normalizedPath,
          tabId: existing.id,
        });
        setActiveTabId(existing.id);
        setTabs((prev) =>
          prev.map((t) => ({
            ...t,
            isActive: t.id === existing.id,
            searchPattern: t.id === existing.id ? resolvedSearchPattern : t.searchPattern,
            scrollToLine: t.id === existing.id ? resolvedScrollToLine : t.scrollToLine,
            navigationNonce: t.id === existing.id ? navigationNonce : t.navigationNonce,
          }))
        );
        return;
      }

      const newTab: EditorTab = {
        id: generateTabId(normalizedPath),
        title: normalizedPath.split('/').pop() || normalizedPath,
        path: normalizedPath,
        isActive: true,
        isDirty: false,
        viewMode: isPreviewableMarkupFile(normalizedPath) ? 'source' : undefined,
        isLoading: true,
        searchPattern: resolvedSearchPattern,
        scrollToLine: resolvedScrollToLine,
        navigationNonce,
      };
      debugLog('[explorar:open-file] create-tab', {
        path: normalizedPath,
        tabId: newTab.id,
      });
      setTabs((prev) => [...prev.map((t) => ({ ...t, isActive: false })), newTab]);
      setActiveTabId(newTab.id);
    },
    [owner, repo, router, tabs, resolveSymbolNavigationLine, workspaceFilePaths, onReadmeSelect]
  );

  const guideOpenFileInTab = useCallback(
    (
      filePath: string,
      searchPattern?: string,
      scrollToLine?: number,
      searchScope?: string[],
      repoTarget?: { owner: string; repo: string }
    ) => {
      openFileInTab(filePath, searchPattern, scrollToLine, searchScope, repoTarget);
    },
    [openFileInTab]
  );

  const handleOpenFileFromExplorer = useCallback(
    (filePath: string, searchPattern?: string, scrollToLine?: number, searchScope?: string[]) => {
      void openFileInTab(filePath, searchPattern, scrollToLine, searchScope, undefined, {
        exactPath: true,
      });
    },
    [openFileInTab]
  );

  const discoveredGuide = useRepositoryGuide({
    owner: owner || '',
    repo: repo || '',
    revision: branch || (repoIdentifier === `${owner}~${repo}` ? currentBranch : null),
    enabled: !projectConfig && !hideGuidePanel && !!owner && !!repo,
    onOpen: handleOpenFileFromExplorer,
    location: selectedFile,
  });
  const guideSections = useMemo(() => {
    if (!projectConfig) {
      return discoveredGuide;
    }

    const guideId = projectConfig.guides[0]?.id;
    if (guideId) {
      try {
        // eslint-disable-next-line react-hooks/refs -- guide callbacks are invoked from user actions, not during render.
        return loadGuideFromMarkdown(guideId, guideOpenFileInTab);
      } catch (error) {
        console.error(`Failed to load guide ${guideId}:`, error);
      }
    }

    return createGenericGuide(projectConfig.owner, projectConfig.repo);
  }, [projectConfig, guideOpenFileInTab, discoveredGuide]);

  const onTabSelect = (tabId: string) => {
    setActiveTabId(tabId);
    setTabs((prev) => prev.map((t) => ({ ...t, isActive: t.id === tabId })));
    const t = tabs.find((x) => x.id === tabId);
    if (t) setSelectedFile(t.path);
  };

  const toggleMarkdownPreview = useCallback(() => {
    if (!activeTab || !isPreviewableMarkupFile(activeTab.path)) {
      return;
    }

    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === activeTab.id
          ? {
              ...tab,
              viewMode: tab.viewMode === 'preview' ? 'source' : 'preview',
            }
          : tab
      )
    );
  }, [activeTab]);

  const onTabClose = useCallback(
    (tabId: string) => {
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        const nextTabs = prev.filter((t) => t.id !== tabId);
        if (activeTabId === tabId) {
          const newIdx = Math.max(0, idx - 1);
          const nextActive = nextTabs[newIdx] || null;
          setActiveTabId(nextActive ? nextActive.id : null);
          setSelectedFile(nextActive ? nextActive.path : '');
        }
        return nextTabs;
      });
    },
    [activeTabId]
  );

  const onCloseAllTabs = useCallback(() => {
    setTabs([]);
    setActiveTabId(null);
    setSelectedFile('');
  }, []);

  useEffect(() => {
    const searchIsActive = layoutMode === 'search' && !activeReferenceSearch;
    if (!searchIsActive) {
      workspaceSearchResultsRequestIdRef.current += 1;
      queueMicrotask(() => {
        setWorkspaceSearchLoading(false);
      });
      return;
    }

    const normalizedQuery = workspaceSearchQuery.trim();
    const requestId = ++workspaceSearchResultsRequestIdRef.current;

    if (!normalizedQuery) {
      queueMicrotask(() => {
        setWorkspaceSearchResults([]);
        setWorkspaceSearchLoading(false);
        setWorkspaceSearchError(null);
        setWorkspaceSearchHasMore(false);
      });
      return;
    }

    if (workspaceSearchIndexError && !androidSource) {
      queueMicrotask(() => {
        setWorkspaceSearchResults([]);
        setWorkspaceSearchLoading(false);
        setWorkspaceSearchError(workspaceSearchIndexError);
        setWorkspaceSearchHasMore(false);
      });
      return;
    }

    if (workspaceSearchIndexLoading && !androidSource) {
      queueMicrotask(() => {
        setWorkspaceSearchResults([]);
        setWorkspaceSearchLoading(true);
        setWorkspaceSearchError(null);
        setWorkspaceSearchHasMore(false);
      });
      return;
    }

    if (!workspaceSearchIndex && !androidSource && !structuralSearch) {
      queueMicrotask(() => {
        setWorkspaceSearchLoading(true);
        setWorkspaceSearchResults([]);
        setWorkspaceSearchError(null);
        setWorkspaceSearchHasMore(false);
      });
      return () => undefined;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => {
      const runSearch = async () => {
        setWorkspaceSearchLoading(true);
        setWorkspaceSearchError(null);

        try {
          if (structuralSearch) {
            const response = await structuralSearch.query(
              { query: normalizedQuery, maxTokens: 4096, limit: 100 },
              controller.signal
            );
            if (workspaceSearchResultsRequestIdRef.current !== requestId) return;
            setWorkspaceSearchResults(
              response.results.map((hit) => ({
                file: hit.path,
                line: hit.startLine,
                column: 1,
                preview: hit.snippet.split('\n').find((line) => line.trim()) || hit.name,
                key: `${hit.path}:${hit.startLine}:${hit.id}`,
                matchType: 'content' as const,
                relevanceScore: hit.score,
              }))
            );
            setWorkspaceSearchHasMore(!response.complete);
            return;
          }
          const indexedResults = androidSource
            ? await androidSource.search(
                normalizedQuery,
                androidProject || undefined,
                controller.signal
              )
            : searchCodeIndexFiles(
                workspaceSearchIndex!,
                normalizedQuery,
                CODE_INDEX_SEARCH_RESULT_LIMIT
              );

          if (workspaceSearchResultsRequestIdRef.current !== requestId) {
            return;
          }

          const immediateResults = indexedResults.map((entry) => ({
            file: entry.path,
            line: 1,
            column: 1,
            preview: entry.isDocumentation ? 'Documentation match' : 'Source match',
            key: `${entry.path}:1:1`,
            matchType: entry.matchType,
            relevanceScore: entry.relevanceScore,
          }));

          setWorkspaceSearchResults(immediateResults);
          setWorkspaceSearchHasMore(indexedResults.length >= CODE_INDEX_SEARCH_RESULT_LIMIT);

          const mergedByFile = new Map<string, WorkspaceSearchResult[]>(
            immediateResults.map((result) => [result.file, [result]])
          );
          const batchSize = 8;
          for (let offset = 0; offset < indexedResults.length; offset += batchSize) {
            if (workspaceSearchResultsRequestIdRef.current !== requestId) return;
            const previewResults = await Promise.all(
              indexedResults.slice(offset, offset + batchSize).map(async (entry) => {
                try {
                  let content = workspaceSearchPreviewCacheRef.current.get(entry.path);
                  if (content === undefined) {
                    const fileResult = await fetchFileFromSelectedSource(entry.path);
                    content = fileResult.content;
                    workspaceSearchPreviewCacheRef.current.set(entry.path, content);
                  }
                  const occurrences = buildSearchOccurrences(content, normalizedQuery);
                  return occurrences.map(
                    (preview) =>
                      ({
                        file: entry.path,
                        line: preview.line,
                        column: preview.column,
                        preview: preview.preview,
                        key: `${entry.path}:${preview.line}:${preview.column}`,
                        matchType: entry.matchType,
                        relevanceScore: entry.relevanceScore,
                      }) satisfies WorkspaceSearchResult
                  );
                } catch (error) {
                  debugLog('[explorar:workspace-search] preview-enrich-failed', {
                    filePath: entry.path,
                    query: normalizedQuery,
                    error: error instanceof Error ? error.message : String(error),
                  });
                  return null;
                }
              })
            );

            if (workspaceSearchResultsRequestIdRef.current !== requestId) {
              return;
            }

            for (const results of previewResults) {
              if (!results?.length) continue;
              mergedByFile.set(results[0].file, results);
            }

            setWorkspaceSearchResults(Array.from(mergedByFile.values()).flat());
          }
        } catch (error) {
          if (workspaceSearchResultsRequestIdRef.current !== requestId) {
            return;
          }
          setWorkspaceSearchError(
            error instanceof Error ? error.message : 'Failed to search workspace'
          );
          setWorkspaceSearchResults([]);
          setWorkspaceSearchHasMore(false);
        } finally {
          if (workspaceSearchResultsRequestIdRef.current === requestId) {
            setWorkspaceSearchLoading(false);
          }
        }
      };

      void runSearch();
    }, 150);

    return () => {
      controller.abort();
      workspaceSearchResultsRequestIdRef.current += 1;
      window.clearTimeout(timeoutId);
    };
  }, [
    androidSource,
    androidProject,
    layoutMode,
    activeReferenceSearch,
    workspaceSearchIndex,
    structuralSearch,
    workspaceSearchIndexError,
    workspaceSearchIndexLoading,
    workspaceSearchQuery,
    fetchFileFromSelectedSource,
  ]);

  const onEditorContentLoad = useCallback(
    (content: string) => {
      if (!activeTab) return;
      setTabs((prev) =>
        prev.map((t) => (t.id === activeTab.id ? { ...t, isLoading: false, content } : t))
      );
    },
    [activeTab]
  );

  // Track if we're currently refreshing to prevent loops

  const guideStorageScope = useMemo(() => {
    const sectionIds = guideSections.map((section) => section.id).join('|');
    return `default:${sectionIds}`;
  }, [guideSections]);

  const guideActiveChapterStorageKey = useMemo(
    () => `guide-panel-active-chapter:${guideStorageScope}`,
    [guideStorageScope]
  );
  const guideDefaultChapterId = useMemo(() => {
    const sectionIds = new Set(guideSections.map((section) => section.id));
    const configuredDefault = projectConfig?.guides?.[0]?.defaultOpenIds?.find((id) =>
      sectionIds.has(id)
    );
    return configuredDefault || guideSections[0]?.id || null;
  }, [guideSections, projectConfig]);

  const guideStateInitKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!guideSections.length) return;
    if (guideStateInitKeyRef.current === guideActiveChapterStorageKey) return;

    let nextActiveChapterId = guideDefaultChapterId;
    try {
      const savedActiveChapter = localStorage.getItem(guideActiveChapterStorageKey);
      if (
        savedActiveChapter &&
        guideSections.some((section) => section.id === savedActiveChapter)
      ) {
        nextActiveChapterId = savedActiveChapter;
      }
    } catch {
      // ignore
    }

    setActiveChapterId(nextActiveChapterId);
    guideStateInitKeyRef.current = guideActiveChapterStorageKey;
  }, [guideActiveChapterStorageKey, guideDefaultChapterId, guideSections]);

  useEffect(() => {
    if (guideStateInitKeyRef.current !== guideActiveChapterStorageKey) return;
    try {
      if (activeChapterId) {
        localStorage.setItem(guideActiveChapterStorageKey, activeChapterId);
      } else {
        localStorage.removeItem(guideActiveChapterStorageKey);
      }
    } catch {
      // ignore
    }
  }, [activeChapterId, guideActiveChapterStorageKey]);

  // Open explicit file targets as soon as they are requested.
  // Tree readiness is useful for directory expansion/highlighting, but should
  // not block the editor from opening and fetching a file.
  useEffect(() => {
    // Restore persisted tabs before opening a URL target so restoration cannot erase it.
    if (!tabsRestored) return;
    let repoInitialFile = initialFile;
    if (!repoInitialFile && typeof window !== 'undefined') {
      const urlTarget = resolveRepositoryNavigation(
        window.location.pathname,
        window.location.search.slice(1),
        window.location.hash
      );
      if (urlTarget && urlTarget.owner === owner && urlTarget.repo === repo && urlTarget.filePath) {
        repoInitialFile = {
          path: urlTarget.filePath,
          exactPath: true,
          scrollToLine: urlTarget.line,
          navigationNonce: Date.now(),
        };
      }
    }
    if (!repoInitialFile) return;
    const isDirectoryTarget =
      typeof repoInitialFile === 'object' &&
      !Array.isArray(repoInitialFile) &&
      repoInitialFile.kind === 'directory';
    if (isDirectoryTarget) {
      const directoryTarget = repoInitialFile as Extract<InitialFileTarget, { kind: 'directory' }>;
      const key = `directory:${directoryTarget.path}|||${directoryTarget.navigationNonce || ''}`;
      if (key === lastOpenedInitialFileRef.current) return;
      lastOpenedInitialFileRef.current = key;
      setTimeout(() => {
        setDirectoryExpandRequest({ path: directoryTarget.path, id: Date.now() });
      }, 0);
      return;
    }

    if (
      typeof repoInitialFile === 'object' &&
      !Array.isArray(repoInitialFile) &&
      (!('path' in repoInitialFile) || repoInitialFile.kind === 'directory')
    ) {
      return;
    }

    const paths = Array.isArray(repoInitialFile)
      ? repoInitialFile
      : typeof repoInitialFile === 'string'
        ? [repoInitialFile]
        : [repoInitialFile.path];
    const key =
      typeof repoInitialFile === 'string' || Array.isArray(repoInitialFile)
        ? paths.join('|||')
        : `${repoInitialFile.path}|||${repoInitialFile.exactPath || false}|||${repoInitialFile.searchPattern || ''}|||${repoInitialFile.scrollToLine || ''}|||${repoInitialFile.searchScope?.join(':::') || ''}|||${repoInitialFile.navigationNonce || ''}`;
    if (key === lastOpenedInitialFileRef.current) return;
    debugLog('[explorar:open-file] initial-file-trigger', {
      key,
      initialFile,
      isTreeStructureReady,
    });
    lastOpenedInitialFileRef.current = key;
    // Defer to avoid synchronous setState-in-effect warning.
    // Open header first so the primary (.c) ends up as the active tab.
    setTimeout(() => {
      setMobileView('editor');
      void (async () => {
        for (let i = 0; i < paths.length - 1; i++) {
          await openFileInTab(paths[i]);
        }

        if (typeof repoInitialFile === 'string' || Array.isArray(repoInitialFile)) {
          await openFileInTab(paths[paths.length - 1]);
        } else {
          await openFileInTab(
            repoInitialFile.path,
            repoInitialFile.searchPattern,
            repoInitialFile.scrollToLine,
            repoInitialFile.searchScope,
            undefined,
            { exactPath: repoInitialFile.exactPath }
          );
        }
      })();
    }, 0);
  }, [initialFile, tabsRestored, isTreeStructureReady, openFileInTab, owner, repo]);

  const handleExplorerFileSelect = useCallback(
    (filePath: string) => {
      handleOpenFileFromExplorer(filePath);
      if (isMobile) setMobileView('editor');
    },
    [handleOpenFileFromExplorer, isMobile]
  );

  const listDirectoryFromAndroidSource = useCallback(
    async (path: string) => (androidSource ? directoryFromTree(androidSource.tree(), path) : []),
    [androidSource]
  );
  const listDirectoryFromAndroidManifest = useCallback(
    async (path: string) =>
      androidSource ? directoryFromTree(androidSource.metadata.manifestTree, path) : [],
    [androidSource]
  );

  const sharedFileTreeProps = {
    onFileSelect: handleExplorerFileSelect,
    selectedFile,
    titleLabel: repoLabel,
    expandDirectoryRequest: directoryExpandRequest,
    searchQuery: workspaceSearchQuery,
    onSearchQueryChange: changeSearchQuery,
    searchResults: activeReferenceSearch?.results ?? workspaceSearchResults,
    referenceSymbol: activeReferenceSearch?.symbolName,
    symbolSearchKind: activeReferenceSearch?.kind,
    selectedSearchResultKey: activeReferenceSearch?.selectedResultKey,
    onExitReferenceSearch: clearReferenceSearch,
    isSearchLoading: activeReferenceSearch?.isLoading ?? workspaceSearchLoading,
    isSearchIndexLoading: !activeReferenceSearch && workspaceSearchIndexLoading,
    isSearchIndexReady:
      (!!workspaceSearchIndex || !!androidSource || !!structuralSearch) &&
      !workspaceSearchIndexLoading &&
      !workspaceSearchIndexError,
    searchIndexProgress: workspaceSearchIndexProgress,
    searchIndexCached: workspaceSearchIndexCached,
    searchError: activeReferenceSearch ? activeReferenceSearch.error : workspaceSearchError,
    searchHasMore: !activeReferenceSearch && workspaceSearchHasMore,
    searchScopeLabel: repoLabel ? `${repoLabel}@${selectedVersion}` : selectedVersion,
    searchScopeFileCount: workspaceSearchIndex?.fileCount ?? workspaceFilePaths.length,
    onSearchResultSelect: (result: WorkspaceSearchResult) => {
      if (activeReferenceSearch) {
        setReferenceSearch((current) =>
          current ? { ...current, selectedResultKey: result.key } : null
        );
      }
      handleOpenFileFromExplorer(
        result.file,
        activeReferenceSearch ? undefined : workspaceSearchQuery,
        result.line
      );
      if (isMobile) setMobileView('editor');
    },
    onDirectoryExpand: (path: string) => setSelectedFile(path),
  };

  // Repository error
  if (setupError || repoError) {
    return (
      <div className={`vscode-container vscode-theme-${workspaceTheme}`} role="alert">
        <section style={{ padding: 24 }}>
          <h2>Unable to load repository</h2>
          <p>{setupError || repoError}</p>
          <button type="button" onClick={() => window.location.reload()}>
            Retry
          </button>
        </section>
      </div>
    );
  }

  return (
    <div
      className={`vscode-container vscode-theme-${workspaceTheme}`}
      style={{ position: 'relative' }}
    >
      <div style={{ display: 'flex', flex: 1, minHeight: 0, height: '100%', overflow: 'hidden' }}>
        {layoutMode !== 'viewer' && layoutMode !== 'semantic' && (
          <div
            className={`vscode-sidebar ${isSidebarOpen && (isMobile ? mobileView === 'explorer' : true) ? 'mobile-open' : ''} ${isMobile && mobileView !== 'explorer' ? 'mobile-hidden' : ''}`}
            suppressHydrationWarning
            style={{
              width: leftPaneWidth ?? sidebarWidth,
              minWidth: leftPaneWidth ?? 200,
              maxWidth: leftPaneWidth ?? '40vw',
              flex: '0 0 auto',
            }}
          >
            {isMobile && (
              <div
                style={{
                  padding: '12px',
                  borderBottom: '1px solid var(--vscode-border)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <h3 style={{ margin: 0, fontSize: '14px', fontWeight: '600' }}>Explorer</h3>
                <button
                  onClick={() => setMobileView('editor')}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--vscode-text-primary)',
                    cursor: 'pointer',
                    padding: '4px 8px',
                    fontSize: '18px',
                  }}
                  aria-label="Close explorer"
                >
                  ✕
                </button>
              </div>
            )}
            <div
              className="vscode-sidebar-content"
              style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}
            >
              {resolvedSetupKey !== setupKey ? (
                <div className="vscode-loading" role="status" aria-label="Loading repository">
                  <div className="vscode-spinner" aria-hidden="true" />
                </div>
              ) : androidSource ? (
                <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      flex: '1 1 0',
                      minHeight: 0,
                      borderBottom: '1px solid var(--vscode-border)',
                    }}
                  >
                    <div
                      style={{
                        flexShrink: 0,
                        padding: '6px 10px',
                        borderBottom: '1px solid var(--vscode-border)',
                        color: 'var(--vscode-text-secondary)',
                        fontSize: 11,
                        fontWeight: 600,
                        letterSpacing: '0.04em',
                        textTransform: 'uppercase',
                      }}
                    >
                      Source explorer
                    </div>
                    <FileTree
                      {...sharedFileTreeProps}
                      key={`source-tree-${repoLabel}-${selectedVersion}-${fileSourceMode}-${androidSource.metadata.snapshot}`}
                      listDirectory={listDirectoryFromAndroidSource}
                      showSearch={layoutMode === 'search'}
                    />
                  </div>
                  {layoutMode !== 'search' && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        flex: '1 1 0',
                        minHeight: 0,
                      }}
                    >
                      <div
                        style={{
                          flexShrink: 0,
                          padding: '6px 10px',
                          borderBottom: '1px solid var(--vscode-border)',
                          color: 'var(--vscode-text-secondary)',
                          fontSize: 11,
                          fontWeight: 600,
                          letterSpacing: '0.04em',
                          textTransform: 'uppercase',
                        }}
                      >
                        Manifest explorer
                      </div>
                      <FileTree
                        {...sharedFileTreeProps}
                        key={`manifest-tree-${repoLabel}-${selectedVersion}-${fileSourceMode}-${androidSource.metadata.snapshot}`}
                        listDirectory={listDirectoryFromAndroidManifest}
                        showSearch={false}
                        expandDirectoryRequest={null}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <FileTree
                  {...sharedFileTreeProps}
                  key={`tree-${repoLabel}-${selectedVersion}-${fileSourceMode}`}
                  listDirectory={listDirectoryFromSelectedSource}
                  showSearch={layoutMode === 'search'}
                />
              )}
              {androidConfigured && (
                <section className="android-workspace-controls" aria-label="Android workspace">
                  {androidSource ? (
                    <>
                      {androidSource &&
                        renderedActiveTab &&
                        (() => {
                          const file = resolveAndroidAlias(
                            androidSource.metadata,
                            renderedActiveTab.path
                          );
                          const project = androidProjectForPath(androidSource.metadata, file);
                          return project ? (
                            <div className="android-file-provenance">
                              {project.path} · {project.commit.slice(0, 12)} ·{' '}
                              <a
                                href={androidUpstreamUrl(
                                  project,
                                  file,
                                  renderedActiveTab.scrollToLine
                                )}
                                target="_blank"
                                rel="noreferrer"
                              >
                                Upstream source
                              </a>
                            </div>
                          ) : (
                            <div className="android-file-provenance">
                              Manifest · {androidSource.metadata.manifestCommit.slice(0, 12)}
                            </div>
                          );
                        })()}
                      {layoutMode === 'search' && (
                        <label>
                          Project
                          <select
                            aria-label="Search Android project"
                            value={androidProject}
                            onChange={(event) => {
                              setAndroidProject(event.target.value);
                              setReferenceSearch(null);
                            }}
                          >
                            <option value="">All files</option>
                            {androidSource.metadata.projects.map((project) => (
                              <option key={project.path} value={project.path}>
                                {project.path}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </>
                  ) : (
                    <p role="status">
                      {resolvedSetupKey !== setupKey
                        ? 'Loading core source snapshot…'
                        : 'Core source snapshot is not available. Showing the manifest repository.'}
                    </p>
                  )}
                </section>
              )}
            </div>
          </div>
        )}

        {layoutMode !== 'viewer' && layoutMode !== 'semantic' && (
          <>
            <div
              className="resize-handle"
              onMouseDown={
                leftPaneWidth === undefined ? () => handleMouseDown('sidebar') : undefined
              }
              suppressHydrationWarning
              style={{
                width: '4px',
                backgroundColor:
                  isResizing === 'sidebar'
                    ? 'var(--repo-accent, var(--vscode-text-accent))'
                    : 'transparent',
                cursor: 'col-resize',
              }}
            />
          </>
        )}

        {layoutMode === 'semantic' ? (
          <div
            className="vscode-editor-container"
            style={{ flex: 1, minWidth: 0, display: 'flex' }}
          >
            <SemanticGraphTab
              isActive={layoutMode === 'semantic'}
              codeIndex={workspaceSearchIndex}
              indexLoading={workspaceSearchIndexLoading}
              indexReady={!!workspaceSearchIndex}
              indexError={workspaceSearchIndexError}
              indexProgress={workspaceSearchIndexProgress}
              indexCached={workspaceSearchIndexCached}
              repoLabel={repoLabel}
              onOpenFile={openFileInTab}
            />
          </div>
        ) : (
          <div
            className={`vscode-editor-container ${isMobile && mobileView !== 'editor' ? 'mobile-hidden' : ''}`}
            style={{ flex: 1, minWidth: '300px', display: 'flex', flexDirection: 'column' }}
          >
            {renderedTabs.length > 0 && (
              <TabBar
                tabs={renderedTabs}
                activeTabId={renderedActiveTabId}
                onTabSelect={onTabSelect}
                onTabClose={onTabClose}
                onCloseAllTabs={onCloseAllTabs}
                onMarkdownPreviewToggle={toggleMarkdownPreview}
              />
            )}
            {renderedActiveTab ? (
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <CodeEditorContainer
                  key={fileSourceMode}
                  filePath={renderedActiveTab.path}
                  onContentLoad={onEditorContentLoad}
                  onOpenFile={openFileInTab}
                  fetchFile={fetchFileFromSelectedSource}
                  workspaceFilePaths={workspaceFilePaths}
                  workspaceId={workspaceId}
                  codeIndex={workspaceSearchIndex}
                  structuralSearch={structuralSearch}
                  androidSource={androidSource}
                  markdownViewMode={renderedActiveTab.viewMode}
                  onToggleMarkdownPreview={toggleMarkdownPreview}
                  scrollToLine={renderedActiveTab.scrollToLine}
                  searchPattern={renderedActiveTab.searchPattern}
                  navigationNonce={renderedActiveTab.navigationNonce}
                  editorTheme={editorTheme}
                  onReferenceSearch={handleReferenceSearch}
                />
              </div>
            ) : (
              <div className="vscode-empty-state">
                <div className="workspace-mobile-empty">
                  <h2>Choose where to explore</h2>
                  <p>
                    Browse this repository, open the guide, or follow a relationship in your
                    exploration graph.
                  </p>
                  <button type="button" onClick={() => setMobileView('explorer')}>
                    Browse files
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {!hideGuidePanel && (
          <div
            className="resize-handle"
            onMouseDown={() => handleMouseDown('rightPanel')}
            suppressHydrationWarning
            style={{
              width: '4px',
              backgroundColor:
                isResizing === 'rightPanel'
                  ? 'var(--repo-accent, var(--vscode-text-accent))'
                  : 'transparent',
              cursor: 'col-resize',
              borderLeft: '1px solid var(--vscode-border)',
            }}
          />
        )}

        {!hideGuidePanel && (
          <div
            className={`vscode-panel ${isRightPanelOpen && (isMobile ? mobileView === 'guide' : true) ? 'mobile-open' : ''} ${isMobile && mobileView !== 'guide' ? 'mobile-hidden' : ''}`}
            suppressHydrationWarning
            style={{
              width: `${rightPanelWidth}px`,
              minWidth: '200px',
              maxWidth: '40vw',
              height: '100%',
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              flexShrink: 0,
            }}
          >
            {isMobile && (
              <div
                style={{
                  padding: '12px',
                  borderBottom: '1px solid var(--vscode-border)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <button
                  onClick={() => setMobileView('editor')}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--vscode-text-primary)',
                    cursor: 'pointer',
                    padding: '4px 8px',
                    fontSize: '18px',
                  }}
                  aria-label="Close panel"
                >
                  ✕
                </button>
              </div>
            )}
            <div
              style={{
                flex: '1 1 0%',
                minHeight: 0,
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
              }}
            >
              <RepositoryRightPanel>
                <GuidePanel
                  key={`guide-${guideStorageScope}`}
                  sections={guideSections}
                  activeChapterId={activeChapterId}
                  onActiveChapterChange={setActiveChapterId}
                />
              </RepositoryRightPanel>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
