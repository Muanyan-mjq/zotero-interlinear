// SPDX-License-Identifier: AGPL-3.0-or-later
// Interlinear — keep the reader's viewport on the same paragraph when a
// translation block is inserted or grows.
//
// Zotero's Reading Mode can lay the document out as one long scroll
// (`flow-mode-scrolled`) or as CSS columns (`flow-mode-paginated`). Inserting a
// block changes the flow in both cases: the browser's own scroll anchoring is
// not reliable inside Zotero's overlay, so the plugin records the paragraph at
// the viewport top and puts it back after the layout pass.

const BLOCK_SELECTOR = "#sdt-content > [data-ref-path]";

export interface ScrollAnchor {
  refPath: string;
  /** Viewport-relative top of the anchored block, in CSS pixels. */
  top: number;
}

function contentRoot(doc: Document): HTMLElement | null {
  try {
    return doc.querySelector("#sdt-content") as HTMLElement | null;
  } catch (_) {
    return null;
  }
}

/** First top-level source block that is still visible at the viewport top. */
export function captureScrollAnchor(doc: Document): ScrollAnchor | null {
  const root = contentRoot(doc);
  if (!root) return null;
  let blocks: HTMLElement[];
  try {
    blocks = Array.from(root.querySelectorAll(BLOCK_SELECTOR)) as HTMLElement[];
  } catch (_) {
    return null;
  }
  for (const block of blocks) {
    const refPath = block.dataset?.refPath;
    if (!refPath) continue;
    const rect = block.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom <= 0) continue;
    return { refPath, top: rect.top };
  }
  return null;
}

/**
 * Put the anchored block back where it was. Returns false when the block is
 * gone or the document does not scroll in pixels (paginated mode), so the
 * caller can fall back to page-level navigation.
 */
export function restoreScrollAnchor(doc: Document, anchor: ScrollAnchor | null): boolean {
  if (!anchor) return false;
  let target: HTMLElement | null = null;
  try {
    const safe = anchor.refPath.replace(/["\\]/gu, "");
    target = doc.querySelector(
      `#sdt-content > [data-ref-path="${safe}"]`,
    ) as HTMLElement | null;
  } catch (_) {
    return false;
  }
  if (!target) return false;

  const delta = target.getBoundingClientRect().top - anchor.top;
  if (!Number.isFinite(delta)) return false;
  if (Math.abs(delta) <= 1) return true;

  const win: any = doc.defaultView;
  try {
    win?.scrollBy?.(0, delta);
  } catch (_) {
    // A torn-down window is handled by the caller's page fallback.
  }

  // Verify: `scrollBy` is a no-op in paginated mode (the body does not scroll).
  const after = target.getBoundingClientRect().top - anchor.top;
  return Number.isFinite(after) && Math.abs(after) <= 2;
}
