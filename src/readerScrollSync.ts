// SPDX-License-Identifier: AGPL-3.0-or-later
// Interlinear — keep two split Reading Mode panes on the same paragraph.

const TRANSLATION_CLASS = "interlinear-translation";

const SOURCE_SELECTOR = [
  "p[data-ref-path]",
  "h1[data-ref-path]",
  "h2[data-ref-path]",
  "h3[data-ref-path]",
  "h4[data-ref-path]",
  "h5[data-ref-path]",
  "h6[data-ref-path]",
  "li[data-ref-path]",
  "figure.sdt-source-crop[data-ref-path]",
  "figcaption[data-ref-path]",
  "aside.sdt-note[data-ref-path]",
].join(",");

export interface ScrollSyncAnchor {
  refPath: string;
  top: number;
  height: number;
}

export interface ScrollAnchorPick {
  refPath: string;
  progress: number;
}

export interface ScrollSyncHandle {
  start(): void;
  stop(): void;
  dispose(): void;
  resync(from?: Document): void;
}

export interface ScrollSyncOptions {
  suppressionMs?: number;
  /** Only the dedicated source/translation split shares a physical layout. */
  alignParagraphs?: boolean;
}

/**
 * Pick the anchor that crosses the viewport top: the first block still
 * visible. `progress` is how far the viewport top sits inside that block.
 */
export function pickScrollAnchor(
  anchors: readonly ScrollSyncAnchor[],
): ScrollAnchorPick | null {
  for (const anchor of anchors) {
    if (anchor.height <= 0) continue;
    if (anchor.top + anchor.height <= 0) continue;
    const progress = Math.min(1, Math.max(0, -anchor.top / anchor.height));
    return { refPath: anchor.refPath, progress };
  }
  return null;
}

/** Scroll position in the peer that reproduces `progress` inside `target`. */
export function targetScrollTop(
  scrollTop: number,
  target: { top: number; height: number },
  progress: number,
): number {
  if (target.height <= 0) return Math.max(0, scrollTop);
  return Math.max(0, scrollTop + target.top + progress * target.height);
}

/**
 * Index of the block whose top is nearest the viewport top, ignoring blocks
 * that are entirely above it. Used when the peer lacks the exact paragraph of
 * the source pane: anchoring on the nearest block keeps both panes close,
 * while picking the last visible block would jump to the bottom of the pane.
 */
export function pickNearestBlockIndex(
  blocks: readonly { top: number; height: number }[],
): number {
  let best = -1;
  let bestDistance = Infinity;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || !(block.height > 0)) continue;
    if (block.top + block.height <= 0) continue;
    const distance = Math.abs(block.top);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

interface AnchorEntry {
  source?: HTMLElement;
  block?: HTMLElement;
}

interface DocState {
  doc: Document;
  entries: Map<string, AnchorEntry>;
  order: string[];
  onScroll: (() => void) | null;
  frame: number;
}

function getWindow(doc: Document): any {
  try {
    return doc.defaultView;
  } catch (_) {
    return null;
  }
}

function isPaginatedDocument(doc: Document): boolean {
  try {
    return Boolean(doc.body?.classList.contains("flow-mode-paginated"));
  } catch (_) {
    return false;
  }
}

