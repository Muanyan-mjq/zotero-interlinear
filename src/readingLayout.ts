import { logError } from "./utils/log";
import { captureScrollAnchor, restoreScrollAnchor } from "./readerScrollAnchor";
import type { ScrollAnchor } from "./readerScrollAnchor";
import {
  getSDTViewPageIndex,
  isPaginatedSDTDocument,
  navigateSDTViewToPage,
  refreshSDTView,
} from "./zoteroCompat";

interface LayoutObserver {
  refresh: () => void;
  dispose: () => void;
}

const layouts = new WeakMap<Document, LayoutObserver>();
const activeLayouts = new Set<LayoutObserver>();

/**
 * Translating a long document inserts a block per paragraph. Every insertion
 * invalidates Zotero's page flow and annotation geometry, so refreshing once
 * per mutation makes the reader reflow continuously — which shows up as the
 * scrollbar or page indicator jumping while a run is in progress. Coalesce
 * those refreshes instead.
 */
const MERGE_MS = 150;
/** Do not reflow under a moving scrollbar; wait until it settles. */
const SCROLL_QUIET_MS = 200;

interface PositionSnapshot {
  /** Paginated layout: page to return to. */
  page: number | null;
  /** Continuous layout: paragraph at the viewport top. */
  anchor: ScrollAnchor | null;
}

/** Keep Zotero's native annotation ranges/geometry in sync with inserted text. */
export function observeReadingLayout(view: any, doc: Document): void {
  if (layouts.has(doc)) return;
  const root = doc.querySelector("#sdt-content");
  const win = doc.defaultView as any;
  if (!root || !win) return;

  let disposed = false;
  let timer: any = null;
  let lastRunAt = 0;
  // `-Infinity` so the first observation refreshes without waiting for a
  // scroll-quiet window that never happened.
  let lastScrollAt = -Infinity;

  const snapshotPosition = (): PositionSnapshot => {
    if (isPaginatedSDTDocument(doc)) {
      return { page: getSDTViewPageIndex(view), anchor: null };
    }
    return { page: null, anchor: captureScrollAnchor(doc) };
  };

  const restorePosition = (snapshot: PositionSnapshot): void => {
    if (snapshot.page !== null) {
      const after = getSDTViewPageIndex(view);
      if (after === null || after === snapshot.page) return;
      navigateSDTViewToPage(view, snapshot.page);
      return;
    }
    restoreScrollAnchor(doc, snapshot.anchor);
  };

  const run = () => {
    if (disposed) return;
    try {
      if (view?._destroyed || !root.isConnected) return;
      lastRunAt = Date.now();
      const snapshot = snapshotPosition();
      // This is the same path Zotero uses after a reading-mode resize. It
      // invalidates both annotation range and page-rectangle caches, then
      // synchronously redraws highlights and repositions their popups.
      if (!refreshSDTView(view)) {
        win.dispatchEvent(new (win as any).Event("resize"));
      }
      restorePosition(snapshot);
    } catch (error) {
      logError(error as Error);
    }
  };

  const schedule = () => {
    if (disposed) return;
    const now = Date.now();
    const notBefore = Math.max(lastRunAt + MERGE_MS, lastScrollAt + SCROLL_QUIET_MS);
    if (now >= notBefore) {
      run();
      return;
    }
    if (timer !== null) return;
    timer = win.setTimeout(() => {
      timer = null;
      schedule();
    }, Math.max(16, notBefore - now));
  };

  const onScroll = () => {
    lastScrollAt = Date.now();
  };

  // Observe only the content, not Zotero's annotation overlay: observing the
  // overlay would trigger another refresh every time highlights are rendered.
  // Use a privileged DOM constructor. The SDT window is an unwrapped content
  // window; its WebIDL option conversion cannot read a plugin-owned dictionary.
  const observerWindow = Zotero.getMainWindow() as any;
  const mutations = new observerWindow.MutationObserver(schedule) as MutationObserver;
  mutations.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["style", "class", "hidden"],
  });
  root.addEventListener("load", schedule, true);
  doc.fonts?.addEventListener("loadingdone", schedule);
  doc.addEventListener("scroll", onScroll, true);

  const observer: LayoutObserver = {
    refresh() {
      if (disposed) return;
      lastRunAt = Date.now();
      if (timer !== null) {
        win.clearTimeout(timer);
        timer = null;
      }
      run();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      layouts.delete(doc);
      activeLayouts.delete(observer);
      try {
        mutations.disconnect();
        if (timer !== null) {
          win.clearTimeout(timer);
          timer = null;
        }
        doc.removeEventListener("scroll", onScroll, true);
        root.removeEventListener("load", schedule, true);
        doc.fonts?.removeEventListener("loadingdone", schedule);
        win.removeEventListener("pagehide", observer.dispose);
      } catch (_) {
        // Zotero may already have destroyed this iframe during shutdown.
      }
    },
  };
  layouts.set(doc, observer);
  activeLayouts.add(observer);
  win.addEventListener("pagehide", observer.dispose);
  // Content can appear just before the SDT view finishes initialization.
  void Promise.resolve(view?.initializedPromise).then(schedule, (error) => {
    if (!disposed) logError(error as Error);
  });
  schedule();
}

/** Ask Zotero to recompute highlight rectangles after a pure CSS layout change. */
export function refreshReadingLayout(doc: Document): void {
  layouts.get(doc)?.refresh();
}

/** Call after removing translations so the original layout is drawn once. */
export function cleanupReadingLayout(doc: Document): void {
  const observer = layouts.get(doc);
  if (!observer) return;
  observer.refresh();
  observer.dispose();
}

export function cleanupAllReadingLayouts(): void {
  for (const observer of activeLayouts) observer.dispose();
}
