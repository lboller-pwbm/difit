import { useCallback, useEffect, useRef, useState } from 'react';

import { type DiffResponse } from '../../types/diff';
import { getFileElementId } from '../utils/domUtils';

const INITIAL_RENDERED_FILE_COUNT = 4;
const LAZY_RENDER_ROOT_MARGIN = '900px 0px';
// Extra files mounted on each side of the band that is actually intersecting
// the viewport, so scrolling has a little runway before it hits a placeholder.
const WINDOW_PAD = 2;
// Hard ceiling on how many files are mounted at once. This is what keeps the
// DOM (and mobile-Safari memory) bounded no matter how large the diff is.
const MAX_RENDERED = 28;
const SIDEBAR_SCROLL_MAX_ATTEMPTS = 60;
const SIDEBAR_SCROLL_CORRECTION_DELAY_MS = 180;

interface UseLazyDiffRenderingOptions {
  diffData: DiffResponse | null;
  diffScrollContainerRef: React.RefObject<HTMLElement | null>;
  setDiffData: React.Dispatch<React.SetStateAction<DiffResponse | null>>;
}

interface UseLazyDiffRenderingReturn {
  renderedFilePaths: Set<string>;
  ensureFileRendered: (filePath: string) => void;
  ensureFilesRenderedUpTo: (filePath: string) => void;
  registerLazyFileContainer: (filePath: string, node: HTMLDivElement | null) => void;
  scrollFileIntoDiffContainer: (filePath: string) => void;
  getRenderedHeight: (filePath: string) => number | undefined;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function useLazyDiffRendering({
  diffData,
  diffScrollContainerRef,
  setDiffData,
}: UseLazyDiffRenderingOptions): UseLazyDiffRenderingReturn {
  const [renderedFilePaths, setRenderedFilePaths] = useState<Set<string>>(new Set());
  const renderedFilePathsRef = useRef<Set<string>>(new Set());
  const lazyFileObserverRef = useRef<IntersectionObserver | null>(null);
  const lazyFileNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const generatedStatusCheckedRef = useRef<Set<string>>(new Set());
  const renderedRevisionKeyRef = useRef<string | null>(null);
  const scrollRequestIdRef = useRef(0);
  // Index of every file path, plus the set of file indices currently intersecting
  // the viewport (within the observer's root margin), and a one-shot "pin" set
  // for files we were explicitly asked to render (e.g. jump-to-file).
  const pathIndexRef = useRef<Map<string, number>>(new Map());
  const intersectingIdxRef = useRef<Set<number>>(new Set());
  const pinnedIdxRef = useRef<Set<number>>(new Set());
  // Last measured height of each file while it was mounted, so the placeholder
  // left behind on eviction reserves the same space and scrolling doesn't jump.
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());

  const applyRenderedSet = useCallback((next: Set<string>) => {
    if (setsEqual(next, renderedFilePathsRef.current)) return;
    // Record heights of files about to leave the window before React unmounts them.
    for (const path of renderedFilePathsRef.current) {
      if (!next.has(path)) {
        const node = lazyFileNodesRef.current.get(path);
        if (node && node.offsetHeight > 0) {
          measuredHeightsRef.current.set(path, node.offsetHeight);
        }
      }
    }
    renderedFilePathsRef.current = next;
    setRenderedFilePaths(next);
  }, []);

  // Recompute the mounted window from the currently-intersecting band, clamped
  // to MAX_RENDERED. Pinned files (explicit jumps) are always included.
  const recomputeWindow = useCallback(() => {
    const files = diffData?.files;
    if (!files || files.length === 0) return;

    const intersecting = intersectingIdxRef.current;
    const pinned = pinnedIdxRef.current;

    let lo: number;
    let hi: number;
    if (intersecting.size === 0) {
      // Nothing reported intersecting yet (initial paint) — keep the head.
      lo = 0;
      hi = Math.min(files.length - 1, INITIAL_RENDERED_FILE_COUNT - 1);
    } else {
      lo = Math.min(...intersecting) - WINDOW_PAD;
      hi = Math.max(...intersecting) + WINDOW_PAD;
    }
    lo = Math.max(0, lo);
    hi = Math.min(files.length - 1, hi);
    if (hi - lo + 1 > MAX_RENDERED) {
      // Keep the window centred on the visible band.
      hi = Math.min(files.length - 1, lo + MAX_RENDERED - 1);
    }

    const next = new Set<string>();
    for (let i = lo; i <= hi; i++) {
      const path = files[i]?.path;
      if (path) next.add(path);
    }
    for (const idx of pinned) {
      const path = files[idx]?.path;
      if (path) next.add(path);
    }

    applyRenderedSet(next);
  }, [applyRenderedSet, diffData]);

