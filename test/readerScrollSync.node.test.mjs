import { test } from "node:test";
import assert from "node:assert/strict";

import {
  pickNearestBlockIndex,
  pickScrollAnchor,
  targetScrollTop,
} from "../src/readerScrollSync.ts";

test("pickScrollAnchor skips blocks that are fully above the viewport", () => {
  const pick = pickScrollAnchor([
    { refPath: "1", top: -120, height: 100 },
    { refPath: "2", top: -20, height: 100 },
    { refPath: "3", top: 80, height: 100 },
  ]);
  assert.deepEqual(pick, { refPath: "2", progress: 0.2 });
});

test("pickScrollAnchor starts at the first block below the top", () => {
  const pick = pickScrollAnchor([
    { refPath: "1", top: 40, height: 200 },
    { refPath: "2", top: 260, height: 200 },
  ]);
  assert.deepEqual(pick, { refPath: "1", progress: 0 });
});

test("pickScrollAnchor ignores a tall block that is entirely above the viewport", () => {
  assert.equal(
    pickScrollAnchor([{ refPath: "1", top: -300, height: 200 }]),
    null,
  );
});

test("pickScrollAnchor ignores zero-height and empty lists", () => {
  assert.equal(pickScrollAnchor([]), null);
  assert.equal(
    pickScrollAnchor([{ refPath: "1", top: -10, height: 0 }]),
    null,
  );
});

test("targetScrollTop places the same progress inside the peer block", () => {
  assert.equal(targetScrollTop(0, { top: 120, height: 200 }, 0.5), 220);
  assert.equal(targetScrollTop(400, { top: -120, height: 200 }, 0.25), 330);
});

test("targetScrollTop never returns a negative offset", () => {
  assert.equal(targetScrollTop(0, { top: 10, height: 100 }, 0), 10);
  assert.equal(targetScrollTop(0, { top: 10, height: 0 }, 0.5), 0);
});

test("pickNearestBlockIndex chooses the block nearest the viewport top", () => {
  assert.equal(
    pickNearestBlockIndex([
      { top: -400, height: 200 },
      { top: -60, height: 100 },
      { top: 40, height: 120 },
      { top: 600, height: 120 },
    ]),
    2,
  );
});

test("pickNearestBlockIndex ignores blocks entirely above the viewport", () => {
  assert.equal(
    pickNearestBlockIndex([
      { top: -500, height: 200 },
      { top: 300, height: 100 },
      { top: 900, height: 100 },
    ]),
    1,
  );
});

test("pickNearestBlockIndex returns -1 when nothing is visible", () => {
  assert.equal(pickNearestBlockIndex([]), -1);
  assert.equal(
    pickNearestBlockIndex([
      { top: -300, height: 200 },
      { top: -100, height: 0 },
    ]),
    -1,
  );
});

test("pickNearestBlockIndex keeps the topmost block when several start on screen", () => {
  assert.equal(
    pickNearestBlockIndex([
      { top: 8, height: 100 },
      { top: 130, height: 100 },
      { top: 260, height: 100 },
    ]),
    0,
  );
});