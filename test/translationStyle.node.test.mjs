import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applySourceTypography,
  clearSourceTypography,
  readSourceTypography,
} from "../src/translationStyle.ts";

const ROOT_FONT = 16;

function computed(overrides = {}) {
  return {
    fontSize: "16px",
    lineHeight: "normal",
    textIndent: "0px",
    marginTop: "0px",
    marginBottom: "0px",
    textAlign: "start",
    fontWeight: "400",
    fontStyle: "normal",
    ...overrides,
  };
}

function makeSource(overrides = {}) {
  const root = { nodeName: "HTML" };
  const source = { nodeName: "P" };
  const styles = new Map([
    [root, computed({ fontSize: `${ROOT_FONT}px` })],
    [source, computed(overrides)],
  ]);
  source.ownerDocument = {
    documentElement: root,
    defaultView: {
      getComputedStyle: (element) => styles.get(element) ?? computed(),
    },
  };
  return source;
}

function makeBlock() {
  const values = new Map();
  return {
    values,
    block: {
      style: {
        setProperty: (name, value) => values.set(name, value),
        removeProperty: (name) => values.delete(name),
      },
    },
  };
}

test("readSourceTypography converts pixels to root-relative em", () => {
  const source = makeSource({
    fontSize: "24px",
    lineHeight: "36px",
    textIndent: "24px",
    marginTop: "12px",
    marginBottom: "24px",
    textAlign: "justify",
    fontWeight: "700",
  });
  const typography = readSourceTypography(source);
  assert.equal(typography.fontSize, "1.5em");
  assert.equal(typography.lineHeight, "1.5");
  assert.equal(typography.textIndent, "1em");
  assert.equal(typography.marginTop, "0.5em");
  assert.equal(typography.marginBottom, "1em");
  assert.equal(typography.textAlign, "justify");
  assert.equal(typography.fontWeight, "700");
});

test("readSourceTypography leaves normal line height and zero indent unset", () => {
  const typography = readSourceTypography(makeSource());
  assert.equal(typography.lineHeight, "");
  assert.equal(typography.textIndent, "");
  assert.equal(typography.marginTop, "");
});

test("readSourceTypography survives a missing element or window", () => {
  assert.equal(readSourceTypography(null), null);
  assert.equal(readSourceTypography({ ownerDocument: null }), null);
  const source = { ownerDocument: { defaultView: null } };
  assert.equal(readSourceTypography(source), null);
});

test("applySourceTypography writes every metric onto the block", () => {
  const { block, values } = makeBlock();
  applySourceTypography(
    block,
    readSourceTypography(makeSource({ fontSize: "20px", lineHeight: "30px" })),
  );
  assert.equal(values.get("font-size"), "1.25em");
  assert.equal(values.get("line-height"), "1.5");
  assert.equal(values.get("text-align"), "start");
  assert.equal(values.get("font-weight"), "400");
});

test("applySourceTypography null clears previous inline metrics", () => {
  const { block, values } = makeBlock();
  applySourceTypography(block, readSourceTypography(makeSource({ fontSize: "20px" })));
  assert.equal(values.get("font-size"), "1.25em");
  applySourceTypography(block, null);
  assert.equal(values.size, 0);
});

test("clearSourceTypography removes only the properties it owns", () => {
  const { block, values } = makeBlock();
  values.set("font-size", "2em");
  values.set("color", "red");
  clearSourceTypography(block);
  assert.equal(values.has("font-size"), false);
  assert.equal(values.get("color"), "red");
});
