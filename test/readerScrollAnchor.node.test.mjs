import { test } from "node:test";
import assert from "node:assert/strict";

import { captureScrollAnchor, restoreScrollAnchor } from "../src/readerScrollAnchor.ts";

function block(refPath, { top = 0, height = 100, translation = false } = {}) {
  const state = { top, height };
  const element = {
    _state: state,
    dataset: translation
      ? { sourceRefPath: refPath }
      : { refPath },
    classList: { contains: (name) => translation && name === "interlinear-translation" },
    getBoundingClientRect: () => ({
      top: state.top,
      height: state.height,
      bottom: state.top + state.height,
    }),
  };
  return element;
}

function makeDoc(blocks, { scrollBy, displayMode = "side-by-side" } = {}) {
  const root = {
    dataset: { interlinearDisplay: displayMode },
    querySelectorAll: () => blocks,
  };
  const doc = {
    querySelector(selector) {
      if (selector === "#sdt-content") return root;
      const source = /^#sdt-content > \[data-ref-path="(.+)"\]$/.exec(selector);
      if (source) {
        return blocks.find((block) => block.dataset.refPath === source[1]) || null;
      }
      const translation =
        /^#sdt-content > \.interlinear-translation\[data-source-ref-path="(.+)"\]$/.exec(
          selector,
        );
      if (translation) {
        return (
          blocks.find((block) => block.dataset.sourceRefPath === translation[1]) || null
        );
      }
      return null;
    },
    defaultView: {
      scrollBy: (_x, delta) => {
        scrollBy?.(delta);
        for (const item of blocks) item._state.top -= delta;
      },
    },
  };
  return doc;
}

test("captureScrollAnchor returns the block crossing the viewport top", () => {
  const doc = makeDoc([
    block("0", { top: -300, height: 200 }),
    block("1", { top: -50, height: 120 }),
    block("2", { top: 90, height: 100 }),
  ]);
  assert.deepEqual(captureScrollAnchor(doc), { refPath: "1", top: -50 });
});

test("captureScrollAnchor skips hidden blocks and keeps the previous visible block in a gap", () => {
  const doc = makeDoc([
    block("10", { top: -400, height: 200 }),
    block("11", { top: 0, height: 0 }),
    block("12", { top: 0, height: 0 }),
    block("43", { top: 3200, height: 200 }),
  ]);
  assert.deepEqual(
    captureScrollAnchor(doc),
    { refPath: "10", top: -400 },
    "a distant reference below the gap must not become the anchor",
  );
});

test("captureScrollAnchor falls back to the first visible block before any previous block", () => {
  const doc = makeDoc([
    block("0", { top: 0, height: 0 }),
    block("1", { top: 40, height: 120 }),
    block("2", { top: 900, height: 120 }),
  ]);
  assert.deepEqual(captureScrollAnchor(doc), { refPath: "1", top: 40 });
});

test("restoreScrollAnchor scrolls by the block displacement", () => {
  const moves = [];
  const target = block("4", { top: 75, height: 100 });
  const doc = makeDoc([target], { scrollBy: (delta) => moves.push(delta) });
  assert.equal(restoreScrollAnchor(doc, { refPath: "4", top: -25 }), true);
  assert.deepEqual(moves, [100]);
});

test("restoreScrollAnchor refuses hidden targets instead of scrolling away", () => {
  const moves = [];
  const doc = makeDoc([block("4", { top: 0, height: 0 })], {
    scrollBy: (delta) => moves.push(delta),
  });
  assert.equal(restoreScrollAnchor(doc, { refPath: "4", top: -25 }), false);
  assert.deepEqual(moves, []);
});

test("captureScrollAnchor prefers a visible translation card over a distant figure", () => {
  const doc = makeDoc(
    [
      block("14", { top: -900, height: 200 }),
      block("15", { top: 0, height: 0 }),
      block("15", { top: -250, height: 400, translation: true }),
      block("43", { top: 3200, height: 200 }),
    ],
    { displayMode: "target-only" },
  );
  assert.deepEqual(captureScrollAnchor(doc), {
    refPath: "15",
    top: -250,
    translation: true,
  });
});

test("captureScrollAnchor keeps source rows in side-by-side even when a taller translation still crosses the top", () => {
  const doc = makeDoc([
    block("58", { top: -400, height: 300 }),
    block("58", { top: -400, height: 450, translation: true }),
    block("59", { top: -109, height: 133 }),
    block("59", { top: -109, height: 80, translation: true }),
  ]);
  assert.deepEqual(captureScrollAnchor(doc), { refPath: "59", top: -109 });
});

test("restoreScrollAnchor restores the translation card kind in a target-only pane", () => {
  const moves = [];
  const hiddenSource = block("15", { top: 0, height: 0 });
  const translation = block("15", { top: 50, height: 400, translation: true });
  const doc = makeDoc([hiddenSource, translation], {
    scrollBy: (delta) => moves.push(delta),
  });
  assert.equal(
    restoreScrollAnchor(doc, { refPath: "15", top: -250, translation: true }),
    true,
  );
  assert.deepEqual(moves, [300]);
});