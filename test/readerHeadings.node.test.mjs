// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { findMissingHeadings } from "../src/readerHeadings.ts";

function block(text, height = 15.55) {
  return {
    type: "paragraph",
    flowClass: "excluded",
    anchor: { pageRects: [[2, 71, 756, 160, 756 + height]] },
    content: [{ text }],
  };
}

function paper(...middle) {
  const first = { ...block("1 Introduction"), type: "heading", flowClass: undefined };
  const last = { ...block("3 Datasets"), type: "heading", flowClass: undefined };
  return {
    metadata: { processor: { type: "pdf" } },
    catalog: {
      outline: [
        { title: "1 Introduction", ref: [0] },
        { title: "3 Datasets", ref: [middle.length + 1] },
      ],
    },
    content: [first, ...middle, last],
  };
}

test("recover a missing numbered section without altering the source structure", () => {
  const title = { ...block(""), content: [{ text: "2 " }, { text: "Related Work" }] };
  const data = paper(block("11664"), title, block("6https://example.org"));
  const original = JSON.stringify(data);
  assert.deepEqual(findMissingHeadings(data), [{ ref: 2, title: "2 Related Work", nextRef: 4 }]);
  assert.equal(JSON.stringify(data), original);
  assert.equal(findMissingHeadings(paper(block("2. 相关工作"))).length, 1);
});

test("leave normal paragraphs, page numbers, lists, footnotes and ambiguous titles alone", () => {
  for (const candidate of [
    { ...block("2 Related Work"), flowClass: undefined },
    { ...block("2 Related Work"), type: "list" },
    block("2"),
    block("2.1 Experiments"),
    block("2 More research is needed."),
    block("2 Footnote", 10),
    block("4 Methods"),
    block("2 https://example.com"),
  ])
    assert.deepEqual(findMissingHeadings(paper(candidate)), []);
  const title = block("2 Related Work");
  assert.deepEqual(findMissingHeadings(paper(title, title)), []);
  assert.deepEqual(findMissingHeadings({ ...paper(title), catalog: {} }), []);
  assert.deepEqual(findMissingHeadings(null), []);
});

test("skip intact sections and documents with unreliable positioning", () => {
  const candidate = block("2 Related Work");
  const intact = paper(candidate);
  intact.catalog.outline[1].title = "2 Datasets";
  assert.deepEqual(findMissingHeadings(intact), []);
  for (const anchor of [undefined, { pageRects: [[0, 2]] }, { pageRects: [[0, 0, 0, 1, NaN]] }]) {
    assert.deepEqual(findMissingHeadings(paper({ ...candidate, anchor })), []);
  }
});
