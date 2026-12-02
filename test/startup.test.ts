import { assert } from "chai";
import { config } from "../package.json";
import {
  refreshDisplayModes,
  toggleBilingualReading,
  translateReaderParagraph,
  translateSelectedText,
} from "../src/bilingualReader";
import { attachReaderInteractions } from "../src/readerInteractions";
import { parseShortcut } from "../src/shortcut";
import { renderReaderToolbar } from "../src/readerToolbar";
import { clearTranslationCache } from "../src/translationCache";
import {
  getAppearance,
  getAppearancePresets,
  getCacheEngineTag,
  getDisplayMode,
  setAppearance,
  setAppearancePresets,
} from "../src/settings";
import { collectChatContext } from "../src/chatContext";
import { getChatProvider } from "../src/providers";
import { resetFreeBackends } from "../src/providers/free";
import { requestOpenAITranslation } from "../src/providers/openai";
import { getString } from "../src/utils/locale";
import {
  SECRET_PREFS,
  getSecret,
  getSecretStatus,
  initSecrets,
  isKeystoreAvailable,
  migratePlaintextSecrets,
  setSecret,
  whenSecretWritesSettled,
} from "../src/secrets";


/**
 * The settings pane now boots from a script registered through
 * `Zotero.PreferencePanes.register({ scripts })` (see hooks.ts), because
 * Zotero's baseline chrome CSP blocks inline event handlers. That script runs
 * before Zotero inserts the pane markup, so initialization is asynchronous and
 * tests must wait for the pane to report itself ready instead of assuming the
 * old inline `onload` already ran.
 */
async function waitForPrefsReady(win: Window | null): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const root = win?.document?.getElementById("interlinear-settings-root");
    if (root?.dataset.initialized === "true") return;
    await Zotero.Promise.delay(25);
  }
  throw new Error("settings pane did not finish initializing");
}

/**
 * The settings pane runs inside the bundled plugin, so its in-memory key cache
 * is a different module instance from the one these tests import. Observe the
 * persisted value instead: ciphertext with the OS key store prefix.
 */
async function waitForStoredSecret(prefKey: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = String(Zotero.Prefs.get(prefKey, true) || "");
    if (value) return value;
    await Zotero.Promise.delay(50);
  }
  return "";
}

/**
 * Guard the reporter channel. The scaffold's mocha reporter posts results to
 * `http://localhost:<port>/update` through `Zotero.HTTP.request`; tests replace
 * that function with doubles. If a test hangs while its double is installed,
 * the timeout "fail" event would also travel through the double,
 * `JSON.parse(undefined)` would throw inside the reporter, and the runner would
 * never receive the "end" event — the whole test process would hang forever
 * (this exact hang froze CI twice). Intercept every assignment and route only
 * the reporter's `/update` endpoint to the real implementation. Matching all
 * localhost traffic would break the Ollama/OpenAI providers, whose default
 * endpoints live on 127.0.0.1:11434 and must reach the test double.
 */
before(function () {
  const HTTP = Zotero.HTTP as any;
  const real = HTTP.request;
  const wrapped = Symbol("wrappedHttpRequest");
  let current: (...args: any[]) => any = real;
  const isReporter = (value: unknown): boolean =>
    /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/update(?:\?.*)?$/u.test(String(value));
  const wrap = (fn: (...args: any[]) => any) => {
    const wrapper = (...args: any[]) => {
      if (args.some((arg) => isReporter(arg))) return real.call(HTTP, ...args);
      return fn.call(HTTP, ...args);
    };
    (wrapper as any)[wrapped] = fn;
    return wrapper;
  };
  Object.defineProperty(HTTP, "request", {
    configurable: true,
    get() {
      return current;
    },
    set(fn: (...args: any[]) => any) {
      if (typeof fn !== "function") {
        current = real;
        return;
      }
      // Tests save `Zotero.HTTP.request` before replacing it and restore that
      // value later. Unwrap our own proxies so a restored value delegates to
      // the original double instead of calling itself.
      current = fn[wrapped] || wrap(fn);
    },
  });
});

/**
 * Provider tests double `Zotero.HTTP.request` and assert the form-encoded
 * Google POST, so they pin the free backend to auto rotation. `beforeEach`
 * also drops cooldowns left by an earlier test; otherwise a pinned default
 * such as MyMemory can re-enter the chain mid-test and answer with a GET that
 * has no body.
 */
beforeEach(function () {
  Zotero.Prefs.set("extensions.zotero.interlinear.free.backend", "auto", true);
  resetFreeBackends();
});

