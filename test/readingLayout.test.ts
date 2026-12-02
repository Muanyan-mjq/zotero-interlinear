import { assert } from "chai";
import { cleanupReadingLayout, observeReadingLayout } from "../src/readingLayout";
import { toggleBilingualReading, cleanupBilingualReader, refreshTranslationStyles } from "../src/bilingualReader";
import { clearTranslationCache } from "../src/translationCache";

function nativeTest(title: string, run: () => Promise<void>): void {
  it(title, async function () {
    try {
      await run();
    } catch (error: any) {
      // Scaffold's JSON reporter drops non-enumerable native Error fields.
      assert.fail(`${String(error)}\n${error?.stack || ""}`);
    }
  });
}

// A tiny generated PDF keeps this regression independent of users' libraries,
// translation services, SDT downloads, and copyrighted sample documents.
function samplePDF(): string {
  const stream = "BT /F1 12 Tf 50 700 Td (Synthetic reader layout test.) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return pdf + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

describe("native Zotero reading-mode highlight layout", function () {
  this.timeout(30000);
  let attachment: any;
  let reader: any;
  let view: any;
  let doc: Document;
  let temporaryFile: any;
  let rafWindow: any;
  let originalRAF: any;
  let originalCAF: any;

  before(async function () {
    try {
      temporaryFile = Zotero.getTempDirectory();
      temporaryFile.append(`bilingual-layout-${Date.now()}.pdf`);
      await Zotero.File.putContentsAsync(temporaryFile, samplePDF());
      attachment = await Zotero.Attachments.importFromFile({ file: temporaryFile });
      reader = await Zotero.Reader.open(attachment.id);
      await reader._initPromise;
      const internal = reader._internalReader;
      await internal._primaryView.initializedPromise;

      // Exercise the shipped SDTView and annotation overlay. Only PDF-to-SDT
      // mapping is a fixture; the plugin does not alter that mapping in production.
      const structure = {
        metadata: { processor: { type: "pdf" }, languages: ["en"] },
        catalog: { outline: [], pages: [] },
        content: [
          {
            type: "paragraph",
            content: [{ text: "A source paragraph before the highlighted passage." }],
          },
          { type: "paragraph", content: [{ text: "Highlighted original text remains aligned." }] },
        ],
      };
      internal._sdt = Components.utils.cloneInto(
        {
          structure,
          mapper: {
            sourceToSDTPosition: () =>
              Components.utils.cloneInto(
                { start: [1, 0, 0], end: [1, 0, 25] },
                reader._iframeWindow,
              ),
            sdtToSourcePosition: () =>
              Components.utils.cloneInto(
                { pageIndex: 0, rects: [[50, 690, 180, 705]] },
                reader._iframeWindow,
              ),
          },
        },
        reader._iframeWindow,
        { cloneFunctions: true },
      );
      await internal._setReadingMode(true, true);
      view = internal._primarySDTView;
      await view.initializedPromise;
      doc = view._iframeDocument;
      // Headless/occluded reader windows can suspend requestAnimationFrame
      // entirely, which would leave the layout observer's scheduled refresh
      // pending forever. A timer-backed frame keeps the tests deterministic
      // while exercising the real observer and rAF scheduling code.
      rafWindow = doc.defaultView as any;
      originalRAF = rafWindow.requestAnimationFrame;
      originalCAF = rafWindow.cancelAnimationFrame;
      Object.defineProperty(rafWindow, "requestAnimationFrame", {
        configurable: true,
        writable: true,
        value: (callback: (time: number) => void) =>
          rafWindow.setTimeout(() => callback(Date.now()), 0),
      });
      Object.defineProperty(rafWindow, "cancelAnimationFrame", {
        configurable: true,
        writable: true,
        value: (id: number) => rafWindow.clearTimeout(id),
      });
      view.setAnnotations(
        Components.utils.cloneInto(
          [
            {
              id: "LAYOUT01",
              type: "highlight",
              color: "#a28ae5",
              text: "Highlighted original text",
              sortIndex: "00000|000000|00000",
              position: { pageIndex: 0, rects: [[50, 690, 180, 705]] },
            },
          ],
          reader._iframeWindow,
        ),
      );
      await Zotero.Promise.delay(250);
      // A fixed delay is not enough when other suites leave the app busy:
      // wait until the SDT content is laid out before touching annotations.
      const readyDeadline = Date.now() + 6000;
      while (Date.now() < readyDeadline) {
        if (doc.querySelectorAll("[data-ref-path]").length >= 2) break;
        await Zotero.Promise.delay(100);
      }
      await Zotero.Promise.delay(300);
      view._handleViewUpdate(true);
    } catch (error: any) {
      assert.fail(`Native reading-mode fixture: ${String(error)}\n${error?.stack || ""}`);
    }
  });

  after(async function () {
    if (doc) cleanupReadingLayout(doc);
    if (rafWindow && originalRAF) rafWindow.requestAnimationFrame = originalRAF;
    if (rafWindow && originalCAF) rafWindow.cancelAnimationFrame = originalCAF;
    if (reader) reader.close();
    if (attachment) await attachment.eraseTx();
    if (temporaryFile?.exists()) temporaryFile.remove(false);
  });

  function alignmentError(): number {
    const path = view._annotationRenderRootEl.querySelector('[data-annotation-id="LAYOUT01"] path');
    assert.exists(path, "Zotero must display the native highlight");
    const range = view.toDisplayedRange({ pageIndex: 0, rects: [[50, 690, 180, 705]] });
    return Math.abs(path.getBoundingClientRect().top - range.getBoundingClientRect().top);
  }

  // Geometry can settle one layout pass after the mutation, and a busy host
  // delays that pass well past a fixed sleep. Poll for the settled value
  // instead of asserting on a magic delay; a real regression never settles.
  async function settledAlignment(ms = 2500): Promise<number> {
    let best = alignmentError();
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (best < 2) return best;
      await Zotero.Promise.delay(50);
      best = alignmentError();
    }
    return best;
  }

  nativeTest(
    "reproduces stale coordinates and fixes insertion, text growth, resize, and removal",
    async function () {
      assert.isBelow(alignmentError(), 2);
      const block = doc.createElement("div");
      block.className = "interlinear-translation";
      block.style.cssText = "height:70px;line-height:20px";
      block.textContent = "等待翻译…";
      doc.querySelector('[data-ref-path="0"]')!.after(block);
      await Zotero.Promise.delay(100);
      assert.isAbove(alignmentError(), 40, "Without the fix, the cached highlight stays behind");

      observeReadingLayout(view, doc);
      // Observation coalesces mutations into a trailing refresh; poll until
      // the aligned geometry settles instead of assuming one frame.
      assert.isBelow(
        await settledAlignment(2500),
        2,
        "Inserted translation must refresh native coordinates",
      );

      block.style.height = "auto";
      block.textContent = "译文第一行\n译文第二行\n译文第三行\n译文第四行";
      block.style.whiteSpace = "pre-wrap";
      assert.isBelow(await settledAlignment(), 2, "Completed translations must remain aligned");

      block.style.height = "130px";
      assert.isBelow(await settledAlignment(), 2, "Later layout changes must remain aligned");

      // Step 4 block styles (padding, border, ribbon side, radius) must not
      // break the native highlight sync either.
      block.style.padding = "0.6em 1.2em";
      block.style.border = "2px double #999";
      block.style.borderRight = "6px dotted #2f6fdf";
      block.style.borderRadius = "10px";
      block.style.marginLeft = "1em";
      block.style.textIndent = "0.5em";
      assert.isBelow(
        await settledAlignment(),
        2,
        "Custom block padding, borders and indentation must stay aligned",
      );

      block.remove();
      cleanupReadingLayout(doc);
      assert.isBelow(
        alignmentError(),
        2,
        "Turning bilingual display off restores original geometry",
      );
      assert.equal(
        view._annotations[0].position.rects[0][1],
        690,
        "Stored PDF coordinates stay unchanged",
      );
    },
  );

  nativeTest("does not redraw in a loop or after cleanup", async function () {
    let updates = 0;
    const original = view._handleViewUpdate;
    view._handleViewUpdate = (...args: any[]) => {
      updates++;
      return original.apply(view, args);
    };
    try {
      observeReadingLayout(view, doc);
      observeReadingLayout(view, doc);
      // Frames are timer-backed in this fixture, but the first refresh can
      // still be followed by one late echo from the view finishing its own
      // rendering. Wait for an actual quiet period instead of a fixed delay;
      // a redraw loop never reaches one.
      let settled = updates;
      let quietSince = Date.now();
      const deadline = Date.now() + 5000;
      let quiet = false;
      while (Date.now() < deadline) {
        await Zotero.Promise.delay(50);
        if (updates !== settled) {
          settled = updates;
          quietSince = Date.now();
        } else if (Date.now() - quietSince >= 900) {
          quiet = true;
          break;
        }
      }
      assert.isTrue(quiet, "Layout observation must settle instead of redrawing forever");
      assert.isAbove(settled, 0, "Observing must refresh the view at least once");
      await Zotero.Promise.delay(400);
      assert.equal(
        updates,
        settled,
        "Rendering the annotation overlay must not retrigger observation",
      );
      cleanupReadingLayout(doc);
      const stopped = updates;
      doc.querySelector('[data-ref-path="0"]')!.textContent += " More text after cleanup.";
      await Zotero.Promise.delay(150);
      assert.equal(updates, stopped);
    } finally {
      cleanupReadingLayout(doc);
      view._handleViewUpdate = original;
    }
  });

  nativeTest("restores the page after a paginated layout refresh", async function () {
    const originalGetPage = view._getVisiblePageIndex;
    const originalNavigate = view.navigate;
    let reads = 0;
    const navigations: number[] = [];
    // First read is the pre-refresh snapshot, later reads are the post-reflow
    // position. A real column reflow can move the visible page.
    view._getVisiblePageIndex = () => (reads++ === 0 ? 3 : 5);
    view.navigate = (location: any) => {
      if (Number.isInteger(location?.pageIndex)) navigations.push(location.pageIndex);
    };
    doc.body.classList.add("flow-mode-paginated");
    try {
      observeReadingLayout(view, doc);
      await Zotero.Promise.delay(400);
      assert.deepEqual(
        navigations,
        [3],
        "A reflow must send the paginated reader back to the page it was on",
      );
    } finally {
      doc.body.classList.remove("flow-mode-paginated");
      cleanupReadingLayout(doc);
      view._getVisiblePageIndex = originalGetPage;
      view.navigate = originalNavigate;
    }
  });

  nativeTest("copies source typography onto translation blocks when enabled", async function () {
    const pref = "extensions.zotero.interlinear.reader.followSourceStyle";
    const source = doc.querySelector('[data-ref-path="0"]') as HTMLElement;
    const block = doc.createElement("div");
    block.className = "interlinear-translation";
    block.dataset.sourceRefPath = "0";
    block.textContent = "译文";
    source.after(block);
    try {
      Zotero.Prefs.set(pref, true, true);
      refreshTranslationStyles();
      assert.isNotEmpty(block.style.fontSize, "Font size must follow the source");
      assert.isNotEmpty(block.style.lineHeight, "Line height must follow the source");
      assert.isNotEmpty(block.style.textAlign, "Alignment must follow the source");

      Zotero.Prefs.set(pref, false, true);
      refreshTranslationStyles();
      assert.equal(block.style.fontSize, "", "Turning the switch off clears inline typography");
    } finally {
      block.remove();
      Zotero.Prefs.clear(pref, true);
      refreshTranslationStyles();
    }
  });

  nativeTest("keeps native highlights aligned when hiding and re-showing translations", async function () {
    const enginePref = "extensions.zotero.interlinear.engine";
    const batchPref = "extensions.zotero.interlinear.maxBatchParagraphs";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousBatch = Zotero.Prefs.get(batchPref, true);
    const previousRequest = Zotero.HTTP.request;
    const previousSDT = (Zotero as any).SDT;

    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "google", true);
      Zotero.Prefs.set(batchPref, 1, true);
      (Zotero as any).SDT = { ensure: async () => undefined };
      (Zotero.HTTP as any).request = async () => ({
        status: 200,
        response: [[["对齐测试译文。", "", null, null]]],
      });

      await toggleBilingualReading(reader);
      assert.isBelow(alignmentError(), 2, "Inserted translations must stay aligned");
      assert.isAbove(doc.querySelectorAll(".interlinear-translation").length, 0);

      await toggleBilingualReading(reader);
      assert.equal(doc.querySelector("#sdt-content")?.getAttribute("data-interlinear-hidden"), "true");
      assert.isBelow(alignmentError(), 2, "Hiding must recalculate native highlight coordinates");

      await toggleBilingualReading(reader);
      assert.isNull(doc.querySelector("#sdt-content")?.getAttribute("data-interlinear-hidden"));
      assert.isBelow(alignmentError(), 2, "Re-showing must recalculate highlight coordinates again");
      assert.equal(
        view._annotations[0].position.rects[0][1],
        690,
        "Stored PDF coordinates stay unchanged across hide/show",
      );
    } finally {
      cleanupBilingualReader(reader);
      clearTranslationCache();
      (Zotero as any).SDT = previousSDT;
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousBatch === undefined) Zotero.Prefs.clear(batchPref, true);
      else Zotero.Prefs.set(batchPref, previousBatch, true);
    }
  });
});

