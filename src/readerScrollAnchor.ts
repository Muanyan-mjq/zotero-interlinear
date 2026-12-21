// SPDX-License-Identifier: AGPL-3.0-or-later
// Interlinear — keep the reader's viewport on the same paragraph when a
// translation block is inserted or grows.
//
// Zotero's Reading Mode can lay the document out as one long scroll
// (`flow-mode-scrolled`) or as CSS columns (`flow-mode-paginated`). Inserting a
// block changes the flow in both cases: the browser's own scroll anchoring is
// not reliable inside Zotero's overlay, so the plugin records the paragraph at
// the viewport top and puts it back after the layout pass.

const BLOCK_SELECTOR =
  "#sdt-content > [data-ref-path], #sdt-content > .interlinear-translation[data-source-ref-path]";

export interface ScrollAnchor {
  refPath: string;
  /** Viewport-relative top of the anchored block, in CSS pixels. */
  top: number;
  /** Set when the anchored block is a translation card rather than a source block. */
  translation?: true;
}

function contentRoot(doc: Document): HTMLElement | null {
  try {
    return doc.querySelector("#sdt-content") as HTMLElement | null;
  } catch (_) {
    return null;
  }
}

/**
 * Top-level source block anchoring the viewport. Prefer the block crossing the
 * viewport top; when the top falls in a gap (e.g. hidden source paragraphs in a
 * translation-only pane), keep the previous visible block so insertions below
 * it do not pull the viewport to the next visible block far down the document.
 */
export function captureScrollAnchor(doc: Document): ScrollAnchor | null {
  const root = contentRoot(doc);
  if (!root) return null;
  let blocks: HTMLElement[];
  try {
    blocks = Array.from(root.querySelectorAll(BLOCK_SELECTOR)) as HTMLElement[];
  } catch (_) {
    return null;
  }
  const sources: HTMLElement[] = [];
  const translations: HTMLElement[] = [];
  for (const block of blocks) {
    if (block.classList?.contains("interlinear-translation")) translations.push(block);
    else sources.push(block);
  }
  const preferTranslations =
    root.dataset?.interlinearDisplay === "target-only" && translations.length > 0;
  const pick = (list: HTMLElement[], asTranslation: boolean): ScrollAnchor | null => {
    let previous: ScrollAnchor | null = null;
    for (const block of list) {
      const refPath = asTranslation
        ? block.dataset?.sourceRefPath
        : block.dataset?.refPath;
      if (!refPath) continue;
      const rect = block.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const anchor: ScrollAnchor = asTranslation
        ? { refPath, top: rect.top, translation: true }
        : { refPath, top: rect.top };
      if (rect.bottom <= 0) {
        previous = anchor;
        continue;
      }
      if (rect.top <= 0) return anchor;
      return previous ?? anchor;
    }
    return previous;
  };
  const primary = preferTranslations
    ? pick(translations, true)
    : pick(sources, false);
  if (primary) return primary;
  return preferTranslations ? pick(sources, false) : pick(translations, true);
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
    const source = doc.querySelector(
      `#sdt-content > [data-ref-path="${safe}"]`,
    ) as HTMLElement | null;
    const translation = doc.querySelector(
      `#sdt-content > .interlinear-translation[data-source-ref-path="${safe}"]`,
    ) as HTMLElement | null;
    for (const candidate of anchor.translation
      ? [translation, source]
      : [source, translation]) {
      if (candidate && candidate.getBoundingClientRect().height > 0) {
        target = candidate;
        break;
      }
    }
  } catch (_) {
    return false;
  }
  if (!target) return false;
  const current = target.getBoundingClientRect();
  if (current.height <= 0) return false;

  const delta = current.top - anchor.top;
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
