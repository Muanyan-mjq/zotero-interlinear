import { Config, Test } from "zotero-plugin-scaffold";

// Live reader probe: a real Zotero reading-mode view translating through the
// real free endpoints. Spends the anonymous MyMemory quota and needs network,
// so it is a separate command (`npm run test:live`) and never part of CI.
process.env.ZOTERO_PLUGIN_KILL_COMMAND = process.platform === "win32" ? "exit /b 0" : "true";

const prefs = {
  "extensions.zotero.interlinear.test.liveReader": true,
};

const context = await Config.loadConfig({
  test: { watch: false, entries: "test-live", prefs },
  server: { devtools: false, startArgs: ["-no-remote"] },
});
const runner = new Test(context);
await runner.run();