// The suites above use a two-paragraph fixture, which cannot scroll. This one
// uses a real multi-page PDF so the reader has a genuine scroll/column range:
// it is the closest automated stand-in for "drag the scrollbar halfway down,
// then let translations stream in".
function longSamplePDF(pageCount = 4, linesPerPage = 24): string {
  const line = (page: number, index: number) =>
    `Paragraph ${page + 1}.${index + 1} keeps a stable position while translations are inserted around it.`;
  const streamFor = (page: number) =>
    [
      "BT",
      "/F1 11 Tf",
      "50 750 Td",
      "16 TL",
      ...Array.from({ length: linesPerPage }, (_, index) => `(${line(page, index)}) Tj T*`),
      "ET",
    ].join("\n");
  const pageObjectNumbers = Array.from({ length: pageCount }, (_, index) => 3 + index);
  const contentObjectNumbers = Array.from(
    { length: pageCount },
    (_, index) => 3 + pageCount + index,
  );
  const fontObjectNumber = 3 + pageCount * 2;
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageObjectNumbers
      .map((number) => `${number} 0 R`)
      .join(" ")}] /Count ${pageCount} >>`,
  ];
  for (let page = 0; page < pageCount; page += 1) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjectNumber} 0 R >> >> /Contents ${contentObjectNumbers[page]} 0 R >>`,
    );
  }
  for (let page = 0; page < pageCount; page += 1) {
    const stream = streamFor(page);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  return pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

describe("long document scroll stability", function () {
  this.timeout(90000);
  let attachment: any;
  let reader: any;
  let view: any;
  let doc: Document;
  let temporaryFile: any;

  before(async function () {
    try {
      temporaryFile = Zotero.getTempDirectory();
      temporaryFile.append(`bilingual-long-layout-${Date.now()}.pdf`);
      await Zotero.File.putContentsAsync(temporaryFile, longSamplePDF());
      attachment = await Zotero.Attachments.importFromFile({ file: temporaryFile });
      reader = await Zotero.Reader.open(attachment.id);
      await reader._initPromise;
      const internal = reader._internalReader;
      await internal._primaryView.initializedPromise;
      await internal._setReadingMode(true, true);
      view = internal._primarySDTView;
      await view.initializedPromise;
      doc = view._iframeDocument;
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (doc.querySelectorAll("#sdt-content > [data-ref-path]").length >= 12) break;
        await Zotero.Promise.delay(100);
      }
      await Zotero.Promise.delay(300);
    } catch (error: any) {
      assert.fail(`Long reading-mode fixture: ${String(error)}\n${error?.stack || ""}`);
    }
  });

  after(async function () {
    if (doc) cleanupReadingLayout(doc);
    if (reader) await reader.close();
    if (attachment) await attachment.eraseTx();
    if (temporaryFile?.exists()) temporaryFile.remove(false);
    // Let Zotero finish tearing the extra reader down before the next suite
    // installs its own reader registry snapshot.
    await Zotero.Promise.delay(500);
  });

  function blocks(): HTMLElement[] {
    return Array.from(
      doc.querySelectorAll("#sdt-content > [data-ref-path]"),
    ) as HTMLElement[];
  }

  function topVisibleBlock(): { element: HTMLElement; top: number } | null {
    for (const element of blocks()) {
      const rect = element.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > 0) return { element, top: rect.top };
    }
    return null;
  }

  function insertAround(anchor: HTMLElement, count: number): HTMLElement[] {
    const inserted: HTMLElement[] = [];
    for (let index = 0; index < count; index += 1) {
      const block = doc.createElement("div");
      block.className = "interlinear-translation";
      block.dataset.sourceRefPath = anchor.dataset.refPath || "0";
      block.style.cssText = "height:110px;margin:6px 0";
      block.textContent = `译文 ${index + 1}`;
      anchor.before(block);
      inserted.push(block);
    }
    return inserted;
  }

  nativeTest(
    "keeps the reading position while blocks stream into a long document",
    async function () {
      assert.isAbove(blocks().length, 3, "The fixture must produce a multi-block document");
      observeReadingLayout(view, doc);
      const paginated = doc.body.classList.contains("flow-mode-paginated");
      try {
        let beforePage: number | null = null;
        let before: { element: HTMLElement; top: number } | null = null;
        if (paginated) {
          view.navigate({ pageIndex: 2 }, { behavior: "instant", skipHistory: true });
          await Zotero.Promise.delay(300);
          beforePage = view._getVisiblePageIndex();
          assert.isNotNull(beforePage, "Paginated fixture must expose a page index");
        } else {
          doc.defaultView.scrollTo(0, 1400);
          await Zotero.Promise.delay(250);
          before = topVisibleBlock();
          assert.exists(before, "The scrolled fixture must keep a block in view");
        }

        const anchor = before?.element || topVisibleBlock()?.element;
        assert.exists(anchor, "A paragraph must be visible before inserting");
        const inserted = insertAround(anchor!, 6);
        // Also stream into a paragraph far below: finished blocks keep arriving.
        const tail = blocks()[blocks().length - 1];
        insertAround(tail, 4);
        await Zotero.Promise.delay(800);

        assert.equal(
          doc.querySelectorAll(".interlinear-translation").length,
          inserted.length + 4,
          "All inserted blocks must stay in the document",
        );

        if (paginated) {
          const afterPage = view._getVisiblePageIndex();
          assert.equal(
            afterPage,
            beforePage,
            "A column reflow must not move the reader to another page",
          );
        } else {
          const after = anchor!.getBoundingClientRect().top;
          assert.isBelow(
            Math.abs(after - before!.top),
            4,
            `The anchored paragraph must stay put (moved ${after - before!.top}px)`,
          );
        }
      } finally {
        for (const block of Array.from(
          doc.querySelectorAll(".interlinear-translation"),
        ) as HTMLElement[]) {
          block.remove();
        }
        cleanupReadingLayout(doc);
        await Zotero.Promise.delay(200);
      }
    },
  );
});
