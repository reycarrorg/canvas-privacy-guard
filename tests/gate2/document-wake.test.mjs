// Copyright © 2026 Rolando Carreon. All rights reserved.

import assert from "node:assert/strict";
import test from "node:test";

import { createObservationAdapter } from "../../extension/shared/browser-adapter.mjs";
import { makeFakeBrowser, flushAsyncWork } from "./fake-browser.mjs";

const CANVAS = "https://canvas.test.invalid";
const COURSE = `${CANVAS}/courses/synthetic`;
const START = Date.parse("2026-01-01T12:07:39Z");
const QUARTER_HOUR = 15 * 60 * 1000;
const CHILD = {
  type: "sub_frame", tabId: 1, frameId: 4, parentFrameId: 0,
  url: "https://optional.test.invalid/frame?PRIVATE_CANARY", requestId: "child",
};
const RECORDABLE = {
  type: "stylesheet", tabId: 1, frameId: 0, parentFrameId: -1,
  url: `${COURSE}/fixture.css?PRIVATE_CANARY`, initiator: CANVAS, method: "GET",
};

function navigation(browser, { id = "fresh", url = COURSE, tabId = 1 } = {}) {
  const tab = browser.tabs.rows.find((row) => row.id === tabId);
  const request = { type: "main_frame", tabId, frameId: 0, parentFrameId: -1, requestId: id, url };
  return {
    start() {
      tab.status = "loading";
      browser.tabs.onUpdated.emitSync(tabId, { status: "loading" }, tab);
      assert.ok(browser.webRequest.onBeforeRequest.emitSync(request).every((value) => value === undefined));
    },
    finishRequest(overrides = {}) {
      browser.webRequest.onCompleted.emitSync({ ...request, statusCode: 200, ...overrides });
    },
    finishTab() {
      Object.assign(tab, { url, status: "complete" });
      browser.tabs.onUpdated.emitSync(tabId, { url, status: "complete" }, tab);
    },
    commit() {
      this.start();
      this.finishRequest();
      this.finishTab();
    },
  };
}

function expectPaused(adapter) {
  assert.equal(adapter.getState().state, "ASSESSMENT_SAFE");
  assert.equal(adapter.isRequestObserverAttached(), false);
  assert.equal(adapter.getState().networkAction, "ALLOW");
}

for (const sendsSuspend of [false, true]) {
  test(`a cold worker cannot trust the prior document, with onSuspend ${sendsSuspend ? "delivery" : "missing"}`, async () => {
    const browser = makeFakeBrowser();
    const first = createObservationAdapter(browser, "chromium");
    await first.start();
    navigation(browser).commit();
    assert.equal(first.isRequestObserverAttached(), true);
    browser.webRequest.onBeforeRequest.emitSync(CHILD);
    expectPaused(first);
    await flushAsyncWork();
    const before = structuredClone(browser.storage.local.data);
    if (sendsSuspend) browser.runtime.onSuspend.emitSync();

    const restarted = makeFakeBrowser({ tabs: browser.tabs.rows, permissions: browser.permissions.origins });
    restarted.storage.local = browser.storage.local;
    const next = createObservationAdapter(restarted, "chromium");
    await next.start();
    expectPaused(next);
    assert.ok(restarted.webRequest.onBeforeRequest.emitSync(RECORDABLE).every((value) => value === undefined));
    await flushAsyncWork();
    assert.deepEqual(restarted.storage.local.data.gate2Activity ?? [], []);
    assert.deepEqual(restarted.storage.local.data, before);

    navigation(restarted).commit();
    assert.equal(next.isRequestObserverAttached(), true);
    assert.deepEqual(restarted.webRequest.onBeforeRequest.emitSync(RECORDABLE), [undefined]);
    await flushAsyncWork();
    assert.equal(restarted.storage.local.data.gate2Activity.length, 1);
    assert.doesNotMatch(JSON.stringify(restarted.storage.local.data), /PRIVATE_CANARY|requestId|frameId|tabId/);
  });
}

