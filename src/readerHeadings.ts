// SPDX-License-Identifier: AGPL-3.0-or-later
// Recover section titles that PDF reading mode discarded as running headers.

export interface MissingHeading {
  ref: number;
  title: string;
  nextRef: number;
}

interface OutlineItem {
  title?: string;
  ref?: number[];
}

function sectionNumber(title: string): number {
  const match = /^([1-9]\d?)\.?\s+\p{L}/u.exec(title);
  return match ? Number(match[1]) : 0;
}

function lineHeight(block: any): number {
  const rects = block?.anchor?.pageRects;
  if (!Array.isArray(rects) || rects.length !== 1) return 0;
  const rect = rects[0];
  if (!Array.isArray(rect) || rect.length !== 5 || !rect.every(Number.isFinite)) return 0;
  return rect[4] - rect[2];
}

/** Fill only a single, unambiguous gap between two numbered top-level headings.
 * Excluded blocks also contain page numbers, recurring headers and footnotes.
 * Require a standalone title with the same line height as its neighbours. */
export function findMissingHeadings(structure: any): MissingHeading[] {
  const blocks = structure?.content;
  const outline = structure?.catalog?.outline;
  if (
    structure?.metadata?.processor?.type !== "pdf" ||
    !Array.isArray(blocks) ||
    !Array.isArray(outline)
  )
    return [];
  const headings: MissingHeading[] = [];
  for (let i = 1; i < outline.length; i++) {
    const previous: OutlineItem = outline[i - 1];
    const next: OutlineItem = outline[i];
    const number = sectionNumber(previous?.title || "");
    if (!number || sectionNumber(next?.title || "") !== number + 2) continue;
    if (previous.ref?.length !== 1 || next.ref?.length !== 1) continue;
    const start = previous.ref[0];
    const end = next.ref[0];
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      blocks[start]?.type !== "heading" ||
      blocks[end]?.type !== "heading"
    )
      continue;
    const before = lineHeight(blocks[start]);
    const after = lineHeight(blocks[end]);
    if (before <= 0 || after <= 0) continue;
    const matches: MissingHeading[] = [];
    for (let ref = start + 1; ref < end; ref++) {
      const block = blocks[ref];
      if (
        block?.type !== "paragraph" ||
        block.flowClass !== "excluded" ||
        block.reference ||
        !Array.isArray(block.content)
      )
        continue;
      const height = lineHeight(block);
      if (height <= 0 || Math.abs(height - before) > 1 || Math.abs(height - after) > 1) continue;
      const title = block.content
        .map((part: any) => part?.text || "")
        .join("")
        .replace(/\s+/gu, " ")
        .trim();
      if (
        title.length > 100 ||
        /[.!?。！？:：;；]$|https?:\/\/|www\.|@/iu.test(title) ||
        sectionNumber(title) !== number + 1
      )
        continue;
      matches.push({ ref, title, nextRef: end });
    }
    if (matches.length === 1) headings.push(matches[0]);
  }
  return headings;
}

/** Use the original ref and native heading markup so translation, scrolling
 * and navigation work without changing the PDF, SDT data or existing nodes. */
export function restoreReaderHeadings(doc: Document, structure: any): MissingHeading[] {
  const root = doc.querySelector("#sdt-content");
  const restored: MissingHeading[] = [];
  if (!root) return restored;
  for (const item of findMissingHeadings(structure)) {
    const id = "sdt-" + item.ref;
    if (doc.getElementById(id) || root.querySelector('[data-ref-path="' + item.ref + '"]'))
      continue;
    const following = Array.from(root.children).find((element) => {
      const ref = Number(element.getAttribute("data-ref-path"));
      return ref > item.ref && ref <= item.nextRef;
    });
    if (!following) continue;
    const heading = doc.createElement("h2");
    heading.id = id;
    heading.className = "interlinear-recovered-heading";
    heading.dataset.refPath = String(item.ref);
    heading.textContent = item.title;
    following.before(heading);
    restored.push(item);
  }
  return restored;
}
