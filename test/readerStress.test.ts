import { assert } from "chai";
import {
  cleanupBilingualReader,
  toggleBilingualReading,
} from "../src/bilingualReader";
import { cleanupReadingLayout, observeReadingLayout } from "../src/readingLayout";
import { clearTranslationCache } from "../src/translationCache";

// A high-volume, real-reader stress suite. The fixture is a genuine SDT view in
// Zotero's own iframe, so every insert goes through the real renderer, the real
// flow/annotation invalidation and the real scroll listeners. Only the PDF ->
// SDT step and the HTTP backend are stood in for, because those are the two
// parts that need a copyrighted paper and a paid key.
const PARAGRAPHS = 120;
const BATCH = 8;

function longStructure(count: number) {
  return {
    metadata: { processor: { type: "pdf" }, languages: ["en"] },
    catalog: { outline: [], pages: [] },
    content: Array.from({ length: count }, (_, index) => ({
      type: "paragraph",
      content: [
        {
          text:
            `Paragraph ${index + 1}. ` +
            "Retrieval-augmented generation combines a retriever with a generator, " +
            "and the reading position must stay where the user left it. ".repeat(2),
        },
      ],
    })),
  };
}

describe("reader stress: real SDT view under streaming inserts", function () {
  this.timeout(240000);
  let attachment: any;
  let reader: any;
  let view: any;
  let doc: Document;
  let temporaryFile: any;

  before(async function () {
    try {
      temporaryFile = Zotero.getTempDirectory();
      temporaryFile.append(`bilingual-stress-${Date.now()}.pdf`);
      const stream = "BT /F1 12 Tf 50 700 Td (Stress host page.) Tj ET";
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
      pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      await Zotero.File.putContentsAsync(temporaryFile, pdf);

      attachment = await Zotero.Attachments.importFromFile({ file: temporaryFile });
      reader = await Zotero.Reader.open(attachment.id);
      await reader._initPromise;
      const internal = reader._internalReader;
      await internal._primaryView.initializedPromise;
      internal._sdt = Components.utils.cloneInto(
        {
          structure: longStructure(PARAGRAPHS),
          mapper: {
            sourceToSDTPosition: () =>
              Components.utils.cloneInto(
                { start: [0, 0, 0], end: [0, 0, 10] },
                reader._iframeWindow,
              ),
            sdtToSourcePosition: () =>
              Components.utils.cloneInto(
                { pageIndex: 0, rects: [[50, 690, 120, 705]] },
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

      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (doc.querySelectorAll("#sdt-content > [data-ref-path]").length >= PARAGRAPHS) break;
        await Zotero.Promise.delay(100);
      }
      assert.equal(
        doc.querySelectorAll("#sdt-content > [data-ref-path]").length,
        PARAGRAPHS,
        "The stress fixture must render every paragraph",
      );
    } catch (error: any) {
      assert.fail(`Stress fixture: ${String(error)}\n${error?.stack || ""}`);
    }
  });

  after(async function () {
    if (doc) cleanupReadingLayout(doc);
    if (reader) {
      try {
        cleanupBilingualReader(reader);
      } catch (_) {
        // The view may already be gone after the stress run.
      }
      await reader.close();
    }
    if (attachment) await attachment.eraseTx();
    if (temporaryFile?.exists()) temporaryFile.remove(false);
    await Zotero.Promise.delay(500);
  });

  afterEach(async function () {
    clearTranslationCache();
    for (const block of Array.from(
      doc.querySelectorAll(".interlinear-translation"),
    ) as HTMLElement[]) {
      block.remove();
    }
    cleanupReadingLayout(doc);
    await Zotero.Promise.delay(100);
  });

  function installFastBackend(): { requests: () => number } {
    let requests = 0;
    (Zotero.HTTP as any).request = async (
      _method: string,
      _url: string,
      options: any,
    ) => {
      requests += 1;
      const texts = new URLSearchParams(String(options?.body || "")).getAll("q");
      // Keep a small, realistic latency so inserts interleave with scrolling.
      await Zotero.Promise.delay(8 + (requests % 5) * 4);
      return {
        status: 200,
        response: JSON.stringify(
          texts.map((text) => [[[`译文：${text.slice(0, 18)}`, text, null, null]]]),
        ),
      };
    };
    return { requests: () => requests };
  }

  it("translates 120 paragraphs while the reader pages and scrolls", async function () {
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = (Zotero.HTTP as any).request;
    const backend = installFastBackend();
    Zotero.Prefs.set(enginePref, "google", true);
    Zotero.Prefs.set("extensions.zotero.interlinear.maxBatchParagraphs", BATCH, true);
    Zotero.Prefs.set("extensions.zotero.interlinear.maxConcurrent", 2, true);
    Zotero.Prefs.set("extensions.zotero.interlinear.requestGapMs", 0, true);
    clearTranslationCache();

    let refreshes = 0;
    const originalUpdate = view._handleViewUpdate;
    view._handleViewUpdate = (...args: any[]) => {
      refreshes += 1;
      return originalUpdate.apply(view, args);
    };

    const started = Date.now();
    try {
      const run = toggleBilingualReading(reader);
      const scrollDeadline = Date.now() + 1500;
      let step = 0;
      while (Date.now() < scrollDeadline) {
        step += 1;
        try {
          if (doc.body.classList.contains("flow-mode-paginated")) {
            view.navigate({ pageIndex: step % 3 }, { behavior: "instant", skipHistory: true });
          } else {
            doc.defaultView.scrollTo(0, (step * 137) % 4000);
          }
          doc.dispatchEvent(new (doc.defaultView as any).Event("scroll"));
        } catch (_) {
          // A torn-down view during the stress loop is not a failure here.
        }
        await Zotero.Promise.delay(40);
      }
      await run;

      const done = doc.querySelectorAll(
        `.interlinear-translation[data-state="done"]`,
      ).length;
      const blocks = Array.from(doc.querySelectorAll(".interlinear-translation"));
      const states = blocks.reduce<Record<string, number>>((acc, block) => {
        const key = String((block as HTMLElement).dataset.state);
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {});
      console.log(
        "[stress] blocks", blocks.length, "states", JSON.stringify(states),
        "requests", backend.requests(),
        "sources", doc.querySelectorAll("#sdt-content p[data-ref-path]").length,
        "notice", doc.querySelector("[class*=interlinear][class*=notice]")?.textContent || "none",
      );
      const firstError = blocks.find(
        (block) => (block as HTMLElement).dataset.state === "error",
      ) as HTMLElement | undefined;
      const elapsed = Date.now() - started;
      assert.equal(
        done,
        PARAGRAPHS,
        `Every paragraph must finish (got ${done}/${PARAGRAPHS}) ` +
          `blocks=${blocks.length} states=${JSON.stringify(states)} ` +
          `requests=${backend.requests()} sources=${doc.querySelectorAll("#sdt-content p[data-ref-path]").length} ` +
          `error="${(firstError?.textContent || "").slice(0, 120)}"`,
      );
      assert.isAbove(backend.requests(), 0, "The backend must be exercised");
      assert.isBelow(
        refreshes,
        PARAGRAPHS + 5,
        `Layout refreshes must be coalesced, got ${refreshes} for ${PARAGRAPHS} paragraphs`,
      );
      assert.isBelow(elapsed, 120000, `The stress run took ${elapsed}ms`);

      // A second pass must be served from the cache, not the network.
      const requestsBeforeReplay = backend.requests();
      await toggleBilingualReading(reader);
      await toggleBilingualReading(reader);
      assert.equal(
        backend.requests(),
        requestsBeforeReplay,
        "Reopening the translation must reuse the cached translations",
      );
    } finally {
      view._handleViewUpdate = originalUpdate;
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("toggles hidden and shown eight times without duplicating or losing blocks", async function () {
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = (Zotero.HTTP as any).request;
    installFastBackend();
    Zotero.Prefs.set(enginePref, "google", true);
    Zotero.Prefs.set("extensions.zotero.interlinear.maxBatchParagraphs", 16, true);
    clearTranslationCache();

    try {
      await toggleBilingualReading(reader);
      assert.equal(
        doc.querySelectorAll(".interlinear-translation").length,
        PARAGRAPHS,
        "The first run must insert every block",
      );
      assert.equal(
        doc.querySelectorAll('.interlinear-translation[data-state="done"]').length,
        PARAGRAPHS,
        "The first run must finish every block",
      );

      const content = doc.querySelector("#sdt-content") as HTMLElement;
      for (let cycle = 0; cycle < 8; cycle += 1) {
        await toggleBilingualReading(reader);
        assert.equal(content.dataset.interlinearHidden, "true", `Cycle ${cycle + 1}: hide flag`);
        assert.equal(
          doc.querySelectorAll(".interlinear-translation").length,
          PARAGRAPHS,
          `Cycle ${cycle + 1}: hiding must not delete or duplicate blocks`,
        );

        await toggleBilingualReading(reader);
        assert.notEqual(content.dataset.interlinearHidden, "true", `Cycle ${cycle + 1}: show flag`);
        assert.equal(
          doc.querySelectorAll(".interlinear-translation").length,
          PARAGRAPHS,
          `Cycle ${cycle + 1}: showing must not delete or duplicate blocks`,
        );
      }

      const refPaths = new Set(
        Array.from(doc.querySelectorAll(".interlinear-translation")).map(
          (block) => (block as HTMLElement).dataset.sourceRefPath,
        ),
      );
      assert.equal(refPaths.size, PARAGRAPHS, "Every paragraph owns exactly one block");
      assert.equal(
        doc.querySelectorAll('.interlinear-translation[data-state="done"]').length,
        PARAGRAPHS,
        "Completed translations must survive the toggle cycles",
      );
    } finally {
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("coalesces 100 direct block insertions into a small number of refreshes", async function () {
    observeReadingLayout(view, doc);
    let refreshes = 0;
    const originalUpdate = view._handleViewUpdate;
    view._handleViewUpdate = (...args: any[]) => {
      refreshes += 1;
      return originalUpdate.apply(view, args);
    };
    try {
      const started = Date.now();
      for (let round = 0; round < 10; round += 1) {
        const inserted: HTMLElement[] = [];
        for (let index = 0; index < 10; index += 1) {
          const block = doc.createElement("div");
          block.className = "interlinear-translation";
          block.dataset.sourceRefPath = String(round * 10 + index);
          block.style.cssText = "height:90px;margin:4px 0";
          block.textContent = `stress ${round}-${index}`;
          doc.querySelector("#sdt-content")!.append(block);
          inserted.push(block);
        }
        await Zotero.Promise.delay(220);
        for (const block of inserted) block.remove();
        await Zotero.Promise.delay(220);
      }
      const elapsed = Date.now() - started;
      assert.isBelow(
        refreshes,
        40,
        `100 insertions/removals must coalesce, got ${refreshes} refreshes`,
      );
      assert.isBelow(elapsed, 30000, `Direct insertion stress took ${elapsed}ms`);
      assert.equal(
        doc.querySelectorAll(".interlinear-translation").length,
        0,
        "Every stress block must be removed",
      );
    } finally {
      view._handleViewUpdate = originalUpdate;
    }
  });
});


