// SPDX-License-Identifier: AGPL-3.0-or-later
// Interlinear — the single place that touches Zotero's reader internals.
//
// Everything here reads private, undocumented properties of Zotero's reader
// (`_internalReader`, `_primarySDTView`, `_secondarySDTView`, `_readers`,
// `_iframeWindow`, `_setReadingMode`, `_handleViewUpdate`). They exist in
// Zotero 10.0.8 and in the Zotero 11 dev build (see
// docs/dev/RESEARCH-zotero11.md), but they can be renamed without notice, so:
//
// - every access is defensive (optional chaining + try/catch where a window may
//   already be gone),
// - callers must not read these fields directly,
// - when a symbol moves, this file is the only place to change.
//
// Version-sensitive notes are kept next to each accessor.

import type { MissingHeading } from "./readerHeadings";

/** `reader._internalReader` is the reader view object; older builds return it directly. */
export function getInternalReader(reader: any): any {
  return reader?._internalReader || reader;
}

/** Use the same local PDF renderer as Zotero's native reading-mode crops. */
export async function renderFigureCrop(
  reader: any,
  page: number,
  rect: number[],
): Promise<string | null> {
  const renderer = getInternalReader(reader)?._primaryView?._pdfRenderer;
  const frame = getReaderFrameWindow(reader);
  if (!frame || typeof renderer?.renderRegionCrops !== "function") return null;
  const regions = Components.utils.cloneInto([rect], frame);
  const images = await renderer.renderRegionCrops(page, regions);
  const image = images?.[0];
  return typeof image === "string" && image.startsWith("data:image/png;base64,") ? image : null;
}

/** Zotero tracks which of the two SDT views is active in `_lastViewPrimary`. */
export function isPrimaryView(internal: any): boolean {
  if (!internal) return true;
  return internal._lastViewPrimary !== false || !internal._secondaryView;
}

/** The SDT (reading mode) view that currently has focus. */
export function getActiveSDTView(reader: any): any {
  const internal = getInternalReader(reader);
  if (!internal) return null;
  return isPrimaryView(internal) ? internal._primarySDTView : internal._secondarySDTView;
}

/** Both SDT views, primary first; `null` entries are dropped. */
export function getSDTViews(reader: any): any[] {
  const internal = getInternalReader(reader);
  if (!internal) return [];
  return [internal._primarySDTView, internal._secondarySDTView].filter(Boolean);
}

/** Every loaded SDT document (one per split pane), primary first. */
export function getSDTDocuments(reader: any): Document[] {
  const docs: Document[] = [];
  for (const view of getSDTViews(reader)) {
    const doc = getSDTViewDocument(view);
    if (doc?.querySelector("#sdt-content") && !docs.includes(doc)) docs.push(doc);
  }
  return docs;
}

/** The SDT view that hosts `doc`, falling back to the active view. */
export function getSDTViewForDocument(reader: any, doc: Document): any {
  for (const view of getSDTViews(reader)) {
    if (getSDTViewDocument(view) === doc) return view;
  }
  return getActiveSDTView(reader);
}

/** Match the reading-mode zoom through Zotero so buttons, gestures and the
 * saved view state all use the same scale. An echoed change is a no-op. */
export function matchSDTZoom(source: any, target: any): boolean {
  const scale = source?.scale;
  const current = target?.scale;
  if (!Number.isFinite(scale) || !Number.isFinite(current) || scale <= 0 || current <= 0) {
    return false;
  }
  const delta = scale - current;
  if (Math.abs(delta) < 0.000001 || typeof target.zoomBy !== "function") return false;
  if (scale === 1 && typeof target.zoomReset === "function") target.zoomReset();
  else target.zoomBy(delta);
  return true;
}

/** Update only the live reading-mode outline, keeping native items (including
 * expansion state) and leaving Zotero's cached structure and PDF outline intact. */