describe("startup", function () {
  it("should have plugin instance defined", function () {
    assert.isNotEmpty(Zotero[config.addonInstance]);
  });

  it("should register the preferences pane", function () {
    const pane = Zotero.PreferencePanes.pluginPanes.find(
      (entry) => entry.id === "interlinear-preferences",
    );

    assert.exists(pane);
    assert.equal(pane?.pluginID, config.addonID);
    assert.match(pane?.src || "", /content\/preferences\.xhtml$/u);
  });

  it("should load the preferences controls", async function () {
    this.timeout(10000);
    const modePref = "extensions.zotero.interlinear.displayMode";
    const previousMode = Zotero.Prefs.get(modePref, true);
    // A reused test profile may carry a saved layout from an earlier run.
    Zotero.Prefs.clear(modePref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-engine")) break;
        await Zotero.Promise.delay(50);
      }

      assert.exists(win?.document.getElementById("interlinear-engine"));
      const engine = win?.document.getElementById(
        "interlinear-engine",
      ) as HTMLSelectElement | null;
      const skipLastPages = win?.document.getElementById(
        "interlinear-skip-last-pages",
      ) as HTMLInputElement | null;

      assert.deepEqual(
        Array.from(engine?.options || []).map((option) => option.value),
        ["google", "openai", "claude", "gemini", "ollama"],
      );
      assert.equal(engine?.value, "google");
      assert.equal(skipLastPages?.value, "1");
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-introduction")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-privacy-notice")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      const sourceLanguage = win?.document.getElementById(
        "interlinear-source-language",
      ) as HTMLSelectElement | null;
      const targetLanguage = win?.document.getElementById(
        "interlinear-target-language",
      ) as HTMLSelectElement | null;
      assert.equal(sourceLanguage?.options.length, 14);
      assert.equal(targetLanguage?.options.length, 13);
      assert.equal(sourceLanguage?.value, "auto");
      assert.equal(targetLanguage?.value, "zh-CN");
      const displayMode = win?.document.getElementById(
        "interlinear-display-mode",
      ) as HTMLSelectElement | null;
      assert.deepEqual(
        Array.from(displayMode?.options || []).map((option) => option.value),
        ["top-bottom", "side-by-side", "target-only", "source-only"],
      );
      assert.equal(displayMode?.value, "side-by-side");
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-interaction-help")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      const shortcutEnabled = win?.document.getElementById(
        "interlinear-shortcut-enabled",
      ) as HTMLInputElement | null;
      const shortcut = win?.document.getElementById(
        "interlinear-shortcut",
      ) as HTMLInputElement | null;
      assert.isTrue(shortcutEnabled?.checked ?? false);
      assert.equal(shortcut?.value, "Alt+Enter");

      // The reader UX switches must exist, be labeled and default correctly.
      const hoverToggle = win?.document.getElementById(
        "interlinear-hover-highlight",
      ) as HTMLInputElement | null;
      const selectionToggle = win?.document.getElementById(
        "interlinear-selection-highlight",
      ) as HTMLInputElement | null;
      const syncTabsToggle = win?.document.getElementById(
        "interlinear-sync-tabs",
      ) as HTMLInputElement | null;
      const followSourceToggle = win?.document.getElementById(
        "interlinear-follow-source-style",
      ) as HTMLInputElement | null;
      assert.isTrue(hoverToggle?.checked ?? false);
      assert.isTrue(selectionToggle?.checked ?? false);
      assert.isFalse(syncTabsToggle?.checked ?? true);
      assert.isFalse(followSourceToggle?.checked ?? true);
      for (const id of [
        "interlinear-hover-highlight-label",
        "interlinear-selection-highlight-label",
        "interlinear-sync-tabs-label",
        "interlinear-follow-source-style-label",
      ]) {
        assert.isNotEmpty(
          win?.document
            .getElementById(id)
            ?.textContent?.replace(/\s+/gu, " ")
            .trim(),
        );
      }

      // Flipping the checkbox must persist immediately, not only on save.
      const hoverPref = "extensions.zotero.interlinear.reader.hoverHighlight";
      try {
        hoverToggle?.click();
        assert.isFalse(Zotero.Prefs.get(hoverPref, true) as boolean);
        hoverToggle?.click();
        assert.isTrue(Zotero.Prefs.get(hoverPref, true) as boolean);
      } finally {
        Zotero.Prefs.clear(hoverPref, true);
      }
      const followPref =
        "extensions.zotero.interlinear.reader.followSourceStyle";
      try {
        followSourceToggle?.click();
        assert.isTrue(Zotero.Prefs.get(followPref, true) as boolean);
        followSourceToggle?.click();
        assert.isFalse(Zotero.Prefs.get(followPref, true) as boolean);
      } finally {
        Zotero.Prefs.clear(followPref, true);
      }
      const googleBaseURL = win?.document.getElementById(
        "interlinear-google-base-url",
      ) as HTMLInputElement | null;
      assert.equal(googleBaseURL?.value, "https://translate.googleapis.com");
      assert.isFalse(
        win?.document.getElementById("interlinear-google-section")?.hidden ?? true,
      );
      const freeBackend = win?.document.getElementById(
        "interlinear-free-backend",
      ) as HTMLSelectElement | null;
      const googleCard = win?.document.getElementById(
        "interlinear-free-google-card",
      ) as HTMLElement | null;
      const clientField = win?.document.getElementById(
        "interlinear-free-client-field",
      ) as HTMLElement | null;
      const fallbackField = win?.document.getElementById(
        "interlinear-free-fallback-field",
      ) as HTMLElement | null;
      const backupDetails = win?.document.getElementById(
        "interlinear-free-backup-details",
      ) as HTMLDetailsElement | null;
      const myMemoryGroup = win?.document.getElementById(
        "interlinear-free-mymemory-group",
      ) as HTMLElement | null;
      const libreGroup = win?.document.getElementById(
        "interlinear-free-libre-group",
      ) as HTMLElement | null;
      const libreURL = win?.document.getElementById(
        "interlinear-free-libre-url",
      ) as HTMLInputElement | null;
      const libreKey = win?.document.getElementById(
        "interlinear-libre-api-key",
      ) as HTMLInputElement | null;

      if (freeBackend) {
        freeBackend.value = "auto";
        freeBackend.dispatchEvent(new win!.Event("change"));
      }
      assert.isFalse(googleCard?.hidden ?? true, "auto keeps the Google card visible");
      assert.isFalse(clientField?.hidden ?? true, "auto exposes the preferred pool");
      assert.isTrue(fallbackField?.hidden ?? false, "auto already falls back on its own");
      assert.isFalse(backupDetails?.open ?? true, "auto keeps the backup drawer closed");

      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-free-libre-help")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
        "the LibreTranslate card explains the service",
      );
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-free-libre-step1")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-free-libre-step2")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-free-libre-hint")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      assert.equal(
        (win?.document.getElementById(
          "interlinear-free-libre-key-link",
        ) as HTMLAnchorElement | null)?.href,
        "https://portal.libretranslate.com/",
      );
      assert.equal(
        (win?.document.getElementById(
          "interlinear-free-libre-quickstart-link",
        ) as HTMLAnchorElement | null)?.href,
        "https://docs.libretranslate.com/",
      );
      assert.exists(libreURL);
      assert.exists(libreKey);

      if (freeBackend) {
        freeBackend.value = "mymemory";
        freeBackend.dispatchEvent(new win!.Event("change"));
      }
      assert.isTrue(googleCard?.hidden ?? false, "pinning MyMemory hides Google fields");
      assert.isFalse(myMemoryGroup?.hidden ?? true, "the pinned service stays visible");
      assert.isTrue(backupDetails?.open ?? false, "the pinned service drawer opens");
      if (freeBackend) {
        freeBackend.value = "libretranslate";
        freeBackend.dispatchEvent(new win!.Event("change"));
      }
      assert.isFalse(libreGroup?.hidden ?? true, "pinning LibreTranslate reveals its card");
      assert.isTrue(googleCard?.hidden ?? false, "pinning LibreTranslate hides the Google card");
      if (freeBackend) {
        freeBackend.value = "auto";
        freeBackend.dispatchEvent(new win!.Event("change"));
      }
      assert.isTrue(
        win?.document.getElementById("interlinear-openai-section")?.hidden ?? true,
      );
      assert.isTrue(
        win?.document.getElementById("interlinear-claude-section")?.hidden ?? false,
      );
      assert.isTrue(
        win?.document.getElementById("interlinear-gemini-section")?.hidden ?? false,
      );
      assert.equal(
        (win?.document.getElementById("interlinear-claude-endpoint") as HTMLInputElement | null)
          ?.value,
        "https://api.anthropic.com/v1/messages",
      );
      assert.equal(
        (win?.document.getElementById("interlinear-claude-model") as HTMLInputElement | null)
          ?.value,
        "claude-sonnet-4-5",
      );
      assert.equal(
        (win?.document.getElementById("interlinear-gemini-base-url") as HTMLInputElement | null)
          ?.value,
        "https://generativelanguage.googleapis.com",
      );
      assert.equal(
        (win?.document.getElementById("interlinear-gemini-model") as HTMLInputElement | null)
          ?.value,
        "gemini-2.5-flash",
      );
      assert.exists(win?.document.getElementById("interlinear-test-claude"));
      assert.exists(win?.document.getElementById("interlinear-test-gemini"));
      const glossary = win?.document.getElementById(
        "interlinear-glossary",
      ) as HTMLTextAreaElement | null;
      assert.exists(glossary);
      assert.equal(glossary?.value, "");
      assert.isNotEmpty(
        win?.document
          .getElementById("interlinear-glossary-help")
          ?.textContent?.replace(/\s+/gu, " ")
          .trim(),
      );
      assert.exists(win?.document.getElementById("interlinear-glossary-import"));
      assert.exists(win?.document.getElementById("interlinear-glossary-export"));
      assert.notExists(win?.document.getElementById("interlinear-pdftranslate-section"));
      assert.notExists(win?.document.getElementById("interlinear-engine-pdftranslate"));
      assert.isFalse(
        Array.from(engine?.options || []).some((option) => option.value === "pdftranslate"),
      );
      assert.exists(win?.document.getElementById("interlinear-save"));
      assert.equal(
        (win?.document.getElementById("interlinear-github-link") as HTMLAnchorElement | null)
          ?.href,
        "https://github.com/Muanyan-mjq/zotero-interlinear",
      );
    } finally {
      win?.close();
      if (previousMode === undefined) Zotero.Prefs.clear(modePref, true);
      else Zotero.Prefs.set(modePref, previousMode as string, true);
    }
  });

  it("should switch the settings pane between five tabs", async function () {
    this.timeout(10000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) => win?.document.getElementById(id) as HTMLElement | null;
    const isHidden = (id: string) => byId(id)?.hidden ?? true;

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (byId("interlinear-settings-root")?.dataset.initialized === "true") break;
        await Zotero.Promise.delay(50);
      }

      const tabs = Array.from(
        win?.document.querySelectorAll(".interlinear-tab") || [],
      ) as HTMLElement[];
      assert.equal(tabs.length, 5);
      assert.equal(
        tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").length,
        1,
      );
      assert.isFalse(isHidden("interlinear-service-section"));
      assert.isTrue(isHidden("interlinear-appearance-section"));

      const root = byId("interlinear-settings-root");
      assert.isTrue(
        root?.contains(byId("interlinear-appearance-section")) ?? false,
        "every section must live inside the scoped root so preferences.css applies",
      );
      const card = win?.document.querySelector(
        "#interlinear-google-section .interlinear-card",
      ) as HTMLElement | null;
      assert.exists(card);
      // The stylesheet is injected as a processing instruction and can lag a
      // tick behind the pane markup; wait until it actually reaches the card.
      let cardStyle: CSSStyleDeclaration | null = null;
      for (let attempt = 0; attempt < 100; attempt++) {
        cardStyle = card && win ? win.getComputedStyle(card) : null;
        if (Number.parseFloat(cardStyle?.borderTopWidth || "0") > 0) break;
        await Zotero.Promise.delay(50);
      }
      assert.isAbove(
        Number.parseFloat(cardStyle?.borderTopWidth || "0"),
        0,
        "the settings CSS must reach the section cards",
      );

      byId("interlinear-tab-appearance")?.click();
      assert.equal(
        byId("interlinear-tab-appearance")?.getAttribute("aria-selected"),
        "true",
      );
      assert.isFalse(isHidden("interlinear-appearance-section"));
      assert.isTrue(isHidden("interlinear-service-section"));

      byId("interlinear-tab-display")?.click();
      assert.isFalse(isHidden("interlinear-display-mode-section"));
      assert.isFalse(isHidden("interlinear-interaction-section"));

      byId("interlinear-tab-advanced")?.click();
      assert.isFalse(isHidden("interlinear-page-section"));
      assert.isFalse(isHidden("interlinear-speed-section"));
      assert.isFalse(isHidden("interlinear-cache-section"));
      assert.isFalse(isHidden("interlinear-about-section"));

      byId("interlinear-tab-service")?.click();
      assert.isFalse(isHidden("interlinear-google-section"));
      assert.isTrue(isHidden("interlinear-openai-section"));
    } finally {
      win?.close();
    }
  });

  it("masks a stored key and clears it from the pane", async function () {
    this.timeout(15000);
    const pref = "extensions.zotero.interlinear.openai.apiKey";
    const previous = Zotero.Prefs.get(pref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) => win?.document.getElementById(id) as HTMLInputElement | null;

    try {
      const input = byId("interlinear-openai-api-key");
      const status = win?.document.getElementById("interlinear-openai-key-status");
      const clear = win?.document.getElementById("interlinear-openai-key-clear");
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement | null;
      assert.exists(input);
      assert.exists(status);
      assert.exists(clear);
      assert.exists(save);

      input!.value = "sk-test-000111222333444555";
      save!.click();
      await waitForStoredSecret(pref);

      // The mask is applied after the (asynchronous) write is verified.
      for (let attempt = 0; attempt < 40; attempt++) {
        if (String(input!.value).startsWith("••••")) break;
        await Zotero.Promise.delay(100);
      }
      assert.match(String(input!.value), /^••••••••/u, "a stored key is shown masked");
      assert.equal(input!.dataset.masked, "true");
      assert.isNotEmpty(String(status!.textContent || "").trim());

      clear!.click();
      assert.equal(String(Zotero.Prefs.get(pref, true) || ""), "");
      assert.equal(input!.value, "");
    } finally {
      win?.close();
      if (previous === undefined) Zotero.Prefs.clear(pref, true);
      else Zotero.Prefs.set(pref, previous as string, true);
    }
  });

  it("sends the stored key, not the mask, when testing the connection", async function () {
    this.timeout(20000);
    const pref = "extensions.zotero.interlinear.openai.apiKey";
    const previous = Zotero.Prefs.get(pref, true);
    const originalRequest = (Zotero.HTTP as any).request;
    const sent: any[] = [];
    (Zotero.HTTP as any).request = async (_method: string, _url: string, options: any) => {
      sent.push(options);
      return {
        status: 200,
        statusText: "OK",
        responseType: "text",
        responseText: JSON.stringify({
          choices: [{ message: { content: "hi" } }],
        }),
        response: JSON.stringify({ choices: [{ message: { content: "hi" } }] }),
      };
    };

    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) => win?.document.getElementById(id) as HTMLInputElement | null;

    try {
      const input = byId("interlinear-openai-api-key");
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement | null;
      assert.exists(input);
      assert.exists(save);

      input!.value = "sk-test-000111222333444555";
      save!.click();
      assert.match(await waitForStoredSecret(pref), /^oskv1:/u);

      // Wait for the field to be re-masked, which is the state users click from.
      for (let attempt = 0; attempt < 40; attempt++) {
        if (String(input!.value).startsWith("••••")) break;
        await Zotero.Promise.delay(100);
      }
      assert.match(String(input!.value), /^••••/u);

      (win?.document.getElementById("interlinear-test-openai") as HTMLButtonElement | null)?.click();
      for (let attempt = 0; attempt < 40 && !sent.length; attempt++) {
        await Zotero.Promise.delay(100);
      }

      assert.isAbove(sent.length, 0, "the test button must issue a request");
      const auth = String(sent[0]?.headers?.Authorization || "");
      assert.include(auth, "sk-test-000111222333444555", "the real key must be sent");
      assert.notInclude(auth, "••••", "the mask must never be sent");
    } finally {
      (Zotero.HTTP as any).request = originalRequest;
      win?.close();
      if (previous === undefined) Zotero.Prefs.clear(pref, true);
      else Zotero.Prefs.set(pref, previous as string, true);
    }
  });

  it("should keep the previous font when an invalid custom stack is saved", async function () {
    this.timeout(10000);
    const fontPref = "extensions.zotero.interlinear.appearance.fontFamily";
    const v2Pref = "extensions.zotero.interlinear.appearance.v2";
    const previous = Zotero.Prefs.get(fontPref, true);
    const previousV2 = Zotero.Prefs.get(v2Pref, true);
    Zotero.Prefs.set(fontPref, "Georgia, serif", true);
    Zotero.Prefs.clear(v2Pref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-font-list")) break;
        await Zotero.Promise.delay(50);
      }
      const input = byId("interlinear-appearance-font-family");
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement | null;
      const status = win?.document.getElementById(
        "interlinear-settings-status",
      ) as HTMLElement | null;
      assert.exists(input);
      assert.exists(save);
      assert.exists(status);

      if (input) input.value = "Arial; color: red";
      input?.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
      input?.dispatchEvent(new (win as any).Event("blur", { bubbles: true }));
      save?.click();

      assert.equal(Zotero.Prefs.get(fontPref, true), "Georgia, serif");
      assert.equal(input?.value, "Georgia, serif");
      assert.equal(status?.dataset.state, "warning");
      assert.isNotEmpty((status?.textContent || "").trim());
    } finally {
      win?.close();
      if (previous === undefined) Zotero.Prefs.clear(fontPref, true);
      else Zotero.Prefs.set(fontPref, previous, true);
      if (previousV2 === undefined) Zotero.Prefs.clear(v2Pref, true);
      else Zotero.Prefs.set(v2Pref, previousV2, true);
    }
  });

  it("should reveal and hide API keys in the settings pane", async function () {
    this.timeout(10000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-openai-api-key")) break;
        await Zotero.Promise.delay(50);
      }
      const input = win?.document.getElementById(
        "interlinear-openai-api-key",
      ) as HTMLInputElement | null;
      const toggle = win?.document.querySelector(
        '.interlinear-secret-toggle[data-target="interlinear-openai-api-key"]',
      ) as HTMLButtonElement | null;
      assert.exists(input);
      assert.exists(toggle);
      assert.equal(input?.type, "password");
      assert.isNotEmpty((toggle?.textContent || "").trim());

      toggle?.click();
      assert.equal(input?.type, "text");
      assert.equal(toggle?.getAttribute("aria-pressed"), "true");
      toggle?.click();
      assert.equal(input?.type, "password");
      assert.equal(toggle?.getAttribute("aria-pressed"), "false");
    } finally {
      win?.close();
    }
  });

  it("should render every reader toolbar icon once without post-render DOM rewrites", function () {
    const modePref = "extensions.zotero.interlinear.displayMode";
    const previousMode = Zotero.Prefs.get(modePref, true);
    Zotero.Prefs.set(modePref, "top-bottom", true);
    try {
      const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("toolbar-test");
      const reader = { type: "pdf", itemID: 2147483644 };
      const append = (...elements: HTMLElement[]) => doc.body.append(...elements);

      renderReaderToolbar({ reader, doc, append });
      renderReaderToolbar({ reader, doc, append });

      assert.equal(doc.querySelectorAll(".interlinear-toolbar-button").length, 1);
      assert.equal(doc.querySelectorAll(".interlinear-display-button").length, 1);
      assert.equal(doc.querySelectorAll(".interlinear-refresh-button").length, 1);
      assert.equal(doc.querySelectorAll(".interlinear-export-button").length, 1);
      const toggle = doc.querySelector(".interlinear-toolbar-button");
      assert.equal(toggle?.textContent, "");
      const toggleIcon = toggle?.querySelector("img") as HTMLImageElement | null;
      assert.exists(toggleIcon);
      assert.match(String(toggleIcon?.src), /^data:image\/png;base64,/);
      assert.equal(toggleIcon?.style.width, "16px");
      assert.equal(toggleIcon?.style.height, "16px");
      const display = doc.querySelector(".interlinear-display-button") as HTMLButtonElement | null;
      assert.equal(display?.textContent, "◫");
      assert.isNotEmpty(display?.title || "");
      assert.equal(display?.getAttribute("aria-label"), display?.title);
      assert.equal(display?.dataset.mode, "top-bottom");
      display?.dispatchEvent(
        new (Zotero.getMainWindow() as any).MouseEvent("click", {
          bubbles: true,
          cancelable: true,
        }),
      );
      assert.equal(getDisplayMode(), "side-by-side");
      assert.equal(display?.dataset.mode, "side-by-side");
      assert.notEqual(display?.title, "");
      assert.equal(doc.querySelector(".interlinear-export-button")?.textContent, "🖨️");
      assert.notExists(doc.querySelector(".interlinear-settings-button"));
      assert.notExists(doc.querySelector(".interlinear-wordwise-button"));
    } finally {
      if (previousMode === undefined) Zotero.Prefs.clear(modePref, true);
      else Zotero.Prefs.set(modePref, previousMode, true);
    }
  });

  it("should save the engine and trailing-page settings from Zotero preferences", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const skipPref = "extensions.zotero.interlinear.skipLastPages";
    const displayModePref = "extensions.zotero.interlinear.displayMode";
    const shortcutEnabledPref = "extensions.zotero.interlinear.interaction.shortcutEnabled";
    const shortcutPref = "extensions.zotero.interlinear.interaction.shortcut";
    const ollamaPromptPref = "extensions.zotero.interlinear.ollama.prompt";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousSkip = Zotero.Prefs.get(skipPref, true);
    const previousDisplayMode = Zotero.Prefs.get(displayModePref, true);
    const previousShortcutEnabled = Zotero.Prefs.get(shortcutEnabledPref, true);
    const previousShortcut = Zotero.Prefs.get(shortcutPref, true);
    const previousOllamaPrompt = Zotero.Prefs.get(ollamaPromptPref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-save")) break;
        await Zotero.Promise.delay(50);
      }

      const engine = win?.document.getElementById("interlinear-engine") as HTMLSelectElement;
      const skipLastPages = win?.document.getElementById(
        "interlinear-skip-last-pages",
      ) as HTMLInputElement;
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement;
      const displayMode = win?.document.getElementById(
        "interlinear-display-mode",
      ) as HTMLSelectElement;
      const shortcutEnabled = win?.document.getElementById(
        "interlinear-shortcut-enabled",
      ) as HTMLInputElement;
      const shortcut = win?.document.getElementById(
        "interlinear-shortcut",
      ) as HTMLInputElement;
      const ollamaPrompt = win?.document.getElementById(
        "interlinear-ollama-prompt",
      ) as HTMLTextAreaElement;

      engine.value = "ollama";
      engine.dispatchEvent(new win!.Event("change"));
      skipLastPages.value = "2";
      displayMode.value = "side-by-side";
      shortcutEnabled.checked = false;
      shortcut.value = "Ctrl+Shift+T";
      ollamaPrompt.value = "只输出译文，并保留 [[BRSEG_0000]] 标记。";
      save.click();

      assert.equal(Zotero.Prefs.get(enginePref, true), "ollama");
      assert.equal(Zotero.Prefs.get(skipPref, true), 2);
      assert.equal(Zotero.Prefs.get(displayModePref, true), "side-by-side");
      assert.isFalse(Zotero.Prefs.get(shortcutEnabledPref, true) as boolean);
      assert.equal(Zotero.Prefs.get(shortcutPref, true), "Ctrl+Shift+T");
      assert.equal(
        Zotero.Prefs.get(ollamaPromptPref, true),
        "只输出译文，并保留 [[BRSEG_0000]] 标记。",
      );
      const customPromptTag = getCacheEngineTag();
      assert.match(customPromptTag, /^ollama:/u);
      assert.notInclude(customPromptTag, "BRSEG");

      ollamaPrompt.value = "";
      save.click();
      assert.notEqual(getCacheEngineTag(), customPromptTag);
    } finally {
      win?.close();
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousSkip === undefined) Zotero.Prefs.clear(skipPref, true);
      else Zotero.Prefs.set(skipPref, previousSkip, true);
      if (previousDisplayMode === undefined) Zotero.Prefs.clear(displayModePref, true);
      else Zotero.Prefs.set(displayModePref, previousDisplayMode, true);
      if (previousShortcutEnabled === undefined) {
        Zotero.Prefs.clear(shortcutEnabledPref, true);
      } else {
        Zotero.Prefs.set(shortcutEnabledPref, previousShortcutEnabled, true);
      }
      if (previousShortcut === undefined) Zotero.Prefs.clear(shortcutPref, true);
      else Zotero.Prefs.set(shortcutPref, previousShortcut, true);
      if (previousOllamaPrompt === undefined) Zotero.Prefs.clear(ollamaPromptPref, true);
      else Zotero.Prefs.set(ollamaPromptPref, previousOllamaPrompt, true);
    }
  });

  it("should save Claude and Gemini provider settings from Zotero preferences", async function () {
    this.timeout(10000);
    const keys = [
      "extensions.zotero.interlinear.engine",
      "extensions.zotero.interlinear.claude.endpoint",
      "extensions.zotero.interlinear.claude.model",
      "extensions.zotero.interlinear.claude.apiKey",
      "extensions.zotero.interlinear.claude.temperature",
      "extensions.zotero.interlinear.claude.prompt",
      "extensions.zotero.interlinear.gemini.baseUrl",
      "extensions.zotero.interlinear.gemini.model",
      "extensions.zotero.interlinear.gemini.apiKey",
      "extensions.zotero.interlinear.gemini.temperature",
      "extensions.zotero.interlinear.gemini.prompt",
    ];
    const previous = new Map<string, unknown>(
      keys.map((key) => [key, Zotero.Prefs.get(key, true)] as [string, unknown]),
    );
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as
        | (HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement)
        | null;

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const root = win?.document.getElementById("interlinear-settings-root");
        if (root?.dataset.initialized === "true") break;
        await Zotero.Promise.delay(50);
      }

      const engine = byId("interlinear-engine");
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement;
      assert.exists(engine);
      assert.exists(save);

      if (engine) {
        engine.value = "claude";
        engine.dispatchEvent(new win!.Event("change"));
      }
      assert.isFalse(
        win?.document.getElementById("interlinear-claude-section")?.hidden ?? true,
      );
      assert.isTrue(
        win?.document.getElementById("interlinear-gemini-section")?.hidden ?? false,
      );
      assert.isTrue(
        win?.document.getElementById("interlinear-openai-section")?.hidden ?? false,
      );
      if (engine) {
        engine.value = "gemini";
        engine.dispatchEvent(new win!.Event("change"));
      }
      assert.isFalse(
        win?.document.getElementById("interlinear-gemini-section")?.hidden ?? true,
      );
      assert.isTrue(
        win?.document.getElementById("interlinear-claude-section")?.hidden ?? false,
      );
      if (engine) {
        engine.value = "claude";
        engine.dispatchEvent(new win!.Event("change"));
      }

      const values: Array<[string, string]> = [
        ["interlinear-claude-endpoint", "https://api.anthropic.com/v1"],
        ["interlinear-claude-model", "claude-sonnet-4-5"],
        ["interlinear-claude-api-key", "claude-secret"],
        ["interlinear-claude-temperature", "0.5"],
        ["interlinear-claude-prompt", "Claude 自定义提示词。"],
        ["interlinear-gemini-base-url", "https://generativelanguage.googleapis.com"],
        ["interlinear-gemini-model", "gemini-2.5-pro"],
        ["interlinear-gemini-api-key", "gemini-secret"],
        ["interlinear-gemini-temperature", "0.3"],
        ["interlinear-gemini-prompt", "Gemini 自定义提示词。"],
      ];
      for (const [id, value] of values) {
        const input = byId(id);
        assert.exists(input, id);
        if (input) input.value = value;
      }
      save.click();

      assert.equal(Zotero.Prefs.get(keys[0], true), "claude");
      assert.equal(Zotero.Prefs.get(keys[1], true), "https://api.anthropic.com/v1/messages");
      assert.equal(Zotero.Prefs.get(keys[2], true), "claude-sonnet-4-5");
      assert.match(await waitForStoredSecret(keys[3]), /^oskv1:/u);
      assert.equal(Zotero.Prefs.get(keys[4], true), "0.5");
      assert.equal(Zotero.Prefs.get(keys[5], true), "Claude 自定义提示词。");
      assert.equal(Zotero.Prefs.get(keys[6], true), "https://generativelanguage.googleapis.com");
      assert.equal(Zotero.Prefs.get(keys[7], true), "gemini-2.5-pro");
      assert.match(await waitForStoredSecret(keys[8]), /^oskv1:/u);
      assert.equal(Zotero.Prefs.get(keys[9], true), "0.3");
      assert.equal(Zotero.Prefs.get(keys[10], true), "Gemini 自定义提示词。");
    } finally {
      win?.close();
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("should save glossary terms and include their hash in cache tags", async function () {
    this.timeout(10000);
    const glossaryPref = "extensions.zotero.interlinear.glossary";
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousGlossary = Zotero.Prefs.get(glossaryPref, true);
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as
        | (HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement)
        | null;

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const root = win?.document.getElementById("interlinear-settings-root");
        if (root?.dataset.initialized === "true") break;
        await Zotero.Promise.delay(50);
      }

      const textarea = byId("interlinear-glossary");
      const engine = byId("interlinear-engine");
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement;
      assert.exists(textarea);
      assert.exists(engine);
      assert.exists(save);

      if (engine) {
        engine.value = "openai";
        engine.dispatchEvent(new win!.Event("change"));
      }
      if (textarea) {
        textarea.value = "source,target\ngene,基因\nprotein,蛋白质\n";
      }
      save.click();
      assert.include(String(Zotero.Prefs.get(glossaryPref, true)), "gene,基因");
      assert.equal(Zotero.Prefs.get(enginePref, true), "openai");

      const firstTag = getCacheEngineTag();
      assert.match(firstTag, /:g:[0-9a-f]{8}$/u);
      assert.notInclude(firstTag, "基因");

      if (textarea) {
        textarea.value = "gene,遗传因子\n";
      }
      save.click();
      const secondTag = getCacheEngineTag();
      assert.notEqual(firstTag, secondTag);
      assert.notInclude(secondTag, "遗传因子");

      if (engine) {
        engine.value = "google";
        engine.dispatchEvent(new win!.Event("change"));
      }
      save.click();
      const googleFirstTag = getCacheEngineTag();
      assert.match(googleFirstTag, /^google:/u);
      assert.match(googleFirstTag, /:g:[0-9a-f]{8}$/u);
      if (textarea) {
        textarea.value = "gene,基因\n";
      }
      save.click();
      const googleSecondTag = getCacheEngineTag();
      assert.notEqual(googleFirstTag, googleSecondTag);
    } finally {
      win?.close();
      for (const [key, value] of [
        [glossaryPref, previousGlossary],
        [enginePref, previousEngine],
      ] as Array<[string, unknown]>) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("should save appearance settings and re-apply them to open readers", async function () {
    this.timeout(10000);
    const appearancePrefs = [
      "extensions.zotero.interlinear.appearance.fontSize",
      "extensions.zotero.interlinear.appearance.color",
      "extensions.zotero.interlinear.appearance.fontFamily",
      "extensions.zotero.interlinear.appearance.lineHeightPercent",
      "extensions.zotero.interlinear.appearance.paragraphSpacing",
      "extensions.zotero.interlinear.appearance.background",
      "extensions.zotero.interlinear.appearance.theme",
      "extensions.zotero.interlinear.appearance.underline",
      "extensions.zotero.interlinear.appearance.underlineColor",
      "extensions.zotero.interlinear.appearance.ribbon",
      "extensions.zotero.interlinear.appearance.ribbonColor",
      "extensions.zotero.interlinear.appearance.v2",
      "extensions.zotero.interlinear.appearance.schema",
    ];
    const fontSizePref = appearancePrefs[0];
    const colorPref = appearancePrefs[1];
    const previous = new Map<string, unknown>(
      appearancePrefs.map((key) => [key, Zotero.Prefs.get(key, true)] as [string, unknown]),
    );
    // Assertions below cover built-in defaults, so a reused test profile must
    // not contribute saved appearance state.
    for (const key of appearancePrefs) Zotero.Prefs.clear(key, true);
    const originalReaders = (Zotero.Reader as any)._readers;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "appearance-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    doc.body.append(content);
    const reader = {
      type: "pdf",
      itemID: 2147483643,
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) },
      },
    };
    (Zotero.Reader as any)._readers = [reader];

    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as
        | (HTMLInputElement & HTMLSelectElement)
        | null;

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-appearance-color-mode")) break;
        await Zotero.Promise.delay(50);
      }

      const fontSize = byId("interlinear-appearance-font-size");
      const color = byId("interlinear-appearance-color");
      const colorMode = win?.document.getElementById(
        "interlinear-appearance-color-mode",
      ) as HTMLSelectElement | null;
      const colorHex = byId("interlinear-appearance-color-hex");
      const fontFamily = byId("interlinear-appearance-font-family");
      const lineHeight = byId("interlinear-appearance-line-height");
      const paragraphSpacing = byId("interlinear-appearance-paragraph-spacing");
      const background = byId("interlinear-appearance-background");
      const backgroundMode = win?.document.getElementById(
        "interlinear-appearance-background-mode",
      ) as HTMLSelectElement | null;
      const backgroundHex = byId("interlinear-appearance-background-hex");
      const theme = byId("interlinear-appearance-theme");
      const underline = byId("interlinear-appearance-underline");
      const underlineColor = byId("interlinear-appearance-underline-color");
      const underlineMode = win?.document.getElementById(
        "interlinear-appearance-underline-color-mode",
      ) as HTMLSelectElement | null;
      const underlineHex = byId("interlinear-appearance-underline-color-hex");
      const ribbon = byId("interlinear-appearance-ribbon");
      const save = win?.document.getElementById("interlinear-save") as HTMLButtonElement;
      assert.exists(fontSize);
      assert.exists(color);
      assert.exists(colorMode);
      assert.exists(colorHex);
      assert.exists(fontFamily);
      assert.exists(lineHeight);
      assert.exists(paragraphSpacing);
      assert.exists(background);
      assert.exists(backgroundMode);
      assert.exists(backgroundHex);
      assert.exists(theme);
      assert.exists(underline);
      assert.exists(underlineColor);
      assert.exists(underlineMode);
      assert.exists(underlineHex);
      assert.exists(ribbon);
      assert.exists(save);

      // The persistent test profile may carry colors from earlier runs; reset
      // the three theme-mode controls so the initial assertions are deterministic.
      for (const id of [
        "interlinear-appearance-color-reset",
        "interlinear-appearance-background-reset",
        "interlinear-appearance-underline-color-reset",
      ]) {
        (win?.document.getElementById(id) as HTMLButtonElement | null)?.click();
      }
      assert.equal(fontSize?.value, "16");
      assert.ok(
        (win?.document.getElementById("interlinear-appearance-font-size-unit")
          ?.textContent || "").length > 0,
        "font-size unit suffix must be populated",
      );
      assert.ok(
        (win?.document.getElementById("interlinear-appearance-paragraph-spacing-unit")
          ?.textContent || "").length > 0,
        "paragraph-spacing unit suffix must be populated",
      );
      assert.equal(color?.type, "color");
      assert.equal(colorMode?.value, "theme");
      assert.equal(color?.disabled, true);
      assert.equal(colorHex?.value, "");
      assert.equal(fontFamily?.value, "");
      assert.equal(lineHeight?.value, "1.75");
      assert.equal(paragraphSpacing?.value, "1.25");
      assert.equal(background?.type, "color");
      assert.equal(backgroundMode?.value, "theme");
      assert.equal(background?.disabled, true);
      assert.equal(theme?.value, "auto");
      assert.equal(underline?.checked, false);
      assert.equal(underlineColor?.type, "color");
      assert.equal(underlineMode?.value, "theme");
      assert.equal(ribbon?.checked, false);

      const colorPreview = win?.document.getElementById(
        "interlinear-appearance-color-preview",
      ) as HTMLElement | null;
      const colorReset = win?.document.getElementById(
        "interlinear-appearance-color-reset",
      ) as HTMLButtonElement | null;
      const colorError = win?.document.getElementById(
        "interlinear-appearance-color-error",
      ) as HTMLElement | null;
      const contrastWarning = win?.document.getElementById(
        "interlinear-appearance-contrast-warning",
      ) as HTMLElement | null;
      assert.exists(colorPreview);
      assert.exists(colorReset);
      assert.exists(colorError);
      assert.exists(contrastWarning);
      assert.equal(colorHex?.disabled, true);
      assert.equal(colorPreview?.dataset.inherit, "false");
      assert.equal(colorError?.textContent, "");
      assert.equal(contrastWarning?.textContent, "");

      const colorPresets = win?.document.querySelectorAll(
        "#interlinear-appearance-color-presets .interlinear-color-preset",
      );
      assert.equal(colorPresets?.length, 8);
      const fontStack = win?.document.getElementById(
        "interlinear-font-stack",
      ) as HTMLElement | null;
      assert.exists(fontStack);
      if (fontFamily) fontFamily.value = "Georgia, serif";
      fontFamily?.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
      fontFamily?.dispatchEvent(new (win as any).Event("blur", { bubbles: true }));
      assert.include(fontStack?.textContent || "", "Georgia");

      const setSingleColor = (
        select: HTMLSelectElement | null,
        hexInput: HTMLInputElement | null,
        value: string,
      ) => {
        if (select) {
          select.value = "single";
          select.dispatchEvent(new (win as any).Event("change", { bubbles: true }));
        }
        if (hexInput) {
          hexInput.value = value;
          hexInput.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
        }
      };

      if (fontSize) fontSize.value = "20";
      setSingleColor(colorMode, colorHex, "#ff0000");
      if (lineHeight) lineHeight.value = "2";
      if (paragraphSpacing) paragraphSpacing.value = "2";
      setSingleColor(backgroundMode, backgroundHex, "#101010");
      if (theme) theme.value = "dark";
      if (underline) underline.checked = true;
      setSingleColor(underlineMode, underlineHex, "#00ff00");
      if (ribbon) ribbon.checked = false;
      save.click();

      assert.equal(Zotero.Prefs.get(fontSizePref, true), 20);
      assert.equal(Zotero.Prefs.get(colorPref, true), "#FF0000");
      assert.equal(Zotero.Prefs.get(appearancePrefs[2], true), "Georgia, serif");
      assert.equal(Zotero.Prefs.get(appearancePrefs[3], true), 200);
      assert.equal(Zotero.Prefs.get(appearancePrefs[4], true), 200);
      assert.equal(Zotero.Prefs.get(appearancePrefs[5], true), "#101010");
      assert.equal(Zotero.Prefs.get(appearancePrefs[6], true), "dark");
      assert.equal(Zotero.Prefs.get(appearancePrefs[7], true), true);
      assert.equal(Zotero.Prefs.get(appearancePrefs[8], true), "#00FF00");
      assert.equal(Zotero.Prefs.get(appearancePrefs[9], true), false);
      const style = doc.getElementById("interlinear-style") as HTMLStyleElement | null;
      assert.exists(style);
      const css = style?.textContent || "";
      assert.match(css, /font-size: 20px;/u);
      assert.match(css, /color: #FF0000;/iu);
      assert.match(css, /background: #101010;/iu);
      assert.match(css, /font-family: Georgia, serif;/u);
      assert.match(css, /line-height: 2;/u);
      assert.match(css, /margin: 0\.65em 0 2em;/u);
      assert.match(css, /text-decoration: underline;/u);
      assert.match(css, /text-decoration-color: #00FF00;/iu);
      assert.match(css, /border-left: none;/u);

      if (theme) theme.value = "auto";
      if (colorMode) {
        colorMode.value = "theme";
        colorMode.dispatchEvent(new (win as any).Event("change", { bubbles: true }));
      }
      save.click();
      assert.equal(Zotero.Prefs.get(colorPref, true), "");
      const cssAfter = doc.getElementById("interlinear-style")?.textContent || "";
      assert.notMatch(cssAfter, /#ff0000/iu);
    } finally {
      win?.close();
      (Zotero.Reader as any)._readers = originalReaders;
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("should save decoration, divider, ribbon and block layout controls", async function () {
    this.timeout(15000);
    const previousAppearance = getAppearance();
    const originalReaders = (Zotero.Reader as any)._readers;
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "style-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    doc.body.append(content);
    const reader = {
      type: "pdf",
      itemID: 2147483642,
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) },
      },
    };
    (Zotero.Reader as any)._readers = [reader];
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-decoration-style")) break;
        await Zotero.Promise.delay(50);
      }
      const setInput = (id: string, value: string) => {
        const element = byId(id);
        assert.exists(element, id);
        if (element) element.value = value;
      };
      const setChecked = (id: string, value: boolean) => {
        const element = byId(id);
        assert.exists(element, id);
        if (element) element.checked = value;
      };

      setChecked("interlinear-appearance-underline", true);
      setChecked("interlinear-decoration-overline", true);
      setChecked("interlinear-decoration-line-through", true);
      setInput("interlinear-decoration-style", "wavy");
      setInput("interlinear-decoration-thickness", "2");
      setInput("interlinear-decoration-offset", "4");
      setChecked("interlinear-decoration-skip-ink", false);

      setChecked("interlinear-divider", true);
      setInput("interlinear-divider-style", "dashed");
      setInput("interlinear-divider-width", "2");
      setInput("interlinear-divider-offset", "0.5");

      setChecked("interlinear-appearance-ribbon", true);
      setInput("interlinear-ribbon-position", "right");
      setInput("interlinear-ribbon-width", "6");
      setInput("interlinear-ribbon-style", "dotted");
      setInput("interlinear-ribbon-radius", "4");
      setInput("interlinear-ribbon-padding", "0.5");

      setInput("interlinear-block-padding-y", "0.6");
      setInput("interlinear-block-padding-x", "1.2");
      setInput("interlinear-block-radius", "10");
      setInput("interlinear-block-border-width", "2");
      setInput("interlinear-block-border-style", "double");
      setInput("interlinear-block-indent", "1");
      setInput("interlinear-first-line-indent", "0.5");
      setInput("interlinear-block-align", "justify");
      setInput("interlinear-block-max-width", "72");
      setInput("interlinear-block-opacity", "80");
      setInput("interlinear-source-dim", "60");
      setInput("interlinear-source-gap", "0.3");

      (win?.document.getElementById("interlinear-save") as HTMLButtonElement | null)?.click();

      const saved = getAppearance();
      assert.deepEqual(saved.textDecoration, ["underline", "overline", "line-through"]);
      assert.equal(saved.textDecorationStyle, "wavy");
      assert.equal(saved.textDecorationThickness, 2);
      assert.equal(saved.textUnderlineOffset, 4);
      assert.equal(saved.textDecorationSkipInk, "none");
      assert.equal(saved.divider, true);
      assert.equal(saved.dividerStyle, "dashed");
      assert.equal(saved.dividerWidth, 2);
      assert.equal(saved.dividerOffset, 0.5);
      assert.equal(saved.ribbonPosition, "right");
      assert.equal(saved.ribbonWidth, 6);
      assert.equal(saved.ribbonStyle, "dotted");
      assert.equal(saved.ribbonRadius, 4);
      assert.equal(saved.ribbonPadding, 0.5);
      assert.equal(saved.blockPaddingY, 0.6);
      assert.equal(saved.blockPaddingX, 1.2);
      assert.equal(saved.blockRadius, 10);
      assert.equal(saved.blockBorderWidth, 2);
      assert.equal(saved.blockBorderStyle, "double");
      assert.equal(saved.blockIndent, 1);
      assert.equal(saved.firstLineIndent, 0.5);
      assert.equal(saved.textAlign, "justify");
      assert.equal(saved.maxWidthCh, 72);
      assert.equal(saved.opacity, 80);
      assert.equal(saved.sourceDim, 60);
      assert.equal(saved.sourceGap, 0.3);

      const css = doc.getElementById("interlinear-style")?.textContent || "";
      assert.match(css, /text-decoration: underline overline line-through;/u);
      assert.match(css, /text-decoration-style: wavy;/u);
      assert.match(css, /border-right: 6px dotted #2f6fdf;/iu);
      assert.match(css, /border-bottom: 2px dashed #d9d9d9;/u);
      assert.match(css, /padding: 0.6em 1.7em 1.1em 1.2em;/u);
      assert.match(css, /border-radius: 10px;/u);
      assert.match(css, /text-align: justify;/u);
      assert.match(css, /opacity: 0\.8;/u);
      assert.match(css, /\.interlinear-source \{\n  opacity: 0\.6;\n\}/u);
    } finally {
      win?.close();
      setAppearance(previousAppearance);
      (Zotero.Reader as any)._readers = originalReaders;
    }
  });

  it("should apply, undo and manage appearance presets", async function () {
    this.timeout(15000);
    const previousAppearance = getAppearance();
    const previousPresets = getAppearancePresets();
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.querySelector("[data-preset-id='academic']")) break;
        await Zotero.Promise.delay(50);
      }
      const academic = win?.document.querySelector(
        "[data-preset-id='academic']",
      ) as HTMLButtonElement | null;
      const undo = byId("interlinear-appearance-undo");
      const textAlign = byId("interlinear-block-align") as HTMLSelectElement | null;
      assert.exists(academic);
      assert.exists(undo);
      assert.exists(textAlign);

      academic?.click();
      assert.equal(getAppearance().textAlign, "justify");
      assert.equal(getAppearance().fontStack.primary, "Georgia");
      await Zotero.Promise.delay(50);
      assert.equal(textAlign?.value, "justify");

      undo?.click();
      assert.equal(getAppearance().textAlign, previousAppearance.textAlign);
      assert.equal(getAppearance().fontStack.primary, previousAppearance.fontStack.primary);

      const name = byId("interlinear-appearance-preset-name");
      if (name) name.value = "Integration preset";
      (byId("interlinear-appearance-save-preset") as HTMLButtonElement | null)?.click();
      assert.isTrue(
        getAppearancePresets().some((preset) => preset.name === "Integration preset"),
      );

      const select = win?.document.getElementById(
        "interlinear-appearance-my-presets",
      ) as HTMLSelectElement | null;
      assert.exists(select);
      if (select) select.value = "Integration preset";
      (byId("interlinear-appearance-apply-preset") as HTMLButtonElement | null)?.click();
      assert.equal(getAppearance().textAlign, previousAppearance.textAlign);

      const rename = byId("interlinear-appearance-rename-preset");
      assert.exists(rename);
      assert.equal(
        rename?.closest(".interlinear-field-control"),
        select?.closest(".interlinear-field-control"),
        "rename belongs to the my-presets row",
      );
      if (select) select.value = "Integration preset";
      const nameInput = byId("interlinear-appearance-preset-name");
      if (nameInput) nameInput.value = "Renamed preset";
      (rename as HTMLButtonElement | null)?.click();
      assert.isTrue(
        getAppearancePresets().some((preset) => preset.name === "Renamed preset"),
      );
      assert.isFalse(
        getAppearancePresets().some((preset) => preset.name === "Integration preset"),
      );

      if (select) select.value = "Renamed preset";
      (byId("interlinear-appearance-delete-preset") as HTMLButtonElement | null)?.click();
      assert.isFalse(
        getAppearancePresets().some((preset) => preset.name === "Renamed preset"),
      );
    } finally {
      win?.close();
      setAppearance(previousAppearance);
      setAppearancePresets(previousPresets);
    }
  });

  it("should save extra shortcuts and auto-translate mode", async function () {
    this.timeout(10000);
    const keys = [
      "extensions.zotero.interlinear.interaction.toggleShortcutEnabled",
      "extensions.zotero.interlinear.interaction.toggleShortcut",
      "extensions.zotero.interlinear.interaction.displayShortcutEnabled",
      "extensions.zotero.interlinear.interaction.displayShortcut",
      "extensions.zotero.interlinear.interaction.autoTranslateOnOpen",
      "extensions.zotero.interlinear.interaction.shortcut",
    ];
    const previous = new Map<string, unknown>(
      keys.map((key) => [key, Zotero.Prefs.get(key, true)] as [string, unknown]),
    );
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-toggle-shortcut")) break;
        await Zotero.Promise.delay(50);
      }
      const setChecked = (id: string, value: boolean) => {
        const element = byId(id);
        assert.exists(element, id);
        if (element) element.checked = value;
      };
      const setValue = (id: string, value: string) => {
        const element = byId(id);
        assert.exists(element, id);
        if (element) element.value = value;
      };
      setChecked("interlinear-toggle-shortcut-enabled", true);
      setValue("interlinear-toggle-shortcut", "Ctrl+Alt+T");
      setChecked("interlinear-display-shortcut-enabled", true);
      setValue("interlinear-display-shortcut", "Ctrl+Alt+D");
      setValue("interlinear-auto-translate", "cached");
      (win?.document.getElementById("interlinear-save") as HTMLButtonElement | null)?.click();

      assert.equal(Zotero.Prefs.get(keys[0], true), true);
      assert.equal(Zotero.Prefs.get(keys[1], true), "Ctrl+Alt+T");
      assert.equal(Zotero.Prefs.get(keys[2], true), true);
      assert.equal(Zotero.Prefs.get(keys[3], true), "Ctrl+Alt+D");
      assert.equal(Zotero.Prefs.get(keys[4], true), "cached");

      setValue("interlinear-toggle-shortcut", "Alt+Enter");
      byId("interlinear-toggle-shortcut")?.dispatchEvent(
        new (win as any).Event("input", { bubbles: true }),
      );
      const conflict = win?.document.getElementById(
        "interlinear-shortcut-conflict",
      ) as HTMLElement | null;
      assert.isNotEmpty((conflict?.textContent || "").trim());

      const paragraphShortcut = byId("interlinear-shortcut");
      assert.exists(paragraphShortcut);
      paragraphShortcut!.dispatchEvent(
        new (win as any).KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "j",
        }),
      );
      assert.equal(paragraphShortcut!.value, "J", "a bare key is a valid paragraph shortcut");

      const toggleShortcut = byId("interlinear-toggle-shortcut");
      const toggleBefore = toggleShortcut?.value;
      toggleShortcut?.dispatchEvent(
        new (win as any).KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "j",
        }),
      );
      assert.equal(
        toggleShortcut?.value,
        toggleBefore,
        "bare keys stay disallowed for toolbar shortcuts",
      );

      paragraphShortcut!.dispatchEvent(
        new (win as any).KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Backspace",
        }),
      );
      assert.equal(paragraphShortcut!.value, "Alt+Enter", "Backspace restores the default");
    } finally {
      win?.close();
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("should sync hex input, reset, contrast warning and theme preview in color controls", async function () {
    this.timeout(10000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    const fire = (el: HTMLElement | null, type: string) =>
      el?.dispatchEvent(new (win as any).Event(type, { bubbles: true }));

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-appearance-color-hex")) break;
        await Zotero.Promise.delay(50);
      }

      const picker = byId("interlinear-appearance-color");
      const hex = byId("interlinear-appearance-color-hex");
      const inherit = byId("interlinear-appearance-color-inherit");
      const reset = win?.document.getElementById(
        "interlinear-appearance-color-reset",
      ) as HTMLButtonElement | null;
      const error = win?.document.getElementById(
        "interlinear-appearance-color-error",
      ) as HTMLElement | null;
      const preview = win?.document.getElementById(
        "interlinear-appearance-color-preview",
      ) as HTMLElement | null;
      const bgHex = byId("interlinear-appearance-background-hex");
      const bgPicker = byId("interlinear-appearance-background");
      const warning = win?.document.getElementById(
        "interlinear-appearance-contrast-warning",
      ) as HTMLElement | null;
      const theme = win?.document.getElementById(
        "interlinear-appearance-theme",
      ) as HTMLSelectElement | null;
      assert.exists(picker);
      assert.exists(hex);
      assert.exists(inherit);
      assert.exists(reset);
      assert.exists(preview);
      assert.exists(bgHex);
      assert.exists(warning);
      assert.exists(theme);
      assert.equal(inherit?.checked, true, "text color should start in theme mode");
      assert.equal(picker?.disabled, true, "picker should be disabled in theme mode");

      if (hex) hex.value = "#ff0000";
      fire(hex, "input");
      assert.equal(picker?.value, "#ff0000");
      assert.equal(inherit?.checked, false);
      assert.equal(hex?.value, "#FF0000");
      assert.equal(preview?.dataset.inherit, "false");

      if (hex) hex.value = "nope";
      fire(hex, "input");
      fire(hex, "blur");
      assert.notEqual(error?.textContent, "");
      assert.equal(error?.dataset.state, "error");
      assert.equal(hex?.value, "#FF0000");
      assert.equal(picker?.value, "#ff0000");

      reset?.click();
      assert.equal(inherit?.checked, true);
      assert.equal(picker?.disabled, true);
      assert.equal(preview?.dataset.inherit, "false");
      assert.equal(error?.textContent, "");

      if (hex) hex.value = "#777777";
      fire(hex, "input");
      if (bgHex) bgHex.value = "#ffffff";
      fire(bgHex, "input");
      assert.equal(bgPicker?.value, "#ffffff");
      assert.notEqual(warning?.textContent, "");
      assert.equal(warning?.dataset.state, "warning");

      if (hex) hex.value = "#000000";
      fire(hex, "input");
      assert.equal(warning?.textContent, "");

      reset?.click();
      if (theme) theme.value = "dark";
      fire(theme, "change");
      assert.equal(preview?.dataset.inherit, "false");
      assert.equal(preview?.style.backgroundColor, "rgb(232, 232, 232)");
      if (theme) theme.value = "auto";
      fire(theme, "change");
      assert.equal(preview?.dataset.inherit, "false");
    } finally {
      win?.close();
    }
  });

  it("should edit split colors, extra color roles and color palettes", async function () {
    this.timeout(20000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    const fire = (el: HTMLElement | null, type: string) =>
      el?.dispatchEvent(new (win as any).Event(type, { bubbles: true }));
    const recentPref = "extensions.zotero.interlinear.appearance.recentColors";
    const savedPref = "extensions.zotero.interlinear.appearance.savedColors";
    const previousRecent = Zotero.Prefs.get(recentPref, true);
    const previousSaved = Zotero.Prefs.get(savedPref, true);

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-appearance-color-mode")) break;
        await Zotero.Promise.delay(50);
      }

      const mode = win?.document.getElementById(
        "interlinear-appearance-color-mode",
      ) as HTMLSelectElement | null;
      assert.exists(mode);
      mode.value = "split";
      fire(mode, "change");
      const darkRow = win?.document.getElementById(
        "interlinear-appearance-color-dark-row",
      ) as HTMLElement | null;
      const darkHex = byId("interlinear-appearance-color-dark-hex");
      assert.exists(darkRow);
      assert.exists(darkHex);
      assert.notEqual(darkRow?.hidden, true);
      const darkRowDisplay = () =>
        darkRow ? win?.getComputedStyle(darkRow).display : "";
      assert.notEqual(darkRowDisplay(), "none");
      mode.value = "theme";
      fire(mode, "change");
      assert.equal(darkRowDisplay(), "none");
      mode.value = "split";
      fire(mode, "change");
      assert.notEqual(darkRowDisplay(), "none");
      if (darkHex) darkHex.value = "#eeeeee";
      fire(darkHex, "input");
      assert.equal(darkHex?.value, "#EEEEEE");

      const schemeToggle = byId("interlinear-appearance-preview-scheme");
      assert.exists(schemeToggle);
      if (schemeToggle) schemeToggle.checked = true;
      fire(schemeToggle, "change");
      const shadow = (
        win?.document.getElementById("interlinear-appearance-preview") as HTMLElement
      )?.shadowRoot;
      assert.match(shadow?.querySelector("style")?.textContent || "", /#eeeeee/iu);

      for (const base of [
        "interlinear-appearance-border-color",
        "interlinear-appearance-source-color",
        "interlinear-appearance-loading-color",
        "interlinear-appearance-error-color",
      ]) {
        assert.exists(win?.document.getElementById(`${base}-mode`), base);
        assert.exists(win?.document.getElementById(`${base}-hex`), base);
      }

      const open = win?.document.getElementById(
        "interlinear-appearance-color-open-picker",
      ) as HTMLButtonElement | null;
      assert.exists(open);
      open?.click();
      const panel = win?.document.getElementById(
        "interlinear-color-picker",
      ) as HTMLElement | null;
      assert.exists(panel);
      assert.notEqual(panel?.hidden, true);
      assert.isNotNull(panel?.closest("#interlinear-settings-root"));
      // The preferences stylesheet is injected as a processing instruction
      // and can lag a few ticks behind the pane markup.
      let pickerPosition = "";
      for (let attempt = 0; attempt < 100; attempt++) {
        pickerPosition = win?.getComputedStyle(panel as HTMLElement).position || "";
        if (pickerPosition === "fixed") break;
        await Zotero.Promise.delay(50);
      }
      assert.equal(pickerPosition, "fixed");
      const pickerHex = byId("interlinear-color-picker-hex");
      assert.exists(pickerHex);
      if (pickerHex) pickerHex.value = "#ff0000";
      fire(pickerHex, "input");
      fire(pickerHex, "change");
      assert.equal(byId("interlinear-appearance-color-hex")?.value, "#FF0000");
      assert.deepEqual(
        JSON.parse(String(Zotero.Prefs.get(recentPref, true) || "[]")),
        ["#FF0000"],
      );

      const save = win?.document.getElementById(
        "interlinear-color-picker-save",
      ) as HTMLButtonElement | null;
      assert.exists(save);
      save?.click();
      assert.deepEqual(
        JSON.parse(String(Zotero.Prefs.get(savedPref, true) || "[]")),
        ["#FF0000"],
      );

      const close = win?.document.getElementById(
        "interlinear-color-picker-close",
      ) as HTMLButtonElement | null;
      close?.click();
      assert.equal(panel?.hidden, true);
    } finally {
      win?.close();
      if (previousRecent === undefined) Zotero.Prefs.clear(recentPref, true);
      else Zotero.Prefs.set(recentPref, previousRecent as any, true);
      if (previousSaved === undefined) Zotero.Prefs.clear(savedPref, true);
      else Zotero.Prefs.set(savedPref, previousSaved as any, true);
    }
  });

  it("should resolve the auto preview scheme against the Zotero theme", async function () {
    this.timeout(10000);
    const themePref = "browser.theme.toolbar-theme";
    const previousTheme = Zotero.Prefs.get(themePref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    const fire = (el: HTMLElement | null, type: string) =>
      el?.dispatchEvent(new (win as any).Event(type, { bubbles: true }));

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-appearance-theme")) break;
        await Zotero.Promise.delay(50);
      }
      const themeSelect = win?.document.getElementById(
        "interlinear-appearance-theme",
      ) as HTMLSelectElement | null;
      assert.exists(themeSelect);
      if (themeSelect) themeSelect.value = "auto";
      const toggle = byId("interlinear-appearance-preview-scheme");
      if (toggle) toggle.checked = false;
      for (const id of [
        "interlinear-appearance-color-inherit",
        "interlinear-appearance-background-inherit",
      ]) {
        const inherit = byId(id);
        if (inherit) inherit.checked = true;
        fire(inherit, "change");
      }
      fire(themeSelect, "change");

      const styleText = () =>
        (
          win?.document.getElementById("interlinear-appearance-preview") as HTMLElement
        )?.shadowRoot?.querySelector("style")?.textContent || "";

      Zotero.Prefs.set(themePref, 0, true);
      fire(themeSelect, "change");
      assert.match(styleText(), /#2b2b2b/iu, "dark Zotero theme");

      Zotero.Prefs.set(themePref, 1, true);
      fire(themeSelect, "change");
      assert.match(styleText(), /#f6f6f6/iu, "light Zotero theme");
    } finally {
      if (previousTheme === undefined) Zotero.Prefs.clear(themePref, true);
      else Zotero.Prefs.set(themePref, previousTheme as any, true);
      win?.close();
    }
  });

  it("should live-preview appearance changes in an isolated shadow root using the real CSS", async function () {
    this.timeout(10000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    const fire = (el: HTMLElement | null, type: string) =>
      el?.dispatchEvent(new (win as any).Event(type, { bubbles: true }));

    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-appearance-preview")) break;
        await Zotero.Promise.delay(50);
      }

      const host = win?.document.getElementById(
        "interlinear-appearance-preview",
      ) as HTMLElement | null;
      assert.exists(host);
      const shadow = host?.shadowRoot;
      assert.exists(shadow);
      const style = shadow?.querySelector("style");
      const content = shadow?.getElementById("sdt-content");
      assert.exists(style);
      assert.exists(content);
      assert.exists(shadow?.querySelector(".interlinear-source"));
      assert.exists(shadow?.querySelector(".interlinear-translation"));
      assert.match(style?.textContent || "", /\.interlinear-translation \{/u);

      const fontSize = byId("interlinear-appearance-font-size");
      if (fontSize) fontSize.value = "24";
      fire(fontSize, "input");
      assert.match(style?.textContent || "", /font-size: 24px;/u);

      const mode = win?.document.getElementById(
        "interlinear-display-mode",
      ) as HTMLSelectElement | null;
      if (mode) mode.value = "side-by-side";
      fire(mode, "change");
      assert.match(style?.textContent || "", /data-interlinear-display="side-by-side"/u);
      assert.equal(content?.getAttribute("data-interlinear-display"), "side-by-side");

      const colorInherit = byId("interlinear-appearance-color-inherit");
      if (colorInherit) colorInherit.checked = true;
      fire(colorInherit, "change");
      const theme = win?.document.getElementById(
        "interlinear-appearance-theme",
      ) as HTMLSelectElement | null;
      if (theme) theme.value = "dark";
      fire(theme, "change");
      assert.match(style?.textContent || "", /color: #e8e8e8;/u);
    } finally {
      win?.close();
    }
  });

  it("should give source and target languages separate rows so labels do not wrap", async function () {
    this.timeout(10000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-source-language")) break;
        await Zotero.Promise.delay(50);
      }
      const source = win?.document.getElementById("interlinear-source-language");
      const target = win?.document.getElementById("interlinear-target-language");
      const targetLabel = win?.document.getElementById(
        "interlinear-target-language-label",
      ) as HTMLElement | null;
      assert.exists(source);
      assert.exists(target);
      assert.exists(targetLabel);
      assert.notEqual(
        source?.parentElement,
        target?.parentElement,
        "source and target languages must not share one wide row",
      );
      const targetStyle =
        targetLabel && win ? win.getComputedStyle(targetLabel) : null;
      assert.notEqual(
        targetStyle?.display,
        "none",
        "target language label must be rendered",
      );
      assert.isTrue(
        !!target?.closest(".interlinear-field") &&
          target.closest(".interlinear-field") !== source?.closest(".interlinear-field"),
        "target language select must sit in its own field row",
      );
    } finally {
      win?.close();
    }
  });

  it("should offer a searchable font list, stack builder and validation", async function () {
    this.timeout(15000);
    const favoritesPref = "extensions.zotero.interlinear.appearance.fontFavorites";
    const previousFavorites = Zotero.Prefs.get(favoritesPref, true);
    Zotero.Prefs.clear(favoritesPref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    const byId = (id: string) =>
      win?.document.getElementById(id) as HTMLInputElement | null;
    const fire = (el: HTMLElement | null, type: string) =>
      el?.dispatchEvent(new (win as any).Event(type, { bubbles: true }));
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-font-list")) break;
        await Zotero.Promise.delay(50);
      }
      const list = win?.document.getElementById("interlinear-font-list") as HTMLElement | null;
      const stack = win?.document.getElementById("interlinear-font-stack") as HTMLElement | null;
      const search = byId("interlinear-font-search");
      const showAll = byId("interlinear-font-show-all");
      const input = byId("interlinear-appearance-font-family");
      const error = win?.document.getElementById(
        "interlinear-appearance-font-family-error",
      ) as HTMLElement | null;
      assert.exists(list);
      assert.exists(stack);
      assert.exists(search);
      assert.exists(showAll);
      assert.exists(input);
      assert.exists(error);
      const weight = win?.document.getElementById(
        "interlinear-font-weight",
      ) as HTMLSelectElement | null;
      assert.exists(weight);
      assert.deepEqual(
        Array.from(weight?.options || []).map((option) => option.textContent?.trim()),
        ["100", "200", "300", "400", "500", "600", "700", "800", "900"],
      );
      const selectedWeight = weight?.options[weight.selectedIndex];
      assert.exists(selectedWeight);
      assert.equal(selectedWeight?.textContent?.trim(), weight?.value);
      assert.isAtLeast(
        list?.querySelectorAll(".interlinear-font-row").length || 0,
        4,
        "font list should render at least the pinned defaults",
      );
      const candidateRows =
        list?.querySelectorAll(".interlinear-font-row[data-family]").length || 0;
      assert.isAtLeast(
        candidateRows,
        1,
        `font list should render catalog rows; total=${
          list?.querySelectorAll(".interlinear-font-row").length
        } status=${
          win?.document.getElementById("interlinear-font-detection-status")?.textContent
        } groups=${list?.querySelectorAll(".interlinear-font-group").length}`,
      );

      showAll?.click();
      await Zotero.Promise.delay(50);
      const blockedFamilies = new Set(["symbol", "webdings", "wingdings", "marlett"]);
      const leaked = Array.from(
        list?.querySelectorAll<HTMLElement>(".interlinear-font-row[data-family]") || [],
      )
        .map((entry) => entry.dataset.family || "")
        .filter((family) => blockedFamilies.has(family.toLowerCase()));
      assert.deepEqual(leaked, [], "symbol and dingbat fonts must not be selectable");

      if (input) input.value = "Arial; color: red";
      fire(input, "input");
      fire(input, "blur");
      assert.notEqual(error?.textContent, "");

      if (input) input.value = "Symbol";
      fire(input, "input");
      fire(input, "blur");
      assert.notEqual(error?.textContent, "", "symbol fonts must be rejected");

      if (input) input.value = "Georgia, serif";
      fire(input, "input");
      fire(input, "blur");
      assert.equal(error?.textContent, "");
      assert.include(stack?.textContent || "", "Georgia");

      const row = list?.querySelector(".interlinear-font-row[data-family]") as HTMLElement | null;
      const family = row?.dataset.family || "";
      assert.isNotEmpty(family);
      (row?.querySelector('[data-action="pick"]') as HTMLElement | null)?.click();
      assert.include(stack?.textContent || "", family);

      const refreshed = Array.from(
        list?.querySelectorAll<HTMLElement>(".interlinear-font-row[data-family]") || [],
      ).find((entry) => entry.dataset.family === family);
      (refreshed?.querySelector('[data-action="favorite"]') as HTMLElement | null)?.click();
      assert.include(Zotero.Prefs.get(favoritesPref, true) || "", family);
    } finally {
      win?.close();
      if (previousFavorites === undefined) Zotero.Prefs.clear(favoritesPref, true);
      else Zotero.Prefs.set(favoritesPref, previousFavorites, true);
    }
  });

  it("should detect installed fonts and cache the measurement result", async function () {
    this.timeout(40000);
    const detectionPref = "extensions.zotero.interlinear.appearance.fontDetection";
    const favoritesPref = "extensions.zotero.interlinear.appearance.fontFavorites";
    const previousDetection = Zotero.Prefs.get(detectionPref, true);
    const previousFavorites = Zotero.Prefs.get(favoritesPref, true);
    Zotero.Prefs.clear(detectionPref, true);
    Zotero.Prefs.clear(favoritesPref, true);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-font-list")) break;
        await Zotero.Promise.delay(50);
      }
      const list = win?.document.getElementById("interlinear-font-list") as HTMLElement | null;
      const status = win?.document.getElementById(
        "interlinear-font-detection-status",
      ) as HTMLElement | null;
      assert.exists(list);
      assert.exists(status);
      for (let attempt = 0; attempt < 300; attempt++) {
        const state = status?.dataset.state;
        if (state === "live" || state === "failed") break;
        await Zotero.Promise.delay(100);
      }
      assert.include(["live", "failed"], status?.dataset.state, "font scan should finish");
      assert.isNotEmpty((status?.textContent || "").trim());

      if (status?.dataset.state === "live") {
        const raw = Zotero.Prefs.get(detectionPref, true) as string | undefined;
        assert.isString(raw);
        const cache = JSON.parse(raw as string);
        assert.equal(cache.version, 1);
        assert.isAtLeast(cache.fonts.length, 1);
        assert.notInclude(cache.fonts, "__InterlinearNoSuchFont__");
        assert.equal(
          list?.querySelectorAll(".interlinear-font-row[data-family]").length,
          cache.fonts.length,
          "the list must show exactly the detected catalog fonts",
        );
        assert.equal(
          list?.querySelectorAll('.interlinear-font-row[data-undetected="true"]').length,
          0,
          "fonts in the detected set must not carry the undetected badge",
        );
        const showAll = win?.document.getElementById(
          "interlinear-font-show-all",
        ) as HTMLInputElement | null;
        if (showAll) showAll.checked = true;
        showAll?.dispatchEvent(new (win as any).Event("change", { bubbles: true }));
        assert.exists(
          list?.querySelector('.interlinear-font-row[data-undetected="true"]'),
          "the show-all fallback must mark fonts the scan did not detect",
        );
      }
    } finally {
      win?.close();
      if (previousDetection === undefined) Zotero.Prefs.clear(detectionPref, true);
      else Zotero.Prefs.set(detectionPref, previousDetection, true);
      if (previousFavorites === undefined) Zotero.Prefs.clear(favoritesPref, true);
      else Zotero.Prefs.set(favoritesPref, previousFavorites, true);
    }
  });

  it("should mark unsaved changes when a numeric field changes", async function () {
    this.timeout(10000);
    const win = Zotero.Utilities.Internal.openPreferences("interlinear-preferences");
    await waitForPrefsReady(win);
    assert.exists(win);
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (win?.document.getElementById("interlinear-appearance-font-size")) break;
        await Zotero.Promise.delay(50);
      }
      const fontSize = win?.document.getElementById(
        "interlinear-appearance-font-size",
      ) as HTMLInputElement | null;
      const status = win?.document.getElementById(
        "interlinear-settings-status",
      ) as HTMLElement | null;
      const appearanceTab = win?.document.getElementById(
        "interlinear-tab-appearance",
      ) as HTMLButtonElement | null;
      assert.exists(fontSize);
      assert.exists(status);
      assert.exists(appearanceTab);
      appearanceTab?.click();
      if (fontSize) fontSize.value = "20";
      fontSize?.dispatchEvent(new (win as any).Event("input", { bubbles: true }));
      assert.equal(status?.dataset.state, "dirty");
      assert.isNotEmpty((status?.textContent || "").trim());
      assert.equal(appearanceTab?.dataset.dirty, "true");

      // Leaving a dirty tab is non-blocking: the tab keeps its dot and a hint appears.
      (win?.document.getElementById("interlinear-tab-service") as HTMLButtonElement | null)?.click();
      const hint = win?.document.getElementById(
        "interlinear-save-hint",
      ) as HTMLElement | null;
      assert.isNotEmpty((hint?.textContent || "").trim());
      assert.equal(appearanceTab?.dataset.dirty, "true");
      (appearanceTab as HTMLButtonElement | null)?.click();
      assert.equal(status?.dataset.state, "dirty");
    } finally {
      win?.close();
    }
  });

  it("should switch display modes without moving source nodes", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const modePref = "extensions.zotero.interlinear.displayMode";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousMode = Zotero.Prefs.get(modePref, true);
    const previousPDFTranslate = (Zotero as any).PDFTranslate;
    const previousRequest = Zotero.HTTP.request;
    const originalReaders = (Zotero.Reader as any)._readers;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("display-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    for (const [refPath, text] of [
      ["0", `First synthetic paragraph ${Date.now()}.`],
      ["1", `Second synthetic paragraph ${Date.now()}.`],
    ]) {
      const paragraph = doc.createElement("p");
      paragraph.dataset.refPath = refPath;
      paragraph.textContent = text;
      content.append(paragraph);
    }
    doc.body.append(content);

    const reader = {
      type: "pdf",
      itemID: 2147483640,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };
    (Zotero.Reader as any)._readers = [reader];

    try {
      // A removed backend stored by an old install must fall back to Google
      // instead of reaching for Translate for Zotero.
      Zotero.Prefs.set(enginePref, "pdftranslate", true);
      Zotero.Prefs.set(modePref, "top-bottom", true);
      let pdfTranslateCalls = 0;
      (Zotero as any).PDFTranslate = {
        api: {
          translate: async () => {
            pdfTranslateCalls += 1;
            return { status: "success", result: "不应被调用的译文。" };
          },
        },
      };
      let requests = 0;
      // Answer one result per `q`, the way `translate_a/t` does; the plugin
      // batches both paragraphs into a single request.
      (Zotero.HTTP as any).request = async (
        _method: string,
        _url: string,
        options: any,
      ) => {
        requests += 1;
        const body = String(options?.body || "");
        const count = Math.max(1, (body.match(/(?:^|&)q=/gu) || []).length);
        return {
          status: 200,
          response: Array.from({ length: count }, () => "显示模式集成测试译文。"),
        };
      };

      await toggleBilingualReading(reader);
      assert.equal(pdfTranslateCalls, 0);

      const sources = Array.from(content.querySelectorAll("p[data-ref-path]")) as HTMLElement[];
      const blocks = Array.from(
        doc.querySelectorAll(".interlinear-translation"),
      ) as HTMLElement[];
      assert.equal(blocks.length, 2);
      for (const [index, source] of sources.entries()) {
        assert.isTrue(source.classList.contains("interlinear-source"));
        assert.equal(source.nextElementSibling, blocks[index]);
        assert.equal(blocks[index].dataset.sourceRefPath, source.dataset.refPath);
      }
      assert.equal(content.dataset.interlinearDisplay, "top-bottom");
      const css = doc.getElementById("interlinear-style")?.textContent || "";
      assert.include(css, 'data-interlinear-display="side-by-side"');
      assert.include(css, 'data-interlinear-display="target-only"');
      assert.include(css, 'data-interlinear-display="source-only"');
      assert.include(css, "display: inline-block;");
      assert.include(css, "width: 49%;");

      for (const mode of ["side-by-side", "target-only", "source-only", "top-bottom"]) {
        Zotero.Prefs.set(modePref, mode, true);
        refreshDisplayModes();
        assert.equal(content.dataset.interlinearDisplay, mode);
        assert.equal(sources[0].nextElementSibling, blocks[0]);
      }

      const requestsAfterRun = requests;
      await toggleBilingualReading(reader);
      assert.equal(doc.querySelectorAll(".interlinear-translation").length, 2);
      assert.equal(content.dataset.interlinearHidden, "true");
      assert.isUndefined(content.dataset.interlinearDisplay);
      assert.isTrue(sources[0].isConnected);

      await toggleBilingualReading(reader);
      assert.isUndefined(content.dataset.interlinearHidden);
      assert.equal(content.dataset.interlinearDisplay, "top-bottom");
      assert.equal(doc.querySelectorAll(".interlinear-translation").length, 2);
      assert.equal(requests, requestsAfterRun, "Re-showing must reuse results, not re-request");
    } finally {
      clearTranslationCache();
      (Zotero.Reader as any)._readers = originalReaders;
      (Zotero as any).PDFTranslate = previousPDFTranslate;
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousMode === undefined) Zotero.Prefs.clear(modePref, true);
      else Zotero.Prefs.set(modePref, previousMode, true);
    }
  });

  it("should respect the translation scope toggles", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const batchPref = "extensions.zotero.interlinear.maxBatchParagraphs";
    const scopePrefs = [
      "extensions.zotero.interlinear.scope.body",
      "extensions.zotero.interlinear.scope.titles",
      "extensions.zotero.interlinear.scope.captions",
      "extensions.zotero.interlinear.scope.listItems",
      "extensions.zotero.interlinear.scope.notes",
    ];
    const previous = new Map<string, unknown>(
      [enginePref, batchPref, ...scopePrefs].map((key) => [
        key,
        Zotero.Prefs.get(key, true),
      ]),
    );
    const previousRequest = Zotero.HTTP.request;
    let requests = 0;
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "scope-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const items: Array<[string, string, string]> = [
      ["p", "0", "Body paragraph for the scope test."],
      ["h1", "1", "Heading for the scope test"],
      ["figcaption", "2", "Figure caption for the scope test"],
      ["li", "3", "List item for the scope test"],
      ["aside", "4", "Margin note for the scope test"],
    ];
    for (const [tag, refPath, text] of items) {
      const element = doc.createElement(tag);
      element.dataset.refPath = refPath;
      if (tag === "aside") element.className = "sdt-note";
      element.textContent = text;
      content.append(element);
    }
    doc.body.append(content);
    const reader = {
      itemID: 2147483641,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: { _iframeDocument: doc, getData: () => ({ structure: null }) },
      },
    };

    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "google", true);
      Zotero.Prefs.set(batchPref, 1, true);
      Zotero.Prefs.set(scopePrefs[0], true, true);
      for (const pref of scopePrefs.slice(1)) Zotero.Prefs.set(pref, false, true);
      (Zotero.HTTP as any).request = async () => {
        requests += 1;
        return { status: 200, response: [[["译文。", "", null, null]]] };
      };

      await toggleBilingualReading(reader);
      assert.equal(requests, 1, "only the body paragraph should be requested");
      assert.equal(doc.querySelectorAll(".interlinear-translation").length, 1);
      assert.equal(doc.querySelector(".interlinear-translation")?.textContent, "译文。");
      await toggleBilingualReading(reader);
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("should prioritize the viewport again after the user pages during a run", async function () {
    this.timeout(15000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const concurrentPref = "extensions.zotero.interlinear.maxConcurrent";
    const batchPref = "extensions.zotero.interlinear.maxBatchParagraphs";
    const gapPref = "extensions.zotero.interlinear.requestGapMs";
    const previous = new Map<string, unknown>();
    for (const key of [enginePref, concurrentPref, batchPref, gapPref]) {
      previous.set(key, Zotero.Prefs.get(key, true));
    }
    const previousRequest = Zotero.HTTP.request;
    const originalReaders = (Zotero.Reader as any)._readers;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("viewport-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const texts = ["Alpha viewport paragraph", "Beta far paragraph", "Gamma near paragraph"];
    const elements: HTMLElement[] = texts.map((text, index) => {
      const paragraph = doc.createElement("p");
      paragraph.dataset.refPath = String(index);
      paragraph.textContent = `${text} ${Date.now()}.`;
      content.append(paragraph);
      return paragraph;
    });
    doc.body.append(content);
    const rect = (top: number) => () =>
      ({ top, bottom: top + 10, left: 0, right: 100 }) as DOMRect;
    elements[0].getBoundingClientRect = rect(0);
    elements[1].getBoundingClientRect = rect(5000);
    elements[2].getBoundingClientRect = rect(6000);

    const reader = {
      type: "pdf",
      itemID: 2147483642,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };
    (Zotero.Reader as any)._readers = [reader];

    const bodies: string[] = [];
    const resolvers: Array<(value: any) => void> = [];
    (Zotero.HTTP as any).request = (_method: string, _url: string, options: any) => {
      bodies.push(String(options?.body || ""));
      return new Promise((resolve) => resolvers.push(resolve));
    };

    const waitFor = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (condition()) return;
        await Zotero.Promise.delay(20);
      }
      throw new Error("Timed out waiting for the next translation request");
    };
    const requestedText = (body: string) => new URLSearchParams(body).get("q") || "";

    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "google", true);
      Zotero.Prefs.set(concurrentPref, 1, true);
      Zotero.Prefs.set(batchPref, 1, true);
      Zotero.Prefs.set(gapPref, 0, true);

      const run = toggleBilingualReading(reader);
      await waitFor(() => bodies.length === 1);
      assert.include(requestedText(bodies[0]), texts[0]);

      // Simulate paging away from Beta and onto Gamma while Alpha is in flight.
      elements[1].getBoundingClientRect = rect(10000);
      elements[2].getBoundingClientRect = rect(0);
      resolvers.shift()?.({ status: 200, response: [[["译文。", "", null, null]]] });

      await waitFor(() => bodies.length === 2);
      assert.include(requestedText(bodies[1]), texts[2]);
      resolvers.shift()?.({ status: 200, response: [[["译文。", "", null, null]]] });

      await waitFor(() => bodies.length === 3);
      assert.include(requestedText(bodies[2]), texts[1]);
      resolvers.shift()?.({ status: 200, response: [[["译文。", "", null, null]]] });

      await run;
    } finally {
      clearTranslationCache();
      (Zotero.Reader as any)._readers = originalReaders;
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("should report reader failures with a non-blocking in-reader notice", async function () {
    this.timeout(10000);
    const toolbarDoc =
      Zotero.getMainWindow().document.implementation.createHTMLDocument("notice-test");
    let alerts = 0;
    const reader = {
      type: "pdf",
      itemID: 2147483641,
      _iframeWindow: {
        document: toolbarDoc,
        alert: () => {
          alerts += 1;
        },
      },
      _internalReader: {},
    };

    await toggleBilingualReading(reader);

    const notice = toolbarDoc.querySelector(
      ".interlinear-error-notice",
    ) as HTMLElement | null;
    assert.exists(notice);
    assert.equal(notice?.getAttribute("role"), "alert");
    assert.isAbove((notice?.textContent || "").trim().length, 2);
    assert.equal(alerts, 0);

    // A second failure updates the existing toast instead of stacking a new one.
    await toggleBilingualReading(reader);
    assert.equal(toolbarDoc.querySelectorAll(".interlinear-error-notice").length, 1);

    const close = notice?.querySelector(
      ".interlinear-error-notice-close",
    ) as HTMLButtonElement | null;
    assert.exists(close);
    assert.isNotEmpty(close?.getAttribute("aria-label") || "");
    close?.dispatchEvent(
      new (Zotero.getMainWindow() as any).MouseEvent("click", { bubbles: true }),
    );
    assert.isNull(toolbarDoc.querySelector(".interlinear-error-notice"));
  });

  it("should translate through the selected Ollama engine", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;
    let requestedURL = "";

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("ollama-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `A synthetic Ollama paragraph ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483645,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "ollama", true);
      (Zotero.HTTP as any).request = async (_method: string, url: string) => {
        requestedURL = url;
        return {
          status: 200,
          response: { message: { content: "Ollama 集成测试译文。" } },
        };
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".interlinear-translation");
      assert.match(requestedURL, /\/api\/chat$/u);
      assert.equal(translated?.textContent, "Ollama 集成测试译文。");
      assert.equal(translated?.getAttribute("data-state"), "done");
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("should translate through Google with the selected language pair", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const sourcePref = "extensions.zotero.interlinear.language.source";
    const targetPref = "extensions.zotero.interlinear.language.target";
    const glossaryPref = "extensions.zotero.interlinear.glossary";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousSource = Zotero.Prefs.get(sourcePref, true);
    const previousTarget = Zotero.Prefs.get(targetPref, true);
    const previousGlossary = Zotero.Prefs.get(glossaryPref, true);
    const previousRequest = Zotero.HTTP.request;
    let requestedMethod = "";
    let requestedURL = "";
    let requestedBody = "";

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("google-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `A synthetic Google paragraph ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483642,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "google", true);
      Zotero.Prefs.set(sourcePref, "en", true);
      Zotero.Prefs.set(targetPref, "zh-CN", true);
      Zotero.Prefs.set(glossaryPref, "source,target\ngene,基因\n", true);
      (Zotero.HTTP as any).request = async (
        method: string,
        url: string,
        options: any,
      ) => {
        requestedMethod = method;
        requestedURL = url;
        requestedBody = String(options?.body || "");
        return {
          status: 200,
          response: JSON.stringify([[["This gene is useful.", "source", null, null, 1]]]),
        };
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".interlinear-translation");
      assert.equal(requestedMethod, "POST");
      assert.match(requestedURL, /translate_a\/t$/u);
      assert.include(requestedBody, "sl=en");
      assert.include(requestedBody, "tl=zh-CN");
      assert.equal(translated?.textContent, "This 基因 is useful.");
      assert.equal(translated?.getAttribute("data-state"), "done");
      assert.match(getCacheEngineTag(), /^google:/u);
      assert.include(getCacheEngineTag(), ":en>zh-CN");
      assert.match(getCacheEngineTag(), /:g:[0-9a-f]{8}$/u);
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of [
        [enginePref, previousEngine],
        [sourcePref, previousSource],
        [targetPref, previousTarget],
        [glossaryPref, previousGlossary],
      ] as Array<[string, unknown]>) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value, true);
      }
    }
  });

  it("switches reading mode to the full page width when a translation starts", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "page-width-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `Reading mode page width ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const appearances: Array<Record<string, unknown>> = [];
    let currentAppearance: Record<string, unknown> = {
      lineHeight: 1.6,
      wordSpacing: 0,
      letterSpacing: 0,
      pageWidth: 0,
      useOriginalFont: true,
    };
    const view = {
      _iframeDocument: doc,
      getData: () => ({ structure: null }),
      get appearance() {
        return currentAppearance;
      },
      setAppearance(value: Record<string, unknown>) {
        currentAppearance = value;
        appearances.push(value);
      },
    };
    const reader = {
      type: "pdf",
      itemID: 2147483631,
      _iframeWindow: { alert: () => undefined },
      _internalReader: { _lastViewPrimary: true, _primarySDTView: view },
    };

    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "google", true);
      (Zotero.HTTP as any).request = async () => ({
        status: 200,
        response: JSON.stringify([[["译文。", "source", null, null, 1]]]),
      });

      await toggleBilingualReading(reader);

      const applied = appearances[appearances.length - 1];
      assert.equal(applied?.pageWidth, 1, "a run must use the full 100% page width");
      assert.equal(applied?.lineHeight, 1.6, "other appearance fields must be preserved");
      assert.isTrue(applied?.useOriginalFont);

      // Hiding and showing cached translations re-applies the full width.
      await toggleBilingualReading(reader);
      currentAppearance = { ...currentAppearance, pageWidth: 0 };
      await toggleBilingualReading(reader);
      assert.equal(appearances[appearances.length - 1]?.pageWidth, 1);
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine as string, true);
    }
  });

  describe("API key storage", function () {
    const prefKey = SECRET_PREFS.openai;
    const fakeKey = "sk-test-000111222333444555";
    let previous: unknown;

    beforeEach(async function () {
      previous = Zotero.Prefs.get(prefKey, true);
      Zotero.Prefs.clear(prefKey, true);
      await initSecrets({ force: true });
    });

    afterEach(async function () {
      if (previous === undefined) Zotero.Prefs.clear(prefKey, true);
      else Zotero.Prefs.set(prefKey, previous as string, true);
      await initSecrets({ force: true });
    });

    it("encrypts stored keys with the OS key store", async function () {
      if (!isKeystoreAvailable()) this.skip();
      this.timeout(10000);

      setSecret(prefKey, fakeKey);
      await whenSecretWritesSettled();

      const stored = String(Zotero.Prefs.get(prefKey, true));
      assert.match(stored, /^oskv1:/u, "the persisted value must be ciphertext");
      assert.notInclude(stored, fakeKey);
      assert.equal(getSecret(prefKey), fakeKey, "the cache must serve the plaintext");
      assert.equal(getSecretStatus(prefKey), "encrypted");
    });

    it("migrates a legacy plaintext key once and stays idempotent", async function () {
      if (!isKeystoreAvailable()) this.skip();
      this.timeout(10000);

      Zotero.Prefs.set(prefKey, fakeKey, true);
      await migratePlaintextSecrets();
      const first = String(Zotero.Prefs.get(prefKey, true));
      assert.match(first, /^oskv1:/u);

      await migratePlaintextSecrets();
      const second = String(Zotero.Prefs.get(prefKey, true));
      assert.equal(second, first, "a second migration must not touch the ciphertext");
    });

    it("never writes plaintext when the key store is unavailable", async function () {
      this.timeout(10000);
      const originalStore = (Zotero as any).OSKeyStore;
      try {
        (Zotero as any).OSKeyStore = undefined;
        setSecret(prefKey, fakeKey);
        await whenSecretWritesSettled();

        assert.equal(
          String(Zotero.Prefs.get(prefKey, true) || ""),
          "",
          "an unusable key store must not fall back to plaintext",
        );
        assert.equal(getSecret(prefKey), fakeKey, "the key stays in memory for this session");
        assert.equal(getSecretStatus(prefKey), "session");
      } finally {
        (Zotero as any).OSKeyStore = originalStore;
      }
    });

    it("keeps an undecryptable value instead of clearing it", async function () {
      if (!isKeystoreAvailable()) this.skip();
      this.timeout(10000);

      Zotero.Prefs.set(prefKey, "oskv1:not-a-real-ciphertext", true);
      await initSecrets({ force: true });

      assert.equal(getSecretStatus(prefKey), "needs-reentry");
      assert.equal(getSecret(prefKey), "", "ciphertext must never be used as a key");
      assert.equal(
        String(Zotero.Prefs.get(prefKey, true)),
        "oskv1:not-a-real-ciphertext",
        "the value must survive so it can be read again later",
      );
    });

    it("reads a key synchronously once initialised", async function () {
      if (!isKeystoreAvailable()) this.skip();
      this.timeout(10000);

      setSecret(prefKey, fakeKey);
      await whenSecretWritesSettled();
      await initSecrets({ force: true });

      // No await after this point: providers read keys synchronously.
      assert.equal(getSecret(prefKey), fakeKey);
    });

    it("clears a key from memory and from the profile", async function () {
      if (!isKeystoreAvailable()) this.skip();
      this.timeout(10000);

      setSecret(prefKey, fakeKey);
      await whenSecretWritesSettled();
      setSecret(prefKey, "");
      await whenSecretWritesSettled();

      assert.equal(getSecret(prefKey), "");
      assert.equal(String(Zotero.Prefs.get(prefKey, true) || ""), "");
    });
  });

  it("should refuse to follow a redirect that would resend the key", async function () {
    this.timeout(10000);
    const originalRequest = Zotero.HTTP.request;
    const calls: Array<{ url: string; options: any }> = [];
    // Test double: a 302 is exactly what Zotero.HTTP.request returns when
    // followRedirects is false (see xpcom/http.js).
    (Zotero.HTTP as any).request = async (_method: string, url: string, options: any) => {
      calls.push({ url, options });
      return {
        status: 302,
        getResponseHeader: (name: string) =>
          String(name).toLowerCase() === "location"
            ? "https://evil.example/v1/chat/completions"
            : null,
      };
    };

    try {
      let failure: any = null;
      try {
        await requestOpenAITranslation(
          {
            endpoint: "https://api.example.com/v1/chat/completions",
            apiKey: "sk-test-000111222333444555",
            model: "gpt-test",
            systemPrompt: "translate",
            temperature: 0.2,
            timeoutMs: 1000,
          },
          "hello",
        );
      } catch (error) {
        failure = error;
      }

      assert.exists(failure, "a redirect must not be treated as success");
      assert.equal(calls.length, 1, "the redirect target must never be requested");
      assert.equal(calls[0].url, "https://api.example.com/v1/chat/completions");
      assert.equal(calls[0].options.followRedirects, false);
      // Integration tests import src modules directly, so getString() degrades
      // to the message id here; assert on the redirect message either way.
      assert.match(String(failure.message), /provider-error-redirect/u);
      assert.notInclude(String(failure.message), "sk-test-000111222333444555");
    } finally {
      Zotero.HTTP.request = originalRequest;
    }
  });

  it("should translate through OpenAI-compatible endpoints without leaking the key", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const apiKeyPref = "extensions.zotero.interlinear.openai.apiKey";
    const glossaryPref = "extensions.zotero.interlinear.glossary";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousApiKey = Zotero.Prefs.get(apiKeyPref, true);
    const previousGlossary = Zotero.Prefs.get(glossaryPref, true);
    const previousRequest = Zotero.HTTP.request;
    const secret = `sk-integration-${Date.now()}`;
    let requestedURL = "";
    let requestedHeaders: Record<string, string> = {};
    let requestedBody: any = null;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("openai-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `A synthetic OpenAI paragraph ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483641,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "openai", true);
      Zotero.Prefs.set(apiKeyPref, secret, true);
      Zotero.Prefs.set(glossaryPref, "gene\t基因", true);
      (Zotero.HTTP as any).request = async (
        _method: string,
        url: string,
        options: any,
      ) => {
        requestedURL = url;
        requestedHeaders = options?.headers || {};
        requestedBody = JSON.parse(String(options?.body || "{}"));
        return {
          status: 200,
          response: JSON.stringify({
            choices: [{ message: { content: "OpenAI 集成测试译文。" } }],
          }),
        };
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".interlinear-translation");
      assert.match(requestedURL, /\/v1\/chat\/completions$/u);
      assert.equal(requestedHeaders.Authorization, `Bearer ${secret}`);
      assert.equal(requestedBody?.messages?.[1]?.content, paragraph.textContent);
      assert.include(requestedBody?.messages?.[0]?.content, "gene => 基因");
      assert.equal(translated?.textContent, "OpenAI 集成测试译文。");
      assert.match(getCacheEngineTag(), /:g:[0-9a-f]{8}$/u);
      assert.notInclude(getCacheEngineTag(), secret);
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of [
        [enginePref, previousEngine],
        [apiKeyPref, previousApiKey],
        [glossaryPref, previousGlossary],
      ] as Array<[string, unknown]>) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value, true);
      }
    }
  });

  it("should translate through Claude without leaking the key", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const apiKeyPref = "extensions.zotero.interlinear.claude.apiKey";
    const endpointPref = "extensions.zotero.interlinear.claude.endpoint";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousApiKey = Zotero.Prefs.get(apiKeyPref, true);
    const previousEndpoint = Zotero.Prefs.get(endpointPref, true);
    const previousRequest = Zotero.HTTP.request;
    const secret = `sk-ant-integration-${Date.now()}`;
    let requestedURL = "";
    let requestedHeaders: Record<string, string> = {};
    let requestedBody: any = null;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("claude-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `A synthetic Claude paragraph ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483639,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "claude", true);
      Zotero.Prefs.set(apiKeyPref, secret, true);
      Zotero.Prefs.set(endpointPref, "https://api.anthropic.com", true);
      (Zotero.HTTP as any).request = async (
        _method: string,
        url: string,
        options: any,
      ) => {
        requestedURL = url;
        requestedHeaders = options?.headers || {};
        requestedBody = JSON.parse(String(options?.body || "{}"));
        return {
          status: 200,
          response: JSON.stringify({
            content: [
              { type: "thinking", thinking: "hidden" },
              { type: "text", text: "Claude 集成测试译文。" },
            ],
          }),
        };
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".interlinear-translation");
      assert.equal(requestedURL, "https://api.anthropic.com/v1/messages");
      assert.equal(requestedHeaders["x-api-key"], secret);
      assert.equal(requestedHeaders["anthropic-version"], "2023-06-01");
      assert.equal(requestedBody?.messages?.[0]?.content?.[0]?.text, paragraph.textContent);
      assert.include(requestedBody?.system || "", "源语言");
      assert.equal(translated?.textContent, "Claude 集成测试译文。");
      assert.match(getCacheEngineTag(), /^claude:/u);
      assert.notInclude(getCacheEngineTag(), secret);
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of [
        [enginePref, previousEngine],
        [apiKeyPref, previousApiKey],
        [endpointPref, previousEndpoint],
      ] as Array<[string, unknown]>) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value, true);
      }
    }
  });

  it("should translate through Gemini without leaking the key", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const apiKeyPref = "extensions.zotero.interlinear.gemini.apiKey";
    const baseURLPref = "extensions.zotero.interlinear.gemini.baseUrl";
    const modelPref = "extensions.zotero.interlinear.gemini.model";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousApiKey = Zotero.Prefs.get(apiKeyPref, true);
    const previousBaseURL = Zotero.Prefs.get(baseURLPref, true);
    const previousModel = Zotero.Prefs.get(modelPref, true);
    const previousRequest = Zotero.HTTP.request;
    const secret = `AIza-integration-${Date.now()}`;
    let requestedURL = "";
    let requestedHeaders: Record<string, string> = {};
    let requestedBody: any = null;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("gemini-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `A synthetic Gemini paragraph ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483638,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "gemini", true);
      Zotero.Prefs.set(apiKeyPref, secret, true);
      Zotero.Prefs.set(baseURLPref, "https://generativelanguage.googleapis.com", true);
      Zotero.Prefs.set(modelPref, "gemini-2.5-flash", true);
      (Zotero.HTTP as any).request = async (
        _method: string,
        url: string,
        options: any,
      ) => {
        requestedURL = url;
        requestedHeaders = options?.headers || {};
        requestedBody = JSON.parse(String(options?.body || "{}"));
        return {
          status: 200,
          response: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ thought: true, text: "hidden" }, { text: "Gemini 集成测试译文。" }],
                },
              },
            ],
          }),
        };
      };

      await toggleBilingualReading(reader);

      const translated = doc.querySelector(".interlinear-translation");
      assert.equal(
        requestedURL,
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      );
      assert.equal(requestedHeaders["x-goog-api-key"], secret);
      assert.equal(requestedBody?.contents?.[0]?.parts?.[0]?.text, paragraph.textContent);
      assert.include(requestedBody?.systemInstruction?.parts?.[0]?.text || "", "源语言");
      assert.equal(translated?.textContent, "Gemini 集成测试译文。");
      assert.match(getCacheEngineTag(), /^gemini:/u);
      assert.notInclude(getCacheEngineTag(), secret);
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of [
        [enginePref, previousEngine],
        [apiKeyPref, previousApiKey],
        [baseURLPref, previousBaseURL],
        [modelPref, previousModel],
      ] as Array<[string, unknown]>) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value, true);
      }
    }
  });

  it("should skip the configured number of trailing PDF pages", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const skipPref = "extensions.zotero.interlinear.skipLastPages";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousSkip = Zotero.Prefs.get(skipPref, true);
    const previousRequest = Zotero.HTTP.request;
    let requestCount = 0;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("range-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    for (const [refPath, text] of [
      ["0", "Paragraph on the first page."],
      ["1", "Paragraph on the final page."],
    ]) {
      const paragraph = doc.createElement("p");
      paragraph.dataset.refPath = refPath;
      paragraph.textContent = text;
      content.append(paragraph);
    }
    doc.body.append(content);

    const structure = {
      catalog: {
        pages: [{ contentRange: [[0], [1]] }, { contentRange: [[1], [2]] }],
      },
    };
    const reader = {
      itemID: 2147483646,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "google", true);
      Zotero.Prefs.set(skipPref, 1, true);
      (Zotero.HTTP as any).request = async () => {
        requestCount += 1;
        return {
          status: 200,
          response: [[["第一页译文。", "source", null, null]]],
        };
      };

      await toggleBilingualReading(reader);

      const translations = doc.querySelectorAll(".interlinear-translation");
      assert.equal(requestCount, 1);
      assert.equal(translations.length, 1);
      assert.equal(translations[0].textContent, "第一页译文。");
      assert.equal(content.querySelector('[data-ref-path="1"]')?.nextElementSibling, null);
    } finally {
      await toggleBilingualReading(reader);
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousSkip === undefined) Zotero.Prefs.clear(skipPref, true);
      else Zotero.Prefs.set(skipPref, previousSkip, true);
    }
  });

  it("should translate one paragraph and one selection on demand", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;
    const requested: string[] = [];
    const stamp = Date.now();

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "on-demand-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `On demand paragraph ${stamp}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483639,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "google", true);
      (Zotero.HTTP as any).request = async (
        _method: string,
        _url: string,
        options: Record<string, any>,
      ) => {
        const text = new URLSearchParams(String(options?.body || "")).get("q") || "";
        requested.push(text);
        return {
          status: 200,
          response: [[[`译文：${text}`, text, null, null]]],
        };
      };

      await translateReaderParagraph(reader, paragraph);
      const block = paragraph.nextElementSibling as HTMLElement;
      assert.equal(block?.className, "interlinear-translation");
      assert.equal(block?.getAttribute("data-state"), "done");
      assert.equal(block?.textContent, `On demand paragraph ${stamp}.`);
      assert.isTrue(paragraph.classList.contains("interlinear-source"));

      await translateReaderParagraph(reader, paragraph);
      assert.equal(requested.length, 1);

      const selected = await translateSelectedText(reader, `  Selected\n text ${stamp}.  `);
      assert.equal(requested.length, 2);
      assert.equal(requested[1], `Selected text ${stamp}.`);
      assert.equal(selected, `Selected text ${stamp}.`);

      const cached = await translateSelectedText(reader, `Selected text ${stamp}.`);
      assert.equal(requested.length, 2);
      assert.equal(cached, `Selected text ${stamp}.`);
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("should open a selection popup and translate one paragraph from Alt triggers", async function () {
    this.timeout(10000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "interaction-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const first = doc.createElement("p");
    first.dataset.refPath = "0";
    first.textContent = "First paragraph for Alt triggers.";
    const second = doc.createElement("p");
    second.dataset.refPath = "1";
    second.textContent = "Second paragraph for the selection popup.";
    content.append(first, second);
    doc.body.append(content);

    let selectionText = "Selected   passage\nfor popup";
    let selectionNode: Node = first.firstChild || first;
    const selectedCalls: string[] = [];
    const paragraphCalls: string[] = [];
    const paragraphToggles: boolean[] = [];
    const controller = attachReaderInteractions(
      doc,
      {
        translateSelection: async (text) => {
          selectedCalls.push(text);
          return "Popup translation.";
        },
        translateParagraph: async (source, options) => {
          paragraphCalls.push(source.dataset.refPath || "");
          paragraphToggles.push(Boolean(options?.toggle));
        },
      },
      {
        getSelection: () => ({
          toString: () => selectionText,
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => ({
            startContainer: selectionNode,
            commonAncestorContainer: selectionNode,
            getBoundingClientRect: () => ({
              left: 20,
              top: 30,
              right: 200,
              bottom: 44,
            }),
          }),
        }),
        setTimer: (callback) => callback(),
      },
    );

    try {
      const win = Zotero.getMainWindow() as any;
      first.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));

      const popup = doc.querySelector(".interlinear-selection-popup") as HTMLElement;
      assert.exists(popup);
      assert.isFalse(popup.hidden);
      const button = popup.querySelector(".interlinear-selection-translate") as HTMLButtonElement;
      assert.isNotEmpty(button?.textContent || "");
      button.click();

      for (let attempt = 0; attempt < 100; attempt++) {
        const result = popup.querySelector(".interlinear-selection-result");
        if (result?.getAttribute("data-state") === "done") break;
        await Zotero.Promise.delay(20);
      }
      assert.deepEqual(selectedCalls, ["Selected passage for popup"]);
      assert.equal(
        popup.querySelector(".interlinear-selection-result")?.textContent,
        "Popup translation.",
      );

      first.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, altKey: true }));
      assert.isTrue(first.classList.contains("interlinear-source-hover"));
      first.dispatchEvent(new win.MouseEvent("click", { bubbles: true, altKey: true }));
      assert.deepEqual(paragraphCalls, ["0"]);
      assert.deepEqual(paragraphToggles, [true]);
      assert.isFalse(first.classList.contains("interlinear-source-hover"));

      selectionText = "Second paragraph";
      selectionNode = second.firstChild || second;
      second.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          altKey: true,
          key: "Enter",
        }),
      );
      assert.deepEqual(paragraphCalls, ["0", "1"]);
      assert.deepEqual(paragraphToggles, [true, true]);
    } finally {
      controller.dispose();
    }

    assert.notExists(doc.querySelector(".interlinear-selection-popup"));
    assert.isFalse(first.classList.contains("interlinear-source-hover"));
  });

  it("should target the hovered paragraph with a plain-key shortcut", async function () {
    this.timeout(10000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "plain-key-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const source = doc.createElement("p");
    source.dataset.refPath = "0";
    source.textContent = "Paragraph under the pointer.";
    const block = doc.createElement("div");
    block.className = "interlinear-translation";
    block.dataset.state = "done";
    block.textContent = "译文。";
    const input = doc.createElement("input");
    content.append(source, block, input);
    doc.body.append(content);

    const calls: Array<{ path?: string; toggle?: boolean }> = [];
    const controller = attachReaderInteractions(
      doc,
      {
        translateSelection: async () => "",
        translateParagraph: async (element, options) => {
          calls.push({ path: element.dataset.refPath, toggle: options?.toggle });
        },
      },
      {
        getShortcutSettings: () => ({
          enabled: true,
          spec: parseShortcut("j", { allowPlainKey: true }),
        }),
      },
    );

    try {
      const win = Zotero.getMainWindow() as any;
      // No Alt: hovering alone picks the paragraph, including its translation.
      block.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true }));
      doc.dispatchEvent(
        new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "j" }),
      );
      assert.deepEqual(calls, [{ path: "0", toggle: true }]);

      // Typing the same key into a control must stay ordinary input.
      input.dispatchEvent(
        new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "j" }),
      );
      assert.lengthOf(calls, 1);
    } finally {
      controller.dispose();
    }
  });

  it("should translate a paragraph and restore it on the second trigger", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;
    const requested: string[] = [];
    const stamp = Date.now();

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "paragraph-toggle-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `Toggle paragraph ${stamp}.`;
    content.append(paragraph);
    doc.body.append(content);

    const reader = {
      itemID: 2147483638,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    try {
      Zotero.Prefs.set(enginePref, "google", true);
      (Zotero.HTTP as any).request = async (
        _method: string,
        _url: string,
        options: Record<string, any>,
      ) => {
        const text = new URLSearchParams(String(options?.body || "")).get("q") || "";
        requested.push(text);
        return {
          status: 200,
          response: [[[`译文：${text}`, text, null, null]]],
        };
      };

      await translateReaderParagraph(reader, paragraph, { toggle: true });
      assert.equal(requested.length, 1);
      assert.equal(
        paragraph.nextElementSibling?.getAttribute("data-state"),
        "done",
      );
      assert.isTrue(paragraph.classList.contains("interlinear-source"));

      await translateReaderParagraph(reader, paragraph, { toggle: true });
      assert.equal(requested.length, 1);
      assert.isNull(paragraph.nextElementSibling);
      assert.isFalse(paragraph.classList.contains("interlinear-source"));
      assert.lengthOf(doc.querySelectorAll(".interlinear-translation"), 0);

      await translateReaderParagraph(reader, paragraph, { toggle: true });
      assert.equal(requested.length, 1, "the cached translation is reused");
      assert.equal(
        paragraph.nextElementSibling?.getAttribute("data-state"),
        "done",
      );
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("removes a failed paragraph block when the shortcut toggles it", async function () {
    this.timeout(10000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "paragraph-toggle-error-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = "Failed paragraph toggle.";
    paragraph.classList.add("interlinear-source");
    const block = doc.createElement("div");
    block.className = "interlinear-translation";
    block.dataset.state = "error";
    block.textContent = "翻译失败";
    content.append(paragraph, block);
    doc.body.append(content);

    const reader = {
      itemID: 2147483639,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };

    await translateReaderParagraph(reader, paragraph, { toggle: true });
    assert.isNull(paragraph.nextElementSibling, "a failed block is taken down");
    assert.isFalse(paragraph.classList.contains("interlinear-source"));
    assert.lengthOf(doc.querySelectorAll(".interlinear-translation"), 0);
  });

  it("should retry a failed block on click but restore it with Alt+click", async function () {
    this.timeout(10000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "failed-block-click-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const source = doc.createElement("p");
    source.dataset.refPath = "2";
    source.textContent = "Failed source paragraph.";
    const block = doc.createElement("div");
    block.className = "interlinear-translation";
    block.dataset.state = "error";
    block.textContent = "错误";
    content.append(source, block);
    doc.body.append(content);

    const calls: Array<{ force?: boolean; toggle?: boolean }> = [];
    const controller = attachReaderInteractions(doc, {
      translateSelection: async () => "",
      translateParagraph: async (_element, options) => {
        calls.push({ force: options?.force, toggle: options?.toggle });
      },
    });

    try {
      const win = Zotero.getMainWindow() as any;
      block.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.deepEqual(calls, [{ force: undefined, toggle: undefined }]);

      block.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true }));
      block.dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }),
      );
      assert.deepEqual(calls[1], { force: undefined, toggle: true });
    } finally {
      controller.dispose();
    }
  });

  it("should offer block actions from right-click and double-click", async function () {
    this.timeout(10000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "block-menu-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const source = doc.createElement("p");
    source.dataset.refPath = "0";
    source.textContent = "Source paragraph for the block menu.";
    const block = doc.createElement("div");
    block.className = "interlinear-translation";
    block.dataset.state = "done";
    block.textContent = "译文段落。";
    content.append(source, block);
    doc.body.append(content);
    const calls: Array<{ text: string; force?: boolean }> = [];
    const controller = attachReaderInteractions(doc, {
      translateSelection: async () => "",
      translateParagraph: async (element, options) => {
        calls.push({ text: element.textContent || "", force: options?.force });
      },
    });

    try {
      const win = Zotero.getMainWindow() as any;
      block.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 50,
        }),
      );
      const menu = doc.querySelector(".interlinear-reader-menu") as HTMLElement | null;
      assert.exists(menu);
      assert.equal(menu?.querySelectorAll(".interlinear-reader-menu-item").length, 3);
      (menu?.querySelector('[data-action="retranslate"]') as HTMLButtonElement | null)?.click();
      assert.equal(calls.length, 1);
      assert.isTrue(calls[0].force);
      assert.include(calls[0].text, "Source paragraph");

      block.dispatchEvent(
        new win.MouseEvent("dblclick", {
          bubbles: true,
          cancelable: true,
          clientX: 44,
          clientY: 54,
        }),
      );
      assert.exists(doc.querySelector(".interlinear-reader-menu"));
    } finally {
      controller.dispose();
      (doc.querySelector(".interlinear-reader-menu") as HTMLElement | null)?.remove();
    }
  });

  it("should translate a single paragraph on Alt+click and respect shortcut settings", async function () {
    this.timeout(10000);
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "interaction-settings-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const first = doc.createElement("p");
    first.dataset.refPath = "0";
    first.textContent = "First paragraph for Alt+click translation.";
    const second = doc.createElement("p");
    second.dataset.refPath = "1";
    second.textContent = "Second paragraph for the custom shortcut.";
    content.append(first, second);
    doc.body.append(content);

    let shortcutSettings = {
      enabled: true,
      spec: parseShortcut("Ctrl+Shift+T"),
    };
    let selection: any = null;
    const paragraphCalls: string[] = [];
    const controller = attachReaderInteractions(
      doc,
      {
        translateSelection: async () => "",
        translateParagraph: async (source) => {
          paragraphCalls.push(source.dataset.refPath || "");
        },
      },
      {
        getSelection: () => selection,
        getShortcutSettings: () => shortcutSettings,
      },
    );

    try {
      const win = Zotero.getMainWindow() as any;
      // Plain pointer movement and an ordinary click never translate.
      first.dispatchEvent(
        new win.MouseEvent("mousemove", { bubbles: true, clientX: 10, clientY: 10 }),
      );
      first.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.deepEqual(paragraphCalls, []);

      // Alt-hover only marks the target; the click performs the translation.
      first.dispatchEvent(
        new win.MouseEvent("mousemove", {
          bubbles: true,
          altKey: true,
          clientX: 12,
          clientY: 12,
        }),
      );
      assert.isTrue(first.classList.contains("interlinear-source-hover"));
      assert.deepEqual(paragraphCalls, []);

      first.dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }),
      );
      assert.deepEqual(paragraphCalls, ["0"]);
      assert.isFalse(first.classList.contains("interlinear-source-hover"));

      selection = {
        toString: () => "Second paragraph",
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => ({ startContainer: second.firstChild || second }),
      };
      second.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          altKey: true,
          key: "Enter",
        }),
      );
      assert.deepEqual(paragraphCalls, ["0"]);

      second.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          shiftKey: true,
          key: "T",
        }),
      );
      assert.deepEqual(paragraphCalls, ["0", "1"]);

      shortcutSettings = { enabled: false, spec: parseShortcut("Ctrl+Shift+T") };
      first.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          shiftKey: true,
          key: "T",
        }),
      );
      assert.deepEqual(paragraphCalls, ["0", "1"]);
    } finally {
      controller.dispose();
    }
  });

  it("should retry failed and paused paragraphs from the translation block", function () {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("retry-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const source = doc.createElement("p");
    source.dataset.refPath = "0";
    source.textContent = "A paragraph whose translation failed.";
    const block = doc.createElement("div");
    block.className = "interlinear-translation";
    block.dataset.state = "error";
    block.textContent = "Translation failed: offline";
    content.append(source, block);
    doc.body.append(content);

    let collapsed = true;
    const calls: string[] = [];
    const controller = attachReaderInteractions(
      doc,
      {
        translateSelection: async () => "",
        translateParagraph: async (element) => {
          calls.push(element.dataset.refPath || "");
        },
      },
      {
        getSelection: () => ({
          toString: () => "selected error text",
          isCollapsed: collapsed,
          rangeCount: 1,
          getRangeAt: () => ({ startContainer: block }),
        }),
      },
    );

    try {
      const win = Zotero.getMainWindow() as any;
      block.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.deepEqual(calls, ["0"]);

      // Selecting text inside a failure message must not trigger a retry.
      collapsed = false;
      block.dataset.state = "paused";
      block.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.deepEqual(calls, ["0"]);

      collapsed = true;
      block.dispatchEvent(
        new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
      );
      assert.deepEqual(calls, ["0", "0"]);
    } finally {
      controller.dispose();
    }
  });

  it("should show progress and cancel a running translation from the reader toolbar", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "progress-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const paragraph = doc.createElement("p");
    paragraph.dataset.refPath = "0";
    paragraph.textContent = `A paragraph that waits for progress ${Date.now()}.`;
    content.append(paragraph);
    doc.body.append(content);

    const toolbarDoc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "toolbar-progress-test",
    );
    const reader = {
      type: "pdf",
      itemID: 2147483638,
      _iframeWindow: { document: toolbarDoc, alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };
    renderReaderToolbar({
      reader,
      doc: toolbarDoc,
      append: (...elements: HTMLElement[]) => toolbarDoc.body.append(...elements),
    });

    const progress = toolbarDoc.querySelector(".interlinear-progress") as HTMLElement;
    const toggle = toolbarDoc.querySelector(".interlinear-toolbar-button") as HTMLButtonElement;
    assert.exists(progress);
    assert.exists(toggle);
    assert.isTrue(progress.hidden);
    const idleTitle = toggle.title;
    assert.isNotEmpty(idleTitle);

    let resolveTranslation: (value: any) => void = () => undefined;
    let requested = false;
    (Zotero.HTTP as any).request = () => {
      requested = true;
      return new Promise((resolve) => {
        resolveTranslation = resolve;
      });
    };

    try {
      Zotero.Prefs.set(enginePref, "ollama", true);
      const run = toggleBilingualReading(reader);

      for (let attempt = 0; attempt < 200; attempt++) {
        if (!progress.hidden && progress.textContent === "0/1") break;
        await Zotero.Promise.delay(20);
      }
      assert.isTrue(requested);
      assert.isFalse(progress.hidden);
      assert.equal(progress.textContent, "0/1");
      assert.notEqual(toggle.title, idleTitle);

      await toggleBilingualReading(reader);
      assert.isTrue(progress.hidden);
      assert.equal(toggle.getAttribute("aria-pressed"), "false");
      assert.equal(toggle.title, getString("toolbar-toggle-resume-title"));
      const pausedBlock = doc.querySelector(".interlinear-translation") as HTMLElement;
      assert.exists(pausedBlock);
      assert.equal(pausedBlock.dataset.state, "paused");
      assert.equal(content.dataset.interlinearHidden, "true");

      resolveTranslation({
        status: 200,
        response: { message: { content: "late" } },
      });
      await run;

      (Zotero.HTTP as any).request = async () => ({
        status: 200,
        response: { message: { content: "完成后的译文。" } },
      });
      await toggleBilingualReading(reader);
      assert.equal(
        doc.querySelector(".interlinear-translation")?.textContent,
        "完成后的译文。",
      );
      assert.equal(doc.querySelector(".interlinear-translation")?.getAttribute("data-state"), "done");
      assert.isUndefined(content.dataset.interlinearHidden);
      assert.isTrue(progress.hidden);
      assert.equal(toggle.getAttribute("aria-pressed"), "true");
      assert.equal(toggle.title, getString("toolbar-toggle-hide-title"));
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("shrinks the reader toolbar icon and exposes maintenance actions from its context menu", function () {
    this.timeout(10000);
    const modePref = "extensions.zotero.interlinear.displayMode";
    const previousMode = Zotero.Prefs.get(modePref, true);
    const originalReaders = (Zotero.Reader as any)._readers;

    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "menu-sdt-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    doc.body.append(content);

    const toolbarDoc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "menu-toolbar-test",
    );
    const reader = {
      type: "pdf",
      itemID: 2147483637,
      _iframeWindow: { document: toolbarDoc, alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };
    (Zotero.Reader as any)._readers = [reader];

    try {
      renderReaderToolbar({
        reader,
        doc: toolbarDoc,
        append: (...elements: HTMLElement[]) => toolbarDoc.body.append(...elements),
      });

      const toggle = toolbarDoc.querySelector(
        ".interlinear-toolbar-button",
      ) as HTMLButtonElement;
      const icon = toggle?.querySelector("img") as HTMLImageElement | null;
      assert.exists(icon);
      assert.match(String(icon?.src), /^data:image\/png;base64,/);
      assert.equal(icon?.style.width, "16px");
      assert.equal(icon?.style.height, "16px");

      const win = Zotero.getMainWindow() as any;
      toggle.dispatchEvent(
        new win.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 24,
          clientY: 32,
        }),
      );

      const menu = toolbarDoc.querySelector(".interlinear-reader-menu") as HTMLElement;
      assert.exists(menu);
      const actions = Array.from(menu.querySelectorAll("button[data-action]")).map(
        (button) => button.getAttribute("data-action"),
      );
      assert.deepEqual(actions, [
        "paragraph-mode",
        "refresh",
        "cancel",
        "export",
        "settings",
      ]);
      const cancel = menu.querySelector('[data-action="cancel"]') as HTMLButtonElement;
      assert.isTrue(cancel.disabled, "Cancel is only available while a run is active");

      toolbarDoc.dispatchEvent(
        new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }),
      );
      assert.notExists(toolbarDoc.querySelector(".interlinear-reader-menu"));
    } finally {
      (Zotero.Reader as any)._readers = originalReaders;
      if (previousMode === undefined) Zotero.Prefs.clear(modePref, true);
      else Zotero.Prefs.set(modePref, previousMode, true);
    }
  });
});

