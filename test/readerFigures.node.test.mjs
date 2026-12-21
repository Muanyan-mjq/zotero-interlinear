import { test } from "node:test";
import assert from "node:assert/strict";
import { findFigureCrops, shareNativeCrop } from "../src/readerFigures.ts";

function nativeFigure(state, src = "") {
  const image = {
    src,
    getAttribute() {
      return this.src;
    },
    hasAttribute() {
      return Boolean(this.src);
    },
    naturalWidth: 200,
    async decode() {},
  };
  return {
    dataset: { refPath: "103", sourceCropState: state },
    isConnected: true,
    matches: () => true,
    querySelectorAll: () => [image],
    image,
  };
}

test("a pending native crop remains in charge of its own image", async () => {
  const figure = nativeFigure("loaded", "data:image/png;base64,abc");
  const other = nativeFigure("loading", "data:image/png;base64,xyz");
  await shareNativeCrop(figure, { querySelector: () => other }, () => true, assert.fail);
  assert.equal(other.image.src, "data:image/png;base64,xyz");
  assert.equal(other.dataset.sourceCropState, "loading");
});

test("crop sharing ignores non-local URLs and stale split views", async () => {
  const figure = nativeFigure("loaded", "https://example.invalid/figure.png");
  const other = nativeFigure("unavailable");
  const doc = { querySelector: () => other };
  await shareNativeCrop(figure, doc, () => true, assert.fail);
  assert.equal(other.image.src, "");
  figure.dataset.sourceCropState = "unavailable";
  let active = true;
  await shareNativeCrop(
    other,
    { querySelector: () => figure },
    () => active,
    async () => {
      active = false;
      return "data:image/png;base64,abc";
    },
  );
  assert.equal(other.image.src, "");
  assert.equal(other.dataset.sourceCropState, "unavailable");
});

function block(type, text, rect) {
  return { type, content: [{ text }], anchor: { pageRects: [[0, ...rect]] } };
}

function structure(...content) {
  const page = { viewRect: [0, 0, 595, 842], contentRange: [[0], [content.length]] };
  return { content, catalog: { pages: [page] } };
}

const labels = block("paragraph", "Queue Crawler Selector Search Expand Stop", [76, 645, 519, 765]);
const caption = block("caption", "Figure 1: Architecture", [71, 570, 526, 630]);

test("split crops include borders around diagram labels and stop before the caption", () => {
  assert.deepEqual(findFigureCrops(structure(labels, caption)), [
    { ref: 0, captionRef: 1, page: 0, replacesLabels: true, rect: [68, 637, 527, 773] },
  ]);
});

test("native images, tables, dense paragraphs and non-figure captions stay untouched", () => {
  for (const type of ["image", "table", "math"]) {
    assert.deepEqual(findFigureCrops(structure({ ...labels, type }, caption)), []);
  }
  const prose = block("paragraph", "Ordinary text. ".repeat(30), [76, 645, 519, 765]);
  assert.deepEqual(findFigureCrops(structure(prose, caption)), []);
  assert.deepEqual(
    findFigureCrops(structure(labels, { ...caption, content: [{ text: "Table 1" }] })),
    [],
  );
});

test("an empty column above a caption can recover a graph without a text layer", () => {
  const left = block("heading", "Methods", [71, 751, 291, 771]);
  const right = block("caption", "Fig. 3. Training curves", [306, 484, 526, 544]);
  assert.deepEqual(findFigureCrops(structure(left, right)), [
    { ref: 1, captionRef: 1, page: 0, replacesLabels: false, rect: [304, 546, 528, 773] },
  ]);
  const native = block("image", "", [307, 558, 524, 768]);
  assert.deepEqual(findFigureCrops(structure(left, native, right)), []);
});

test("bad or ambiguous geometry never replaces reading mode text", () => {
  assert.deepEqual(findFigureCrops(null), []);
  const mixed = {
    ...labels,
    anchor: {
      pageRects: [
        [0, 50, 645, 519, 765],
        [1, 0, 0, 5, 5],
      ],
    },
  };
  assert.deepEqual(findFigureCrops(structure(mixed, caption)), []);
  const rotated = structure(labels, caption);
  rotated.catalog.pages[0].rotation = 90;
  assert.deepEqual(findFigureCrops(rotated), []);
});
