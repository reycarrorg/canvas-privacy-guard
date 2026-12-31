// Copyright © 2026 Rolando Carreon. All rights reserved.
// Optional smoke check with a preinstalled Playwright and disposable Chromium.
// Run: node tests/browser/isolated-popup.cjs   (set CPG_CHROMIUM for a local binary)
// The popup, DOM, Blob download and nested contexts are real. Permissions, tab lifecycle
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
  const {
    makeFakeBrowser, flushAsyncWork, completeSyntheticNavigation, startWithSyntheticNavigation,
  } = await import("../gate2/fake-browser.mjs");
  const { isValidAuditExport } = await import("../../extension/shared/audit-export.mjs");
  const { createObservationAdapter } = await import("../../extension/shared/browser-adapter.mjs");
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic", {
    now: () => Date.parse("2026-01-01T12:07:39Z"),
  });
  const context = await engine.newContext({ serviceWorkers: "block", acceptDownloads: true });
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
  await startWithSyntheticNavigation(adapter, browser);
  const popup = await context.newPage();
  const downloads = [];
  popup.on("download", (download) => downloads.push(download));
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
  await popup.keyboard.press("Tab");
  assert.equal(await popup.evaluate(() => document.activeElement.id), "toggle-disabled");
  for (const state of ["DISABLED", "ASSESSMENT_SAFE"]) {
    await popup.keyboard.press("Space");
    await popup.waitForFunction((code) => document.querySelector("#state-code").textContent === code,
      state, { timeout: 5000 });
    assert.equal(adapter.isRequestObserverAttached(), false);
  }
  await tab.reload();
  completeSyntheticNavigation(browser, browser.tabs.rows[0]);
  assert.deepEqual(browser.webRequest.onBeforeRequest.emitSync({
    url: CANVAS + "/courses/synthetic/module.css?" + CANARY,
    initiator: CANVAS, method: "GET", type: "stylesheet", tabId: 1, parentFrameId: -1,
  }), [undefined]);
  await expectState("ACTIVE_OBSERVE");
  const preview = popup.locator("#audit-preview-json");
  const save = popup.locator("#save-audit");
  assert.equal(await save.isDisabled(), true);
  for (const id of ["toggle-disabled", "delete-activity", "export-audit"]) {
    await popup.keyboard.press("Tab");
    assert.equal(await popup.evaluate(() => document.activeElement.id), id);
  }
  await popup.keyboard.press("Enter");
  await preview.waitFor({ state: "visible", timeout: 5000 });
  const reviewed = await preview.inputValue();
  const payload = JSON.parse(reviewed);
  assert.equal(isValidAuditExport(payload), true);
  assert.equal(payload.recordCount, 1);
  assert.equal(reviewed.includes(CANARY) || reviewed.includes(CANVAS), false);
  const row = payload.records[0];
  assert.deepEqual(await popup.locator("#activity-body td").allTextContents(), [
    row.observedTimeBucket, row.eventClass, row.pathClass, row.destinationClass,
    row.resourceType, row.networkAction,
  ]);
  for (const id of ["enroll-origin", "remove-origin", "audit-preview-json", "save-audit"]) {
    await popup.keyboard.press("Tab");
    assert.equal(await popup.evaluate(() => document.activeElement.id), id);
  }
  assert.equal(downloads.length, 0);
  const [download] = await Promise.all([
    popup.waitForEvent("download", { timeout: 5000 }),
    popup.keyboard.press("Enter"),
  ]);
  assert.deepEqual(await readFile(await download.path()), Buffer.from(reviewed, "utf8"));
  assert.equal(await save.isDisabled(), true);
  assert.equal(await preview.inputValue(), "");

  // The browser renders the real popup. Only the site permission event is simulated.
  await popup.locator("#export-audit").click();
  await preview.waitFor({ state: "visible", timeout: 5000 });
  const grant = { origins: [CANVAS + "/*"] };
  await browser.permissions.remove(grant);
  browser.permissions.onRemoved.emitSync(grant);
  assert.equal(adapter.isRequestObserverAttached(), false);
  await flushAsyncWork();
  assert.equal(adapter.getState().state, "NO_PERMISSION");
  await save.click();
  await popup.getByText(/Audit data changed since preview/).waitFor({ timeout: 5000 });
  assert.equal(await save.isDisabled(), true);
  assert.equal(await preview.inputValue(), "");
  await expectState("NO_PERMISSION");
  await popup.locator("#delete-activity").click();
  await popup.getByText("No local activity records").waitFor({ timeout: 5000 });
  await browser.permissions.request(grant);
  browser.permissions.onAdded.emitSync(grant);
  await flushAsyncWork();
  await expectState("ASSESSMENT_SAFE");
  await tab.reload();
  completeSyntheticNavigation(browser, browser.tabs.rows[0]);
  await expectState("ACTIVE_OBSERVE");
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
  assert.deepEqual(delivered, [undefined, undefined]);
  await adapter.handleMessage({ command: "RECONCILE_PERMISSIONS" });
  await expectState("ASSESSMENT_SAFE");
  assert.equal(await popup.locator("#activity-body tr").count(), 0);
  assert.equal(JSON.stringify(browser.storage.local.data).includes(CANARY), false);
  await tab.close();
  browser.tabs.rows = [];
  browser.tabs.onRemoved.emitSync(1);
  await expectState("IDLE");
  assert.equal(downloads.length, 1);
  assert.deepEqual(unexpected, []);
  await context.close();
  console.log("PASS", engine.version(), "keyboard controls, byte-identical download, stale save refusal, two cross-origin frames, modeled pause and teardown");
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
