// SPDX-License-Identifier: AGPL-3.0-or-later
// Recover PDF diagrams that reading mode left as loose text or an empty column.

type PageRect = [number, number, number, number, number];

const NATIVE_FIGURE = "figure.sdt-source-crop[data-ref-path]";

/**
 * Zotero queues PDF crops separately in each pane. Reuse the first successful
 * render for the matching placeholder, including a failed ("unavailable") one.
 * Keep the native figure and its hidden annotation text in both documents.
 */
export async function shareNativeCrop(
  figure: HTMLElement,
  other: Document,
  active: () => boolean,
  retry: (ref: number) => Promise<string | null>,
): Promise<void> {
  const ref = figure.dataset.refPath;
  if (!ref || !/^\d+(?:\.\d+)*$/u.test(ref) || !figure.matches(NATIVE_FIGURE)) return;
  const peer = other.querySelector(
    NATIVE_FIGURE + '[data-ref-path="' + ref + '"]',
  ) as HTMLElement | null;
  if (!peer || !active()) return;
  const [source, target] =
    figure.dataset.sourceCropState === "loaded" ? [figure, peer] : [peer, figure];
  if (!["ready", "loading", "unavailable"].includes(target.dataset.sourceCropState || "")) return;
  const images = (node: HTMLElement) =>
    Array.from(node.querySelectorAll(".sdt-source-crop-pages img")) as HTMLImageElement[];
  const from = images(source);
  const to = images(target);
  if (!from.length || from.length !== to.length) return;
  let urls: string[];
  if (source.dataset.sourceCropState === "loaded") {
    urls = from.map((img) => img.getAttribute("src") || "");
  } else {
    // No successful peer yet. Retry a single-page crop only if Zotero has
    // explicitly failed and no native render is in progress on either side.
    if (
      target.dataset.sourceCropState !== "unavailable" ||
      source.dataset.sourceCropState === "loading" ||
      to.length !== 1 ||
      !/^\d+$/u.test(ref)
    )
      return;
    const url = await retry(Number(ref));
    if (
      !url ||
      !active() ||
      !target.isConnected ||
      target.dataset.sourceCropState !== "unavailable"
    )
      return;
    urls = [url];
  }
  if (urls.some((url) => !url.startsWith("data:image/png;base64,"))) return;
  if (target.dataset.sourceCropState === "loading" && to.some((img) => img.hasAttribute("src")))
    return;
  for (const [i, image] of to.entries()) image.src = urls[i];
  await Promise.all(to.map((image) => image.decode()));
  if (!active() || !target.isConnected) return;
  if (to.every((image, i) => image.naturalWidth && image.getAttribute("src") === urls[i])) {
    target.dataset.sourceCropState = "loaded";
  }
}

interface FigureCrop {
  ref: number;
  /** Caption block index; real reading mode may drop excluded label paragraphs. */
  captionRef: number;
  page: number;
  rect: number[];
  replacesLabels: boolean;
}

export function singleRect(block: any): PageRect | undefined {
  const rects = block?.anchor?.pageRects;
  if (!Array.isArray(rects) || rects.length !== 1) return;
  const r = rects[0];
  if (!Array.isArray(r) || r.length !== 5 || !r.every(Number.isFinite)) return;
  if (Number.isInteger(r[0]) && r[0] >= 0 && r[1] < r[3] && r[2] < r[4]) return r as PageRect;
  return;
}

function blockText(block: any): string {
  if (!Array.isArray(block?.content)) return "";
  return block.content
    .map((part: any) => part?.text || "")
    .join("")
    .trim();
}

/** Page coordinates start at the bottom left. Leave native images and tables alone. */
export function findFigureCrops(structure: any): FigureCrop[] {
  const blocks = structure?.content;
  const pages = structure?.catalog?.pages;
  if (!Array.isArray(blocks) || !Array.isArray(pages)) return [];
  const crops: FigureCrop[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const caption = blocks[i];
    if (caption?.type !== "caption" || !/^(?:fig(?:ure)?\.?|图)\s*\d/iu.test(blockText(caption)))
      continue;
    const bounds = singleRect(caption);
    if (!bounds) continue;
    const [page, left, , right, top] = bounds;
    const info = pages[page];
    if (!info || info.rotation) continue;
    const previous = blocks[i - 1];
    const labels = singleRect(previous);
    if (previous?.type === "paragraph" && labels?.[0] === page) {
      const [, x1, y1, x2, y2] = labels;
      const length = blockText(previous).length;
      // Widely separated labels occupy a large rectangle with very little text.
      // Include a small border for arrows and boxes outside the text bounds.
      if (
        y1 >= top &&
        y1 - top <= 40 &&
        x2 > left &&
        x1 < right &&
        x2 - x1 >= 70 &&
        y2 - y1 >= 45 &&
        length > 0 &&
        length * 150 < (x2 - x1) * (y2 - y1)
      ) {
        crops.push({
          ref: i - 1,
          captionRef: i,
          page,
          replacesLabels: true,
          rect: [x1 - 8, Math.max(top + 1, y1 - 8), x2 + 8, y2 + 8],
        });
        continue;
      }
    }

    // A graph with no text layer may be missing altogether. Only infer its
    // bounds at the top of an otherwise empty column beside a populated one.
    const start = info.contentRange?.[0]?.[0];
    const end = info.contentRange?.[1]?.[0];
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > i ||
      end <= i ||
      end > blocks.length ||
      right - left < 90
    )
      continue;
    let columnTop = top;
    let clear = true;
    for (let j = start; j < end; j++) {
      if (i === j) continue;
      const r = singleRect(blocks[j]);
      if (!r || r[0] !== page || (r[4] > top && r[1] < right && r[3] > left)) {
        clear = false;
        break;
      }
      columnTop = Math.max(columnTop, r[4]);
    }
    if (clear && columnTop - top >= 80) {
      crops.push({
        ref: i,
        captionRef: i,
        page,
        replacesLabels: false,
        rect: [left - 2, top + 2, right + 2, columnTop + 2],
      });
    }
  }
  return crops;
}