  useEffect(() => {
    if (!diffData) {
      const empty = new Set<string>();
      renderedFilePathsRef.current = empty;
      setRenderedFilePaths(empty);
      generatedStatusCheckedRef.current.clear();
      renderedRevisionKeyRef.current = null;
      pathIndexRef.current = new Map();
      intersectingIdxRef.current = new Set();
      pinnedIdxRef.current = new Set();
      measuredHeightsRef.current = new Map();
      return;
    }

    const revisionKey = `${diffData.requestedBaseCommitish ?? ''}:${diffData.requestedTargetCommitish ?? ''}:${diffData.requestedBaseMode ?? 'direct'}`;
    if (renderedRevisionKeyRef.current === revisionKey) {
      // Same revision (e.g. a per-file content patch) — keep the window/state.
      return;
    }
    renderedRevisionKeyRef.current = revisionKey;

    const index = new Map<string, number>();
    diffData.files.forEach((file, i) => index.set(file.path, i));
    pathIndexRef.current = index;
    intersectingIdxRef.current = new Set();
    pinnedIdxRef.current = new Set();
    measuredHeightsRef.current = new Map();

    const initialPaths = diffData.files
      .slice(0, INITIAL_RENDERED_FILE_COUNT)
      .map((file) => file.path);
    const nextPaths = new Set(initialPaths);
    renderedFilePathsRef.current = nextPaths;
    setRenderedFilePaths(nextPaths);
    generatedStatusCheckedRef.current.clear();
  }, [diffData]);

  const ensureFileRendered = useCallback((filePath: string) => {
    const idx = pathIndexRef.current.get(filePath);
    if (idx !== undefined) {
      pinnedIdxRef.current.add(idx);
    }
    setRenderedFilePaths((prev) => {
      if (prev.has(filePath)) return prev;
      const next = new Set(prev);
      next.add(filePath);
      renderedFilePathsRef.current = next;
      return next;
    });
  }, []);

  const registerLazyFileContainer = useCallback((filePath: string, node: HTMLDivElement | null) => {
    const observer = lazyFileObserverRef.current;
    const previousNode = lazyFileNodesRef.current.get(filePath);
    if (previousNode && observer) {
      observer.unobserve(previousNode);
    }

    if (!node) {
      lazyFileNodesRef.current.delete(filePath);
      return;
    }

    lazyFileNodesRef.current.set(filePath, node);
    // Observe every container (rendered or placeholder) so we learn when each
    // one enters and leaves the viewport band.
    if (observer) {
      observer.observe(node);
    }
  }, []);