export function updateReaderHeadings(reader: any, view: any, headings: MissingHeading[]): void {
  const frame = getReaderFrameWindow(reader);
  const outline = getInternalReader(reader)?._state?.outline;
  if (!frame || !Array.isArray(outline) || typeof view?._options?.onSetOutline !== "function")
    return;
  const items = outline.filter((item: any) => !item?.interlinearRecovered);
  for (const heading of headings) {
    const index = items.findIndex((item: any) => item?.location?.href === "#sdt-" + heading.nextRef);
    const href = "#sdt-" + heading.ref;
    if (index < 0 || items.some((item: any) => item?.location?.href === href)) continue;
    items.splice(index, 0, { title: heading.title, location: { href }, interlinearRecovered: true });
  }
  if (items.length !== outline.length) {
    view._options.onSetOutline(Components.utils.cloneInto(items, frame));
  }
}

/** Whether the reader currently shows two panes. */
export function isSplitView(reader: any): boolean {
  return Boolean(getInternalReader(reader)?._state?.splitType);
}

/** Mark one split pane as the one Zotero's own controls operate on. */
export function focusSplitView(reader: any, primary = true): void {
  try {
    getInternalReader(reader)?.focusView?.(primary);
  } catch (_) {
    // Focusing is cosmetic; a build without focusView still syncs fine.
  }
}

export interface SplitViewResult {
  docs: Document[];
  created: boolean;
}

/**
 * Open a vertical split and put both panes into Reading Mode. Reading-mode
 * transitions are serialized inside Zotero, so the two calls are safe back to
 * back; each pane needs its own SDT overlay for the plugin to style it.
 */
export async function enableSplitView(reader: any): Promise<SplitViewResult | null> {
  const internal = getInternalReader(reader);
  if (!internal || typeof internal.toggleVerticalSplit !== "function") return null;
  if (typeof internal._setReadingMode !== "function") return null;

  const created = !internal._state?.splitType;
  if (internal._state?.splitType !== "vertical") {
    try {
      internal.toggleVerticalSplit(true);
    } catch (_) {
      return null;
    }
  }

  // Zotero builds the secondary base view synchronously in its state handler;
  // slower builds may need a moment before the overlay can attach.
  for (let i = 0; i < 50 && !internal._secondaryView; i += 1) {
    await Zotero.Promise.delay(100);
  }
  if (!internal._secondaryView) return null;

  try {
    await internal._setReadingMode(true, true);
  } catch (_) {
    // The primary pane may already be in reading mode.
  }
  let secondaryFailed = false;
  try {
    await internal._setReadingMode(false, true);
  } catch (_) {
    secondaryFailed = true;
  }

  const deadline = Date.now() + (secondaryFailed ? 3000 : 15000);
  while (Date.now() < deadline) {
    const docs = getSDTDocuments(reader);
    if (docs.length >= 2) return { docs, created };
    await Zotero.Promise.delay(100);
  }
  return null;
}

/** Close the split we opened, removing the secondary overlay first. */
export async function disableSplitView(reader: any): Promise<void> {
  const internal = getInternalReader(reader);
  if (!internal) return;
  try {
    await internal._setReadingMode?.(false, false);
  } catch (_) {
    // The overlay may already be gone.
  }
  try {
    internal.toggleVerticalSplit?.(false);
  } catch (_) {
    // A build without split view has nothing to close.
  }
}

/**
 * Turn reading mode on/off. Returns false when the build does not expose
 * `_setReadingMode` (the caller reports "reading mode unsupported").
 */
export async function setReadingMode(reader: any, enabled: boolean): Promise<boolean> {
  const internal = getInternalReader(reader);
  if (!internal || typeof internal._setReadingMode !== "function") return false;
  const primary = isPrimaryView(internal);
  await internal._setReadingMode(primary, enabled);
  return true;
}

/**
 * Re-run the reader's own layout pass after we insert or remove blocks.
 * Returns false when the build has no `_handleViewUpdate`, so callers can fall
 * back to a synthetic resize.
 */
export function refreshSDTView(view: any): boolean {
  if (typeof view?._handleViewUpdate !== "function") return false;
  view._handleViewUpdate(true);
  return true;
}