test("metadata and stale or failed navigation cannot release a document pause", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "firefox");
  await adapter.start();
  expectPaused(adapter);
  const tab = browser.tabs.rows[0];
  tab.status = "complete";
  browser.tabs.onUpdated.emitSync(1, { title: "Synthetic" }, tab);
  browser.tabs.onUpdated.emitSync(1, { url: COURSE, status: "complete" }, tab);
  expectPaused(adapter);

  for (const statusCode of [204, 205, 302, 403, 500]) {
    const failed = navigation(browser, { id: `failed-${statusCode}` });
    failed.start();
    failed.finishRequest({ statusCode });
    failed.finishTab();
    expectPaused(adapter);
  }

  const replaced = navigation(browser, { id: "replaced" });
  const current = navigation(browser, { id: "current" });
  replaced.start();
  current.start();
  replaced.finishRequest();
  current.finishTab();
  expectPaused(adapter);
  navigation(browser).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("a child delivered during a new load preserves the pause across all windows", async () => {
  const browser = makeFakeBrowser();
  browser.tabs.rows.push({ ...browser.tabs.rows[0], id: 2, windowId: 2 });
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  navigation(browser, { tabId: 2 }).commit();
  expectPaused(adapter);

  const loading = navigation(browser);
  loading.start();
  loading.finishRequest();
  assert.ok(browser.webRequest.onBeforeRequest.emitSync(CHILD).every((value) => value === undefined));
  loading.finishTab();
  expectPaused(adapter);
  browser.webRequest.onBeforeRequest.emitSync({ ...RECORDABLE, tabId: 2 });
  await flushAsyncWork();
  assert.deepEqual(browser.storage.local.data.gate2Activity ?? [], []);

  navigation(browser, { id: "next-document" }).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("an unreadable or pending navigation stays paused until a known departure or fresh load", async () => {
  const browser = makeFakeBrowser();
  browser.tabs.rows.push({ ...browser.tabs.rows[0], id: 2, windowId: 2 });
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  navigation(browser).commit();
  navigation(browser, { tabId: 2 }).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);

  browser.tabs.onUpdated.emitSync(1, { status: "loading" }, { id: 1, status: "loading" });
  expectPaused(adapter);
  browser.tabs.onUpdated.emitSync(1, { status: "complete" }, { id: 1, status: "complete" });
  expectPaused(adapter);

  const tab = browser.tabs.rows[0];
  tab.url = "https://outside.test.invalid/";
  browser.tabs.onUpdated.emitSync(1, { url: tab.url, status: "complete" }, tab);
  assert.equal(adapter.isRequestObserverAttached(), true);
  navigation(browser).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("a complete update alone cannot recover a discarded or replaced document", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  navigation(browser).commit();
  const tab = browser.tabs.rows[0];
  assert.equal(adapter.isRequestObserverAttached(), true);

  Object.assign(tab, { discarded: true, status: "unloaded" });
  browser.tabs.onUpdated.emitSync(1, { discarded: true }, tab);
  expectPaused(adapter);
  Object.assign(tab, { discarded: false, status: "complete" });
  browser.tabs.onUpdated.emitSync(1, { status: "complete" }, tab);
  expectPaused(adapter);
  navigation(browser, { id: "restored-course" }).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);

  tab.id = 2;
  browser.tabs.onReplaced.emitSync(2, 1);
  await flushAsyncWork();
  expectPaused(adapter);
  navigation(browser, { id: "replacement-course", tabId: 2 }).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("a failed navigation-listener registration leaves no observation until verified recovery", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "chromium");
  const add = browser.webRequest.onCompleted.addListener;
  browser.webRequest.onCompleted.addListener = () => { throw new Error("SYNTHETIC_LISTENER_FAILURE"); };
  await adapter.start();
  assert.equal(adapter.getState().state, "UNCERTAIN_ALLOW");
  assert.equal(adapter.getState().networkAction, "ALLOW");
  assert.equal(browser.webRequest.onBeforeRequest.listeners.size, 0);
  assert.deepEqual(browser.storage.local.data.gate2Activity, []);

  browser.webRequest.onCompleted.addListener = add;
  const repaired = await adapter.handleMessage({ command: "RECONCILE_PERMISSIONS" });
  assert.equal(repaired.view.state, "ASSESSMENT_SAFE");
  assert.match(repaired.view.detail, /load a regular course page/);
  navigation(browser).commit();
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("callbacks from a retired observation registration cannot affect a fresh runtime epoch", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  navigation(browser).commit();
  const [oldNavigation, oldActivity] = browser.webRequest.onBeforeRequest.listeners;
  const [oldCompleted] = browser.webRequest.onCompleted.listeners;
  browser.runtime.onSuspend.emitSync();
  browser.runtime.onSuspendCanceled.emitSync();
  await flushAsyncWork();
  expectPaused(adapter);

  const obsolete = {
    type: "main_frame", tabId: 1, frameId: 0, parentFrameId: -1, requestId: "obsolete", url: COURSE,
  };
  const tab = browser.tabs.rows[0];
  tab.status = "loading";
  browser.tabs.onUpdated.emitSync(1, { status: "loading" }, tab);
  assert.equal(oldNavigation(obsolete), undefined);
  assert.equal(oldCompleted({ ...obsolete, statusCode: 200 }), undefined);
  tab.status = "complete";
  browser.tabs.onUpdated.emitSync(1, { status: "complete" }, tab);
  expectPaused(adapter);

  navigation(browser).commit();
  assert.equal(oldNavigation(CHILD), undefined);
  assert.equal(oldActivity(RECORDABLE), undefined);
  await flushAsyncWork();
  assert.equal(adapter.isRequestObserverAttached(), true);
  assert.deepEqual(browser.storage.local.data.gate2Activity ?? [], []);
});

for (const wake of ["alarm", "canceled suspension", "popup"]) {
  test(`${wake} wakes the same context and prunes expired history before any fresh document`, async () => {
    let time = START;
    const browser = makeFakeBrowser();
    const adapter = createObservationAdapter(browser, "chromium", { now: () => time });
    await adapter.start();
    navigation(browser).commit();
    browser.webRequest.onBeforeRequest.emitSync(RECORDABLE);
    await flushAsyncWork();
    time += QUARTER_HOUR;
    browser.webRequest.onBeforeRequest.emitSync(RECORDABLE);
    await flushAsyncWork();
    const [expired, retained] = browser.storage.local.data.gate2Activity;
    assert.ok(retained);

    browser.runtime.onSuspend.emitSync();
    assert.equal(browser.webRequest.onBeforeRequest.listeners.size, 0);
    assert.equal(browser.webRequest.onCompleted.listeners.size, 0);
    time = Date.parse(expired.retentionExpiresAtBucket);
    if (wake === "alarm") browser.alarms.onAlarm.emitSync({ name: "gate2-retention" });
    if (wake === "canceled suspension") browser.runtime.onSuspendCanceled.emitSync();
    if (wake === "popup") await adapter.handleMessage({ command: "GET_VIEW" });
    await flushAsyncWork();

    expectPaused(adapter);
    assert.deepEqual(browser.storage.local.data.gate2Activity, [retained]);
    assert.deepEqual(browser.alarms.rows["gate2-retention"], {
      when: Date.parse(retained.retentionExpiresAtBucket),
    });
    navigation(browser).commit();
    assert.equal(adapter.isRequestObserverAttached(), true);
  });
}

test("suspension during an alarm update rolls back the uncommitted row before an audit can read it", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic", { now: () => START });
  await adapter.start();
  navigation(browser).commit();
  browser.webRequest.onBeforeRequest.emitSync(RECORDABLE);
  await flushAsyncWork();
  const baseline = structuredClone(browser.storage.local.data.gate2Activity);
  assert.equal(baseline.length, 1);

  const create = browser.alarms.create;
  let signal;
  let release;
  const reached = new Promise((resolve) => { signal = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  browser.alarms.create = async (...args) => {
    if (browser.storage.local.data.gate2Activity?.length === 2) {
      browser.alarms.create = create;
      signal();
      await blocked;
    }
    return create(...args);
  };

  browser.webRequest.onBeforeRequest.emitSync({ ...RECORDABLE, url: `${COURSE}/another.css` });
  await reached;
  browser.runtime.onSuspend.emitSync();
  const reading = adapter.handleMessage({ command: "GET_AUDIT_EXPORT" });
  release();
  const audit = await reading;
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.exportData.records, baseline);
  assert.deepEqual(browser.storage.local.data.gate2Activity, baseline);
  expectPaused(adapter);
});
