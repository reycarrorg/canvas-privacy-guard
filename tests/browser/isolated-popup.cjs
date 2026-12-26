// Copyright © 2026 Rolando Carreon. All rights reserved.
// Optional smoke check with a preinstalled Playwright and disposable Chromium.
// Run: node tests/browser/isolated-popup.cjs   (set CPG_CHROMIUM for a local binary)
// The popup, DOM and nested browsing contexts are real. Permissions, tab lifecycle
// and webRequest delivery are modeled. This cannot prove native frame discovery.
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "../../extension");
const UI = "https://popup.test.invalid";
const CANVAS = "https://canvas.test.invalid";
const OPTIONAL = "https://optional.test.invalid";
const OTHER = "https://external.test.invalid";
const CANARY = "SYNTHETIC_FRAME_CANARY";

async function verify(engine) {
  const { makeFakeBrowser } = await import("../gate2/fake-browser.mjs");
  const { createObservationAdapter } = await import("../../extension/shared/browser-adapter.mjs");
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  const context = await engine.newContext({ serviceWorkers: "block" });
  const unexpected = [];
  const delivered = [];
  await context.route("**/*", async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (origin === UI && /^\/(ui|shared)\/[a-z-]+\.(mjs|css|html)$/.test(pathname)) {
      const body = await readFile(path.join(ROOT, pathname));
      const contentType = pathname.endsWith(".mjs") ? "text/javascript"
        : pathname.endsWith(".css") ? "text/css" : "text/html";
      return route.fulfill({ body, contentType });
    }
    if ([CANVAS, OPTIONAL, OTHER].includes(origin) && request.isNavigationRequest()) {
      const frame = request.frame();
      const filter = browser.webRequest.onBeforeRequest.registrations.at(-1)?.[0];
      if (frame.parentFrame() && filter?.urls.includes(origin + "/*")) {
        delivered.push(...browser.webRequest.onBeforeRequest.emitSync({
          url: request.url(), initiator: CANVAS, method: "GET",
          type: "sub_frame", tabId: 1, parentFrameId: 0,
        }));
      }
      return route.fulfill({ contentType: "text/html", body: "<p>Synthetic fixture</p>" });
    }
    unexpected.push(origin);
    return route.abort();
  });

  const tab = await context.newPage();
  await tab.goto(browser.tabs.rows[0].url);
  await adapter.start();
  const popup = await context.newPage();
  await popup.exposeFunction("sendToAdapter", (message) => adapter.handleMessage(message));
  await popup.addInitScript(() => {
    globalThis.browser = { runtime: { sendMessage: globalThis.sendToAdapter } };
  });
  async function expectState(state) {
    await popup.goto(UI + "/ui/popup.html");
    await popup.waitForFunction((code) => document.querySelector("#state-code").textContent === code,
      state, { timeout: 5000 });
    assert.equal(await popup.locator("#blocking-rule-count").textContent(), "0");
  }
  await expectState("ACTIVE_OBSERVE");
  for (const state of ["DISABLED", "ACTIVE_OBSERVE"]) {
    await popup.locator("#toggle-disabled").click();
    await popup.waitForFunction((code) => document.querySelector("#state-code").textContent === code,
      state, { timeout: 5000 });
    assert.equal(adapter.isRequestObserverAttached(), state === "ACTIVE_OBSERVE");
  }
  for (const origin of [OTHER, OPTIONAL]) {
    await tab.evaluate((url) => {
      const frame = document.createElement("iframe");
      frame.src = url;
      document.body.append(frame);
    }, origin + "/frame?" + CANARY);
    const frame = tab.frameLocator("iframe").last();
    await frame.getByText("Synthetic fixture").waitFor({ timeout: 5000 });
    assert.equal(tab.frames().at(-1).url(), origin + "/frame?" + CANARY);
    await expectState(origin === OTHER ? "ACTIVE_OBSERVE" : "ASSESSMENT_SAFE");
  }
  assert.deepEqual(delivered, [undefined]);
  await adapter.handleMessage({ command: "RECONCILE_PERMISSIONS" });
  await expectState("ASSESSMENT_SAFE");
  assert.equal(await popup.locator("#activity-body tr").count(), 0);
  assert.equal(JSON.stringify(browser.storage.local.data).includes(CANARY), false);
  await tab.close();
  browser.tabs.rows = [];
  browser.tabs.onRemoved.emitSync(1);
  await expectState("IDLE");
  assert.deepEqual(unexpected, []);
  console.log("PASS", engine.version(), "popup controls, two cross-origin frames, modeled pause and teardown");
}

(async () => {
  const engine = await chromium.launch({ executablePath: process.env.CPG_CHROMIUM });
  try {
    await verify(engine);
  } finally {
    await engine.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