function getScrollTop(doc: Document): number {
  const win = getWindow(doc);
  const host = doc.scrollingElement as HTMLElement | null;
  const value = Number(win?.scrollY ?? host?.scrollTop ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function setScrollTop(doc: Document, value: number): void {
  const win = getWindow(doc);
  try {
    win?.scrollTo?.(0, value);
  } catch (_) {
    // Some Gecko documents expose scrollTop only.
  }
  const host = doc.scrollingElement as HTMLElement | null;
  if (host && Math.abs((host.scrollTop || 0) - value) > 1) {
    try {
      host.scrollTop = value;
    } catch (_) {
      // The pane may be tearing down.
    }
  }
}

function collectAnchors(doc: Document): {
  entries: Map<string, AnchorEntry>;
  order: string[];
} {
  const entries = new Map<string, AnchorEntry>();
  const order: string[] = [];
  const content = doc.querySelector("#sdt-content");
  if (!content) return { entries, order };

  const entryFor = (refPath: string): AnchorEntry => {
    let entry = entries.get(refPath);
    if (!entry) {
      entry = {};
      entries.set(refPath, entry);
      order.push(refPath);
    }
    return entry;
  };

  for (const node of Array.from(content.querySelectorAll(SOURCE_SELECTOR))) {
    const element = node as HTMLElement;
    const refPath = element.dataset.refPath;
    if (!refPath) continue;
    const figure = element.previousElementSibling;
    entryFor(refPath).source = figure?.classList.contains("interlinear-figure-labels")
      ? figure as HTMLElement
      : element;
  }
  for (const node of Array.from(content.querySelectorAll("[data-source-ref-path]"))) {
    const element = node as HTMLElement;
    const refPath = element.dataset.sourceRefPath;
    if (!refPath) continue;
    if (!element.classList.contains(TRANSLATION_CLASS)) continue;
    entryFor(refPath).block = element;
  }

  return { entries, order };
}

function visibleElement(entry: AnchorEntry | undefined): HTMLElement | null {
  if (!entry) return null;
  for (const element of [entry.source, entry.block]) {
    if (!element?.isConnected) continue;
    const rect = element.getBoundingClientRect();
    if (rect.height > 0 && rect.width > 0) return element;
  }
  return null;
}

interface SplitAlignment {
  offset: number;
  zoom: number;
  starts: { refPath: string; top: number }[];
  restore(): void;
}

/** DOM rectangles include CSS zoom, but min-height is set in unscaled pixels. */
function contentZoom(doc: Document): number {
  const root = doc.querySelector("#sdt-content");
  if (!root) return 1;
  const zoom = Number(root.currentCSSZoom ?? getWindow(doc)?.getComputedStyle(root).zoom);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * Match the distance between paragraph starts, including collapsed margins,
 * footnotes and intervening figures. Matching just the text heights lets a
 * few pixels of extra spacing accumulate at every paragraph.
 */
function alignSplitRows(left: DocState, right: DocState): SplitAlignment | undefined {
  for (const state of [left, right]) Object.assign(state, collectAnchors(state.doc));
  const rows: {
    refPath: string;
    left: HTMLElement;
    right: HTMLElement;
    leftRect: DOMRect;
    rightRect: DOMRect;
  }[] = [];
  for (const key of left.order) {
    const source = visibleElement(left.entries.get(key));
    const target = visibleElement(right.entries.get(key));
    if (!source || !target) continue;
    // Nested paragraphs in a note or list must not count the same gap twice.
    const previous = rows.at(-1);
    if (previous?.left.contains(source) || previous?.right.contains(target)) continue;
    rows.push({
      refPath: key,
      left: source,
      right: target,
      leftRect: source.getBoundingClientRect(),
      rightRect: target.getBoundingClientRect(),
    });
  }

  if (!rows.length) return;
  const leftZoom = contentZoom(left.doc);
  const rightZoom = contentZoom(right.doc);
  const offset =
    getScrollTop(right.doc) +
    rows[0].rightRect.top -
    (getScrollTop(left.doc) + rows[0].leftRect.top);

  // Read all geometry before writing styles. Computed height uses the element's
  // own box-sizing, so min-height also works for padded translation cards.
  const changes: { element: HTMLElement; height: number; value: string; priority: string }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const { left: source, right: target, leftRect, rightRect } = rows[i];
    const next = rows[i + 1];
    const delta =
      (next ? next.leftRect.top - leftRect.top : leftRect.height) -
      (next ? next.rightRect.top - rightRect.top : rightRect.height);
    if (Math.abs(delta) < 0.01) continue;
    const element = delta > 0 ? target : source;
    const win = getWindow(delta > 0 ? right.doc : left.doc);
    const height = Number.parseFloat(win?.getComputedStyle(element).height);
    if (!Number.isFinite(height)) continue;
    changes.push({
      element,
      height: height + Math.abs(delta) / (delta > 0 ? rightZoom : leftZoom),
      value: element.style.getPropertyValue("min-height"),
      priority: element.style.getPropertyPriority("min-height"),
    });
  }
  for (const { element, height } of changes) {
    element.style.setProperty("min-height", `${height}px`, "important");
  }
  // Keep document positions from the settled layout. By the time a resize or
  // mutation observer fires, an earlier paragraph may already have changed.
  const scrollY = getScrollTop(left.doc);
  const starts = rows.map((row) => ({
    refPath: row.refPath,
    top: row.left.getBoundingClientRect().top + scrollY,
  }));
  return {
    offset,
    zoom: leftZoom,
    starts,
    restore() {
      for (const { element, value, priority } of changes) {
        element.style.setProperty("min-height", value, priority);
      }
    },
  };
}

function measure(doc: Document): ScrollSyncAnchor[] {
  const { entries, order } = collectAnchors(doc);
  const anchors: ScrollSyncAnchor[] = [];
  for (const refPath of order) {
    const element = visibleElement(entries.get(refPath));
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    anchors.push({ refPath, top: rect.top, height: rect.height });
  }
  return anchors;
}

function findPeerElement(state: DocState, refPath: string): HTMLElement | null {
  let index = state.order.indexOf(refPath);
  if (index === -1 || !state.order.length) {
    // Mirrored blocks arrive over time; rebuild before giving up.
    const { entries, order } = collectAnchors(state.doc);
    state.entries = entries;
    state.order = order;
    index = order.indexOf(refPath);
  }
  if (index === -1) {
    // The peer may lack this exact paragraph (untranslated or filtered out);
    // anchor on the block nearest the viewport top instead of jumping to the
    // bottom of the pane.
    const elements = state.order.map((key) => visibleElement(state.entries.get(key)));
    const rects = elements.map((element) =>
      element ? element.getBoundingClientRect() : { top: 0, height: 0 },
    );
    const nearest = pickNearestBlockIndex(rects);
    return nearest === -1 ? null : elements[nearest];
  }
  for (let i = index; i >= 0; i -= 1) {
    const element = visibleElement(state.entries.get(state.order[i]));
    if (element) return element;
  }
  for (let i = index + 1; i < state.order.length; i += 1) {
    const element = visibleElement(state.entries.get(state.order[i]));
    if (element) return element;
  }
  return null;
}

export function createScrollSync(
  docs: Document[],
  options: ScrollSyncOptions = {},
): ScrollSyncHandle {
  const suppressionMs = options.suppressionMs ?? 80;
  const lastWrite = new WeakMap<Document, number>();
  const syncedTop = new WeakMap<Document, number>();
  const restoreAnchoring: (() => void)[] = [];
  const states: DocState[] = docs.map((doc) => ({
    doc,
    entries: new Map(),
    order: [],
    onScroll: null,
    frame: 0,
  }));
  let started = false;
  let alignment: SplitAlignment | undefined;
  let leader = states[0];

  const realign = (source: DocState) => {
    if (!options.alignParagraphs || states.length !== 2) return;
    // Shrinking a long paper can clamp scrollY before the zoom observer runs.
    const zoomChanged = alignment && alignment.zoom !== contentZoom(states[0].doc);
    const previousY =
      (zoomChanged ? syncedTop.get(source.doc) : undefined) ?? getScrollTop(source.doc);
    const relativeY = previousY - (source === states[0] ? 0 : alignment?.offset || 0);
    // Each pane rounds its own scroll position. When the user alternates
    // panes, both rounding errors can put the same row just below the top.
    const edgeTolerance = zoomChanged ? 2 : 0;
    let anchor: { refPath: string; top: number } | undefined;
    if (alignment && previousY > 0) {
      const limit = relativeY + edgeTolerance;
      for (const row of alignment.starts) {
        if (row.top > limit) break;
        anchor = row;
      }
    }
    alignment?.restore();
    alignment = undefined;
    if (
      states.some(
        ({ doc }) =>
          isPaginatedDocument(doc) ||
          doc.querySelector('#sdt-content[data-interlinear-hidden="true"]'),
      )
    )
      return;
    alignment = alignSplitRows(states[0], states[1]);
    if (!alignment) return;
    // Preserve the line at the viewport top, even when a diagram loads or a
    // translation above it shrinks. If the row disappeared, keep the old Y.
    let target = previousY;
    if (anchor) {
      const row = alignment.starts.find((entry) => entry.refPath === anchor.refPath);
      if (row) {
        const inside = relativeY - anchor.top;
        const position = Math.abs(inside) <= edgeTolerance ? 0 : inside;
        target = row.top + position + (source === states[0] ? 0 : alignment.offset);
      }
    }
    if (Math.abs(getScrollTop(source.doc) - target) > 0.5) setScrollTop(source.doc, target);
  };

  const syncTo = (peer: DocState, pick: ScrollAnchorPick): void => {
    // Rebuild when the ref is unknown: mirrored blocks arrive over time.
    if (!peer.order.length || !peer.entries.has(pick.refPath)) {
      const { entries, order } = collectAnchors(peer.doc);
      peer.entries = entries;
      peer.order = order;
    }
    const element = findPeerElement(peer, pick.refPath);
    if (!element) return;
    if (isPaginatedDocument(peer.doc)) {
      // Paginated layout scrolls in columns: `scrollTo` is a no-op on the body,
      // so drive the pane the same way Zotero's own page navigation does.
      lastWrite.set(peer.doc, Date.now());
      try {
        element.scrollIntoView({ behavior: "instant", block: "start" });
      } catch (_) {
        // A torn-down pane keeps its last position.
      }
      return;
    }
    const rect = element.getBoundingClientRect();
    const target = targetScrollTop(getScrollTop(peer.doc), rect, pick.progress);
    if (Math.abs(target - getScrollTop(peer.doc)) <= 1) return;
    lastWrite.set(peer.doc, Date.now());
    setScrollTop(peer.doc, target);
  };

  const syncFrom = (source: DocState): void => {
    leader = source;
    if (alignment) {
      // Keep the same pixel offset even inside the whitespace between blocks.
      // Fractional progress would pull the shorter paragraph ahead again.
      const forward = source === states[0];
      const peer = states[forward ? 1 : 0].doc;
      const top = getScrollTop(source.doc);
      const target = Math.max(0, top + (forward ? alignment.offset : -alignment.offset));
      syncedTop.set(source.doc, top);
      if (Math.abs(target - getScrollTop(peer)) > 0.5) {
        setScrollTop(peer, target);
      }
      // Record the actual position, including browser rounding and clamping.
      syncedTop.set(peer, getScrollTop(peer));
      return;
    }
    const pick = pickScrollAnchor(measure(source.doc));
    if (!pick) return;
    for (const peer of states) {
      if (peer === source) continue;
      syncTo(peer, pick);
    }
  };

  const schedule = (state: DocState): void => {
    const win = getWindow(state.doc);
    if (typeof win?.requestAnimationFrame !== "function") {
      syncFrom(state);
      return;
    }
    if (state.frame) return;
    state.frame = win.requestAnimationFrame(() => {
      state.frame = 0;
      syncFrom(state);
    });
  };

  const attach = (state: DocState): void => {
    if (state.onScroll) return;
    const handler = () => {
      if (alignment) {
        // Gecko can wrap a document across compartments. Compare viewport
        // positions, not event.target identity, to ignore echoes and nested scrolls.
        if (getScrollTop(state.doc) === syncedTop.get(state.doc)) return;
        // Aligned panes only need one pixel offset. Respond to each new
        // position in this scroll event, even on a quick change of direction.
        syncFrom(state);
        return;
      }
      const written = lastWrite.get(state.doc);
      if (written && Date.now() - written < suppressionMs) return;
      schedule(state);
    };
    state.onScroll = handler;
    try {
      state.doc.addEventListener("scroll", handler, true);
    } catch (_) {
      // A destroyed iframe cannot listen.
    }
  };

  const detach = (state: DocState): void => {
    if (!state.onScroll) return;
    try {
      state.doc.removeEventListener("scroll", state.onScroll, true);
    } catch (_) {
      // Already gone.
    }
    state.onScroll = null;
  };

  return {
    start() {
      if (started) return;
      started = true;
      if (options.alignParagraphs && states.length === 2) {
        // Only one owner should compensate for reflow. Otherwise Gecko also
        // adjusts scrollY and the peer mistakes that adjustment for input.
        for (const { doc } of states) {
          const style = (doc.documentElement as HTMLElement | null)?.style;
          if (!style) continue;
          const value = style.getPropertyValue("overflow-anchor");
          const priority = style.getPropertyPriority("overflow-anchor");
          style.setProperty("overflow-anchor", "none", "important");
          restoreAnchoring.push(() => style.setProperty("overflow-anchor", value, priority));
        }
      }
      realign(states[0]);
      for (const state of states) attach(state);
      if (states.length) syncFrom(states[0]);
    },
    stop() {
      started = false;
      alignment?.restore();
      alignment = undefined;
      for (const restore of restoreAnchoring.splice(0)) restore();
      for (const state of states) {
        detach(state);
        const win = getWindow(state.doc);
        if (state.frame) {
          try {
            win?.cancelAnimationFrame?.(state.frame);
          } catch (_) {
            // Ignore a torn-down window.
          }
          state.frame = 0;
        }
      }
    },
    dispose() {
      this.stop();
      states.length = 0;
    },
    resync(from?: Document) {
      if (!started) return;
      const source = states.find((state) => state.doc === from) || leader;
      if (!source) return;
      realign(source);
      syncFrom(source);
    },
  };
}