describe("reader toggle", function () {
  function makeReader(doc: Document, itemID: number) {
    return {
      type: "pdf",
      itemID,
      _iframeWindow: { alert: () => undefined },
      _internalReader: {
        _lastViewPrimary: true,
        _primarySDTView: {
          _iframeDocument: doc,
          getData: () => ({ structure: null }),
        },
      },
    };
  }

  function makeDoc(texts: string[]) {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument("toggle-test");
    const content = doc.createElement("div");
    content.id = "sdt-content";
    const elements = texts.map((text, index) => {
      const paragraph = doc.createElement("p");
      paragraph.dataset.refPath = String(index);
      paragraph.textContent = `${text} ${Date.now()}.`;
      content.append(paragraph);
      return paragraph;
    });
    doc.body.append(content);
    return { doc, content, elements };
  }

  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (condition()) return;
      await Zotero.Promise.delay(20);
    }
    throw new Error("Timed out waiting for the next translation request");
  };

  it("pauses mid-run keeping completed blocks and resumes only unfinished paragraphs", async function () {
    this.timeout(15000);
    const prefs = [
      "extensions.zotero.interlinear.engine",
      "extensions.zotero.interlinear.maxConcurrent",
      "extensions.zotero.interlinear.maxBatchParagraphs",
      "extensions.zotero.interlinear.requestGapMs",
    ];
    const previous = new Map<string, unknown>(prefs.map((key) => [key, Zotero.Prefs.get(key, true)]));
    const previousRequest = Zotero.HTTP.request;
    const { doc, content, elements } = makeDoc(["Alpha pause", "Beta pause", "Gamma pause"]);
    const reader = makeReader(doc, 2147483630);

    const bodies: string[] = [];
    const urls: string[] = [];
    const methods: string[] = [];
    const resolvers: Array<(value: any) => void> = [];
    (Zotero.HTTP as any).request = (method: string, url: string, options: any) => {
      methods.push(method);
      urls.push(url);
      bodies.push(String(options?.body || ""));
      return new Promise((resolve) => resolvers.push(resolve));
    };
    const requestedText = (body: string) => new URLSearchParams(body).get("q") || "";
    const ok = () => ({ status: 200, response: [[["译文。", "", null, null]]] });

    try {
      clearTranslationCache();
      Zotero.Prefs.set(prefs[0], "google", true);
      Zotero.Prefs.set(prefs[1], 1, true);
      Zotero.Prefs.set(prefs[2], 1, true);
      Zotero.Prefs.set(prefs[3], 0, true);

      const run = toggleBilingualReading(reader);
      await waitFor(() => bodies.length === 1);
      assert.include(requestedText(bodies[0]), "Alpha pause");
      resolvers.shift()?.(ok());

      await waitFor(() => bodies.length === 2);
      assert.include(requestedText(bodies[1]), "Beta pause");

      // Pause + hide while Beta is in flight; Alpha is already done.
      await toggleBilingualReading(reader);
      assert.equal(content.dataset.interlinearHidden, "true");
      assert.equal(elements[0].nextElementSibling?.getAttribute("data-state"), "done");
      assert.equal(elements[1].nextElementSibling?.getAttribute("data-state"), "paused");
      assert.equal(bodies.length, 2, "Pausing must not start new requests");

      resolvers.shift()?.(ok());
      await run;

      // Resume: Alpha comes from cache, only Beta and Gamma are re-requested.
      const resume = toggleBilingualReading(reader);
      await waitFor(() => bodies.length === 3);
      assert.include(requestedText(bodies[2]), "Beta pause");
      assert.isUndefined(content.dataset.interlinearHidden);
      resolvers.shift()?.(ok());
      await waitFor(() => bodies.length === 4);
      assert.include(
        requestedText(bodies[3]),
        "Gamma pause",
        JSON.stringify(methods.map((method, index) => `${method} ${urls[index]}`)),
      );
      resolvers.shift()?.(ok());
      await resume;

      for (const element of elements) {
        assert.equal(element.nextElementSibling?.getAttribute("data-state"), "done");
      }
      assert.equal(bodies.length, 4, "Completed paragraphs must not be requested again");
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      for (const [key, value] of previous) {
        if (value === undefined) Zotero.Prefs.clear(key, true);
        else Zotero.Prefs.set(key, value as any, true);
      }
    }
  });

  it("toggles each reader independently", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousRequest = Zotero.HTTP.request;
    const a = makeDoc(["Reader A paragraph"]);
    const b = makeDoc(["Reader B paragraph"]);
    const readerA = makeReader(a.doc, 2147483629);
    const readerB = makeReader(b.doc, 2147483628);

    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "google", true);
      (Zotero.HTTP as any).request = async () => ({
        status: 200,
        response: [[["独立译文。", "", null, null]]],
      });

      await toggleBilingualReading(readerA);
      assert.equal(a.doc.querySelectorAll(".interlinear-translation").length, 1);
      assert.equal(b.doc.querySelectorAll(".interlinear-translation").length, 0);

      await toggleBilingualReading(readerA);
      assert.equal(a.content.dataset.interlinearHidden, "true");
      assert.isUndefined(b.content.dataset.interlinearHidden);

      await toggleBilingualReading(readerB);
      assert.equal(b.doc.querySelectorAll(".interlinear-translation").length, 1);
      assert.isUndefined(b.content.dataset.interlinearHidden);
      assert.equal(a.content.dataset.interlinearHidden, "true");
      assert.equal(a.doc.querySelectorAll(".interlinear-translation").length, 1);
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
    }
  });

  it("reveals hidden translations on Alt-click without re-requesting done blocks", async function () {
    this.timeout(10000);
    const enginePref = "extensions.zotero.interlinear.engine";
    const displayModePref = "extensions.zotero.interlinear.displayMode";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousDisplayMode = Zotero.Prefs.get(displayModePref, true);
    const previousRequest = Zotero.HTTP.request;
    const { doc, content, elements } = makeDoc(["Alt reveal paragraph"]);
    const reader = makeReader(doc, 2147483627);
    let requests = 0;

    try {
      clearTranslationCache();
      Zotero.Prefs.set(enginePref, "google", true);
      // The reveal path re-applies the saved layout; pin it so a profile left
      // in another mode by an earlier run cannot change the expected value.
      Zotero.Prefs.set(displayModePref, "top-bottom", true);
      (Zotero.HTTP as any).request = async () => {
        requests += 1;
        return { status: 200, response: [[["揭示译文。", "", null, null]]] };
      };

      await toggleBilingualReading(reader);
      await toggleBilingualReading(reader);
      assert.equal(content.dataset.interlinearHidden, "true");
      const requestsAfterHide = requests;

      const win = Zotero.getMainWindow() as any;
      elements[0].dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }),
      );
      await waitFor(() => content.dataset.interlinearHidden === undefined);
      assert.equal(content.dataset.interlinearDisplay, "top-bottom");
      assert.equal(requests, requestsAfterHide, "A done block must not be re-requested");
      assert.equal(elements[0].nextElementSibling?.getAttribute("data-state"), "done");
    } finally {
      clearTranslationCache();
      (Zotero.HTTP as any).request = previousRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousDisplayMode === undefined) Zotero.Prefs.clear(displayModePref, true);
      else Zotero.Prefs.set(displayModePref, previousDisplayMode, true);
    }
  });

});