  useEffect(() => {
    if (lazyFileObserverRef.current) {
      lazyFileObserverRef.current.disconnect();
    }

    if (!diffData) {
      lazyFileObserverRef.current = null;
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const path = (entry.target as HTMLElement).dataset.filePath;
          if (!path) return;
          const idx = pathIndexRef.current.get(path);
          if (idx === undefined) return;
          if (entry.isIntersecting) {
            intersectingIdxRef.current.add(idx);
            // Once a file has genuinely entered the viewport, drop any one-shot
            // pin so it can later be evicted normally.
            pinnedIdxRef.current.delete(idx);
          } else {
            intersectingIdxRef.current.delete(idx);
          }
        });
        recomputeWindow();
      },
      {
        root: diffScrollContainerRef.current,
        rootMargin: LAZY_RENDER_ROOT_MARGIN,
      },
    );

    lazyFileObserverRef.current = observer;
    lazyFileNodesRef.current.forEach((node) => {
      observer.observe(node);
    });

    return () => {
      observer.disconnect();
      lazyFileObserverRef.current = null;
    };
  }, [diffData, diffScrollContainerRef, recomputeWindow]);

  const ensureFilesRenderedUpTo = useCallback(
    (filePath: string) => {
      // With estimated placeholder heights the scroll position is already
      // roughly correct, so we only need to mount the target itself rather than
      // every file above it (which would defeat the windowing).
      ensureFileRendered(filePath);
    },
    [ensureFileRendered],
  );

  const scrollFileIntoDiffContainer = useCallback(
    (filePath: string) => {
      ensureFileRendered(filePath);

      const requestId = scrollRequestIdRef.current + 1;
      scrollRequestIdRef.current = requestId;

      const scrollToFile = () => {
        const scrollContainer = diffScrollContainerRef.current;
        const target = document.getElementById(getFileElementId(filePath));
        if (!scrollContainer || !target) {
          return false;
        }

        const containerRect = scrollContainer.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const targetScrollTop = scrollContainer.scrollTop + (targetRect.top - containerRect.top);

        scrollContainer.scrollTo({
          top: Math.max(0, targetScrollTop),
        });
        return true;
      };

      let attempts = 0;
      const attemptScroll = () => {
        requestAnimationFrame(() => {
          if (scrollRequestIdRef.current !== requestId) {
            return;
          }

          if (!scrollToFile()) {
            if (attempts < SIDEBAR_SCROLL_MAX_ATTEMPTS) {
              attempts++;
              attemptScroll();
            }
            return;
          }

          // The target (and its neighbours) render as they intersect; re-align
          // once content has settled so the heading lands at the top.
          window.setTimeout(() => {
            if (scrollRequestIdRef.current !== requestId) {
              return;
            }
            scrollToFile();
          }, SIDEBAR_SCROLL_CORRECTION_DELAY_MS);
        });
      };
      attemptScroll();
    },
    [diffScrollContainerRef, ensureFileRendered],
  );

  const getRenderedHeight = useCallback((filePath: string): number | undefined => {
    return measuredHeightsRef.current.get(filePath);
  }, []);

  useEffect(() => {
    if (!diffData || diffData.targetCommitish === 'stdin') return;

    const ref = diffData.targetCommitish || 'HEAD';
    const generatedStatusRevisionKey = `${diffData.requestedBaseCommitish ?? ''}...${diffData.requestedTargetCommitish ?? ''}:${diffData.requestedBaseMode ?? 'direct'}`;

    diffData.files.forEach((file) => {
      if (
        !renderedFilePaths.has(file.path) ||
        file.isGenerated !== false ||
        file.status === 'deleted'
      ) {
        return;
      }

      const cacheKey = `${generatedStatusRevisionKey}:${ref}:${file.path}`;
      if (generatedStatusCheckedRef.current.has(cacheKey)) {
        return;
      }
      generatedStatusCheckedRef.current.add(cacheKey);

      const encodedPath = encodeURIComponent(file.path);
      fetch(`/api/generated-status/${encodedPath}?ref=${encodeURIComponent(ref)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((payload: { isGenerated?: unknown } | null) => {
          if (!payload || payload.isGenerated !== true) return;

          setDiffData((prev) => {
            if (!prev) return prev;
            if (
              prev.requestedBaseCommitish !== diffData.requestedBaseCommitish ||
              prev.requestedTargetCommitish !== diffData.requestedTargetCommitish ||
              prev.requestedBaseMode !== diffData.requestedBaseMode
            ) {
              return prev;
            }

            let changed = false;
            const nextFiles = prev.files.map((candidate) => {
              if (candidate.path !== file.path || candidate.isGenerated) {
                return candidate;
              }
              changed = true;
              return { ...candidate, isGenerated: true };
            });

            return changed ? { ...prev, files: nextFiles } : prev;
          });
        })
        .catch(() => {
          // Ignore generated status fetch failures and keep fast path.
        });
    });
  }, [diffData, renderedFilePaths, setDiffData]);

  return {
    renderedFilePaths,
    ensureFileRendered,
    ensureFilesRenderedUpTo,
    registerLazyFileContainer,
    scrollFileIntoDiffContainer,
    getRenderedHeight,
  };
}
