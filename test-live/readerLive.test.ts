import { assert } from "chai";
import {
  cleanupBilingualReader,
  toggleBilingualReading,
} from "../src/bilingualReader";
import { cleanupReadingLayout } from "../src/readingLayout";
import { clearTranslationCache } from "../src/translationCache";

// Live end-to-end probe: a real Zotero reading-mode view, real scrolling, and
// the real MyMemory endpoint (no mock HTTP anywhere). It is skipped unless
// INTERLINEAR_LIVE_READER=1 is set for `npm run test:e2e`, because it spends
// the anonymous free quota and depends on network reachability.
const LIVE_PREF = "extensions.zotero.interlinear.test.liveReader";
const PARAGRAPHS = 8;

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

function liveStructure(count: number) {
  const sentences = [
    "Retrieval augmented generation couples a retriever with a language model.",
    "The reader must keep its scroll position while translations stream in.",
    "A paginated layout rebuild should not move the current page.",
    "Splitting the view mirrors translations into both panes.",
    "Batching requests lowers the number of network round trips.",
    "Alignment failures surface as a visible error instead of silent drift.",
    "The cache key includes the engine, language pair and glossary hash.",
    "Unfinished paragraphs pause instead of painting the whole document red.",
  ];
  return {
    metadata: { processor: { type: "pdf" }, languages: ["en"] },
    catalog: { outline: [], pages: [] },
    content: Array.from({ length: count }, (_, index) => ({
      type: "paragraph",
      content: [{ text: `${sentences[index % sentences.length]} Variation ${index + 1}.` }],
    })),
  };
}

describe("live reader x real MyMemory", function () {
  this.timeout(180000);
  let attachment: any;
  let reader: any;
  let doc: Document;
  let temporaryFile: any;

  before(async function () {
    if (!Zotero.Prefs.get(LIVE_PREF, true)) {
      this.skip();
    }
    try {
      temporaryFile = Zotero.getTempDirectory();
      temporaryFile.append(`bilingual-live-${Date.now()}.pdf`);
      await Zotero.File.putContentsAsync(temporaryFile, longSamplePDF());
      attachment = await Zotero.Attachments.importFromFile({ file: temporaryFile });
      reader = await Zotero.Reader.open(attachment.id);
      await reader._initPromise;
      const internal = reader._internalReader;
      await internal._primaryView.initializedPromise;
      internal._sdt = Components.utils.cloneInto(
        {
          structure: liveStructure(PARAGRAPHS),
          mapper: {
            sourceToSDTPosition: () =>
              Components.utils.cloneInto({ start: [0, 0, 0], end: [0, 0, 10] }, reader._iframeWindow),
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
      const view = internal._primarySDTView;
      await view.initializedPromise;
      doc = view._iframeDocument;

      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (doc.querySelectorAll("#sdt-content p[data-ref-path]").length >= PARAGRAPHS) break;
        await Zotero.Promise.delay(100);
      }
      assert.equal(
        doc.querySelectorAll("#sdt-content p[data-ref-path]").length,
        PARAGRAPHS,
        "The live fixture must render every paragraph",
      );
    } catch (error: any) {
      assert.fail(`Live reader fixture: ${String(error)}\n${error?.stack || ""}`);
    }
  });

  after(async function () {
    if (doc) cleanupReadingLayout(doc);
    if (reader) {
      try {
        cleanupBilingualReader(reader);
      } catch (_) {
        // The view may already be gone.
      }
      await reader.close();
    }
    if (attachment) await attachment.eraseTx();
    if (temporaryFile?.exists()) temporaryFile.remove(false);
    await Zotero.Promise.delay(500);
  });

  it("finishes a real translation run while the reader keeps scrolling", async function () {
    const enginePref = "extensions.zotero.interlinear.engine";
    const sourcePref = "extensions.zotero.interlinear.language.source";
    const targetPref = "extensions.zotero.interlinear.language.target";
    const previous = {
      engine: Zotero.Prefs.get(enginePref, true),
      source: Zotero.Prefs.get(sourcePref, true),
      target: Zotero.Prefs.get(targetPref, true),
    };
    Zotero.Prefs.set(enginePref, "mymemory", true);
    Zotero.Prefs.set(sourcePref, "en", true);
    Zotero.Prefs.set(targetPref, "zh-CN", true);
    clearTranslationCache();

    try {
      const run = toggleBilingualReading(reader);
      const scrollDeadline = Date.now() + 3000;
      let step = 0;
      while (Date.now() < scrollDeadline) {
        step += 1;
        try {
          doc.defaultView.scrollTo(0, (step * 173) % 2600);
          doc.dispatchEvent(new (doc.defaultView as any).Event("scroll"));
        } catch (_) {
          // Ignore a torn-down view while scrolling during the run.
        }
        await Zotero.Promise.delay(60);
      }
      await run;

      const blocks = Array.from(doc.querySelectorAll(".interlinear-translation"));
      const done = blocks.filter(
        (block) => (block as HTMLElement).dataset.state === "done",
      ).length;
      const failed = blocks.filter(
        (block) => (block as HTMLElement).dataset.state === "error",
      ).length;
      const paused = blocks.filter(
        (block) => (block as HTMLElement).dataset.state === "paused",
      ).length;
      const scrollTop = Number(doc.defaultView.scrollY || 0);

      assert.equal(blocks.length, PARAGRAPHS, "Every paragraph must own a block");
      assert.equal(failed + paused, 0, `A live run must not end red or paused (${failed} error, ${paused} paused)`);
      assert.equal(done, PARAGRAPHS, "Every paragraph must finish");
      assert.isAbove(scrollTop, 100, "The run must not reset the reader to the top");
      for (const block of blocks) {
        assert.isNotEmpty(
          (block.textContent || "").trim(),
          "Every finished block must carry the real translation",
        );
      }
    } finally {
      clearTranslationCache();
      for (const [key, value] of [
        [enginePref, previous.engine],
        [sourcePref, previous.source],
        [targetPref, previous.target],
      ] as Array<[string, unknown]>) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value, true);
      }
    }
  });
});