/**
 * Page index the SDT overlay is currently on, or null when the build does not
 * expose `_getVisiblePageIndex` / the document has no page mapping.
 */
export function getSDTViewPageIndex(view: any): number | null {
  try {
    const value = view?._getVisiblePageIndex?.();
    return Number.isInteger(value) && value >= 0 ? value : null;
  } catch (_) {
    return null;
  }
}

/**
 * Send the SDT overlay back to a page without touching its back/forward
 * history. Used to put the reader back after a layout change reflows the
 * columns, which otherwise looks like the view jumped to the end.
 */
export function navigateSDTViewToPage(view: any, pageIndex: number): boolean {
  if (!Number.isInteger(pageIndex) || pageIndex < 0) return false;
  if (typeof view?.navigate !== "function") return false;
  try {
    view.navigate({ pageIndex }, { behavior: "instant", skipHistory: true });
    return true;
  } catch (_) {
    return false;
  }
}

/** Whether Reading Mode currently lays the document out as CSS columns. */
export function isPaginatedSDTDocument(doc: Document): boolean {
  try {
    return Boolean(doc?.body?.classList?.contains("flow-mode-paginated"));
  } catch (_) {
    return false;
  }
}

/** `Zotero.Reader._readers` is the live reader registry used for reconciliation. */
export function getReaders(): any[] {
  try {
    return (((Zotero.Reader as any)?._readers || []) as any[]).slice();
  } catch (_) {
    return [];
  }
}

/** The reader's outer (toolbar) window, if it is still alive. */
export function getReaderFrameWindow(reader: any): any | null {
  try {
    return reader?._iframeWindow || null;
  } catch (_) {
    return null;
  }
}

/** The reader's outer document (toolbar, popups), if it is still alive. */
export function getReaderFrameDocument(reader: any): Document | null {
  try {
    return (reader?._iframeWindow?.document as Document) || null;
  } catch (_) {
    return null;
  }
}

/** The document hosted by an SDT view. */
export function getSDTViewDocument(view: any): Document | null {
  try {
    return view?._iframeDocument || view?._iframe?.contentDocument || null;
  } catch (_) {
    return null;
  }
}

/**
 * Reading mode renders page crops lazily through an IntersectionObserver.
 * Exporting clones the document, so every crop must have its data URL first.
 */
export async function preloadSourceCrops(view: any, timeoutMs = 8000): Promise<void> {
  const doc = getSDTViewDocument(view);
  if (!doc || typeof view?._loadSourceCrop !== "function") return;

  const figures = Array.from(
    doc.querySelectorAll("figure.sdt-source-crop"),
  ) as HTMLElement[];
  const deadline = Date.now() + timeoutMs;
  for (const figure of figures) {
    if (Date.now() >= deadline) return;
    if (figure.dataset.sourceCropState !== "ready") continue;
    try {
      await Promise.race([
        Promise.resolve(view._loadSourceCrop(figure)),
        new Promise((resolve) =>
          setTimeout(resolve, Math.max(250, deadline - Date.now())),
        ),
      ]);
    } catch (_) {
      // A missing crop must not block the export.
    }
  }
}

/**
 * Reading Mode's page width is Zotero's three-stop appearance setting
 * (-1 = 50%, 0 = 75%, 1 = 100%). Going through `setAppearance` keeps the
 * reader's saved view state in sync, unlike writing `data-page-width` directly.
 */
export function setReadingModePageWidth(reader: any, pageWidth: number): boolean {
  let applied = false;
  for (const view of getSDTViews(reader)) {
    if (typeof view?.setAppearance !== "function") continue;
    if (Number(view.appearance?.pageWidth) === pageWidth) {
      applied = true;
      continue;
    }
    try {
      view.setAppearance({ ...(view.appearance || {}), pageWidth });
      applied = true;
    } catch (_) {
      // A view that is mid-teardown can throw; the caller has nothing to undo.
    }
  }
  return applied;
}