describe("chat", function () {
  function createSdtDocument(texts: string[]) {
    const doc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "chat-context-test",
    );
    const content = doc.createElement("div");
    content.id = "sdt-content";
    doc.body.append(content);
    const paragraphs = texts.map((text, index) => {
      const paragraph = doc.createElement("p");
      paragraph.dataset.refPath = `0/${index}`;
      paragraph.textContent = text;
      content.append(paragraph);
      return paragraph;
    });
    return { doc, paragraphs };
  }

  it("registers a reader-only chat section", function () {
    const data = (Zotero.ItemPaneManager as any).customSectionData;
    // Zotero namespaces custom pane IDs with the plugin ID before validation.
    const section = (data.options as any[]).find((option) =>
      String(option.paneID).endsWith("-interlinear-chat"),
    );
    assert.exists(section);
    assert.equal(section.pluginID, config.addonID);
    assert.equal(
      section.header.l10nID,
      `${config.addonRef}-item-section-chat-head-text`,
    );
    assert.include(section.bodyXHTML, "interlinear-chat-root");
    assert.include(section.bodyXHTML, "interlinear-chat-privacy");
    assert.include(section.bodyXHTML, "interlinear-actions-toggle");
    assert.include(section.bodyXHTML, "interlinear-action-toggle");
    assert.include(section.bodyXHTML, "interlinear-action-refresh");
    assert.include(section.bodyXHTML, "interlinear-action-cancel");
    assert.include(section.bodyXHTML, "interlinear-action-export");
    assert.include(section.bodyXHTML, "interlinear-action-settings");
    assert.include(section.bodyXHTML, "interlinear-display-mode");

    const states: boolean[] = [];
    const setEnabled = (value: boolean) => states.push(value);
    section.onItemChange({ tabType: "reader", setEnabled });
    section.onItemChange({ tabType: "library", setEnabled });
    assert.deepEqual(states, [true, false]);
  });

  it("collects document, selection and viewport context", function () {
    const { doc, paragraphs } = createSdtDocument([
      "第一段内容。",
      "第二段内容。",
      "第三段内容。",
    ]);

    const whole = collectChatContext(doc, "document");
    assert.exists(whole);
    assert.equal(whole?.paragraphCount, 3);
    assert.include(whole?.text, "第一段内容。");
    assert.include(whole?.text, "第三段内容。");

    const selected = collectChatContext(doc, "selection", {
      selection: { anchorNode: paragraphs[1].firstChild },
    });
    assert.exists(selected);
    assert.equal(selected?.paragraphCount, 1);
    assert.equal(selected?.text, "第二段内容。");

    paragraphs[0].getBoundingClientRect = () =>
      ({ top: -200, bottom: -50 }) as unknown as DOMRect;
    paragraphs[1].getBoundingClientRect = () =>
      ({ top: 10, bottom: 60 }) as unknown as DOMRect;
    paragraphs[2].getBoundingClientRect = () =>
      ({ top: 900, bottom: 960 }) as unknown as DOMRect;

    const page = collectChatContext(doc, "page", { viewportHeight: 500 });
    assert.exists(page);
    assert.equal(page?.paragraphCount, 1);
    assert.equal(page?.text, "第二段内容。");

    assert.isNull(collectChatContext(doc, "selection", { selection: null }));

    const emptyDoc = Zotero.getMainWindow().document.implementation.createHTMLDocument(
      "chat-empty-test",
    );
    assert.isNull(collectChatContext(emptyDoc, "document"));
  });

  it("truncates chat context at a paragraph boundary", function () {
    const { doc } = createSdtDocument(["甲".repeat(40), "乙".repeat(40)]);
    const result = collectChatContext(doc, "document", { limit: 50 });
    assert.exists(result);
    assert.isTrue(result?.truncated);
    assert.equal(result?.text, "甲".repeat(40));
  });

  it("exposes chat only for LLM-backed engines", function () {
    assert.isNull(getChatProvider("google"));
    for (const engine of ["openai", "claude", "gemini", "ollama"] as const) {
      assert.exists(getChatProvider(engine));
    }
  });

  it("sends chat turns with the glossary and extracts the reply", async function () {
    const enginePref = "extensions.zotero.interlinear.engine";
    const glossaryPref = "extensions.zotero.interlinear.glossary";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousGlossary = Zotero.Prefs.get(glossaryPref, true);
    const originalRequest = (Zotero.HTTP as any).request;
    let captured: any = null;

    (Zotero.HTTP as any).request = async (
      method: string,
      url: string,
      options: any,
    ) => {
      captured = { method, url, options };
      const payload = JSON.stringify({ choices: [{ message: { content: "这是回答。" } }] });
      return {
        status: 200,
        statusText: "OK",
        responseType: "text",
        responseText: payload,
        response: payload,
      };
    };

    try {
      Zotero.Prefs.set(enginePref, "openai", true);
      Zotero.Prefs.set(glossaryPref, "gene\t基因", true);

      const provider = getChatProvider("openai");
      assert.exists(provider);
      const answer = await provider!.chat([
        { role: "user", content: "问题一" },
        { role: "assistant", content: "回答一" },
        { role: "user", content: "问题二" },
      ]);

      assert.equal(answer, "这是回答。");
      assert.equal(captured.method, "POST");
      assert.match(captured.url, /\/v1\/chat\/completions$/u);
      const body = JSON.parse(captured.options.body);
      assert.equal(body.messages[0].role, "system");
      assert.include(body.messages[0].content, "gene => 基因");
      assert.equal(body.messages.length, 4);
      assert.deepEqual(body.messages.slice(1), [
        { role: "user", content: "问题一" },
        { role: "assistant", content: "回答一" },
        { role: "user", content: "问题二" },
      ]);
      assert.isFalse(captured.options.body.includes("test-api-key"));
    } finally {
      (Zotero.HTTP as any).request = originalRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousGlossary === undefined) Zotero.Prefs.clear(glossaryPref, true);
      else Zotero.Prefs.set(glossaryPref, previousGlossary, true);
    }
  });

  it("sends Gemini chat requests with the key in a header", async function () {
    const enginePref = "extensions.zotero.interlinear.engine";
    const keyPref = "extensions.zotero.interlinear.gemini.apiKey";
    const previousEngine = Zotero.Prefs.get(enginePref, true);
    const previousKey = Zotero.Prefs.get(keyPref, true);
    const originalRequest = (Zotero.HTTP as any).request;
    let captured: any = null;

    (Zotero.HTTP as any).request = async (
      method: string,
      url: string,
      options: any,
    ) => {
      captured = { method, url, options };
      const payload = JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Gemini 回答" }] } }],
      });
      return {
        status: 200,
        statusText: "OK",
        responseType: "text",
        responseText: payload,
        response: payload,
      };
    };

    try {
      Zotero.Prefs.set(enginePref, "gemini", true);
      // Keys are read from the in-memory cache, so write through the API that
      // keeps that cache and the profile in sync.
      setSecret(SECRET_PREFS.gemini, "gemini-test-key");
      await whenSecretWritesSettled();

      const provider = getChatProvider("gemini");
      assert.exists(provider);
      const answer = await provider!.chat([{ role: "user", content: "问题" }]);

      assert.equal(answer, "Gemini 回答");
      assert.match(captured.url, /:generateContent$/u);
      assert.equal(captured.options.headers["x-goog-api-key"], "gemini-test-key");
      assert.notInclude(captured.url, "gemini-test-key");
      const body = JSON.parse(captured.options.body);
      assert.deepEqual(body.contents, [{ role: "user", parts: [{ text: "问题" }] }]);
    } finally {
      (Zotero.HTTP as any).request = originalRequest;
      if (previousEngine === undefined) Zotero.Prefs.clear(enginePref, true);
      else Zotero.Prefs.set(enginePref, previousEngine, true);
      if (previousKey === undefined) Zotero.Prefs.clear(keyPref, true);
      else Zotero.Prefs.set(keyPref, previousKey, true);
      await initSecrets({ force: true });
    }
  });
});
