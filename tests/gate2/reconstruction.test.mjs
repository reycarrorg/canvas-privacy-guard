// Copyright © 2026 Rolando Carreon. All rights reserved.

import assert from "node:assert/strict";
import test from "node:test";

import { createObservationAdapter } from "../../extension/shared/browser-adapter.mjs";
import { makeFakeBrowser, flushAsyncWork } from "./fake-browser.mjs";

const CANVAS = "https://canvas.test.invalid";

function holdFirstRead(owner, key) {
  const original = owner[key].bind(owner);
  let signal;
  let release;
  const entered = new Promise((resolve) => { signal = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  owner[key] = async (...args) => {
    owner[key] = original;
    const snapshot = await original(...args);
    signal();
    await gate;
    return snapshot;
  };
  return { entered, release };
}

for (const [event, expected] of [
  ["suspend", "STOPPING"],
  ["close", "IDLE"],
  ["quizzes", "ASSESSMENT_SAFE"],
  ["unrecognized", "ASSESSMENT_SAFE"],
]) {
  test(`a late startup query cannot undo ${event}`, async () => {
    const browser = makeFakeBrowser();
    const adapter = createObservationAdapter(browser, "synthetic");
    const query = holdFirstRead(browser.tabs, "query");
    const startup = adapter.start();
    await query.entered;
    if (event === "suspend") {
      browser.runtime.onSuspend.emitSync();
    } else if (event === "close") {
      browser.tabs.rows = [];
      browser.tabs.onRemoved.emitSync(1);
    } else {
      const tab = browser.tabs.rows[0];
      tab.url = `${CANVAS}/${event}/synthetic`;
      browser.tabs.onUpdated.emitSync(tab.id, { url: tab.url }, tab);
    }
    query.release();
    await startup;
    assert.equal(adapter.getState().state, expected);
    assert.equal(adapter.getState().networkAction, "ALLOW");
    assert.equal(adapter.isRequestObserverAttached(), false);
    assert.deepEqual(browser.webRequest.onBeforeRequest.registrations, []);
  });
}

for (const phase of ["settings", "permissions"]) {
  test(`a stale ${phase} read cannot revoke a newer enrollment`, async () => {
    const alpha = "https://alpha.instructure.com";
    const beta = "https://beta.instructure.com";
    const browser = makeFakeBrowser({
      settings: { schemaVersion: 1, disabled: false, enrolledOrigins: [alpha] },
      permissions: [`${alpha}/*`, `${beta}/*`],
    });
    const adapter = createObservationAdapter(browser, "synthetic");
    const read = phase === "settings"
      ? holdFirstRead(browser.storage.local, "get")
      : holdFirstRead(browser.permissions, "getAll");
    const startup = adapter.start();
    await read.entered;
    browser.storage.local.data.gate2Settings.enrolledOrigins = [beta];
    browser.permissions.origins = [`${beta}/*`];
    const tab = browser.tabs.rows[0];
    tab.url = `${beta}/courses/test`;
    await adapter.reconstruct();
    read.release();
    await startup;
    browser.tabs.onUpdated.emitSync(tab.id, {}, tab);
    assert.deepEqual(browser.permissions.removeCalls, []);
    assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
    assert.equal(adapter.isRequestObserverAttached(), true);
  });
}

test("a delivered child frame stays paused across permission refresh until its tab closes", async () => {
  const browser = makeFakeBrowser();
  browser.tabs.rows.push({ ...browser.tabs.rows[0], id: 2 });
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  const result = browser.webRequest.onBeforeRequest.emitSync({
    tabId: 1, parentFrameId: 0, type: "sub_frame", url: "https://optional.test.invalid/frame",
  });
  assert.deepEqual(result, [undefined]);
  await flushAsyncWork();
  await adapter.handleMessage({ command: "RECONCILE_PERMISSIONS" });
  assert.equal(adapter.getState().state, "ASSESSMENT_SAFE");
  assert.equal(adapter.isRequestObserverAttached(), false);
  assert.deepEqual(browser.storage.local.data.gate2Activity ?? [], []);
  browser.tabs.rows.shift();
  browser.tabs.onRemoved.emitSync(1);
  assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("an invalid enrollment is never interpreted as remove enrollment", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  for (const origin of [null, undefined, {}, "", "https://*.instructure.com", CANVAS + "/courses"]) {
    const reply = await adapter.handleMessage({ command: "ENROLL_ORIGIN", origin });
    assert.equal(reply.ok, false);
    assert.deepEqual(browser.storage.local.data.gate2Settings.enrolledOrigins, [CANVAS]);
    assert.deepEqual(browser.permissions.removeCalls, []);
    assert.equal(adapter.isRequestObserverAttached(), false);
  }
  const reply = await adapter.handleMessage({ command: "REMOVE_ENROLLMENT" });
  assert.equal(reply.ok, true);
  assert.equal(reply.view.enrolledOrigin, null);
});

test("continuous tab changes stop reconstruction without attaching a listener", async () => {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  const query = browser.tabs.query;
  let attempts = 0;
  browser.tabs.query = async () => {
    attempts += 1;
    browser.tabs.onUpdated.emitSync(1, {}, browser.tabs.rows[0]);
    return query();
  };
  await adapter.start();
  assert.equal(attempts, 3);
  assert.equal(adapter.getState().state, "UNCERTAIN_ALLOW");
  assert.equal(adapter.isRequestObserverAttached(), false);
  browser.tabs.query = query;
  await adapter.reconstruct();
  assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
});

async function withActivity() {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  await adapter.start();
  browser.webRequest.onBeforeRequest.emitSync({
    url: "https://optional.test.invalid/collect", initiator: CANVAS,
    method: "POST", type: "beacon", tabId: 1, parentFrameId: -1,
  });
  await flushAsyncWork();
  assert.equal(browser.storage.local.data.gate2Activity.length, 1);
  return { browser, adapter };
}

test("a delayed popup read cannot revive records after confirmed deletion", async () => {
  const { browser, adapter } = await withActivity();
  const storage = holdFirstRead(browser.storage.local, "get");
  const read = adapter.handleMessage({ command: "GET_VIEW" });
  await storage.entered;
  const deletion = adapter.handleMessage({ command: "DELETE_ACTIVITY" });
  await flushAsyncWork();
  storage.release();
  await read;
  assert.equal((await deletion).ok, true);
  assert.equal((await adapter.handleMessage({ command: "TOGGLE_DISABLED" })).ok, true);
  assert.deepEqual(browser.storage.local.data.gate2Activity ?? [], []);
});

for (const command of ["TOGGLE_DISABLED", "REMOVE_ENROLLMENT", "ENROLL_ORIGIN"]) {
  for (const order of ["before", "after"]) {
    test(`deletion survives a concurrent ${command} started ${order} the delete request`, async () => {
      const { browser, adapter } = await withActivity();
      const commands = [{ command, origin: CANVAS }, { command: "DELETE_ACTIVITY" }];
      if (order === "after") commands.reverse();
      const replies = await Promise.all(commands.map((message) => adapter.handleMessage(message)));
      assert.equal(replies.every((response) => response.ok), true);
      assert.deepEqual(browser.storage.local.data.gate2Activity ?? [], []);
      assert.deepEqual((await adapter.handleMessage({ command: "GET_VIEW" })).view.activity, []);
    });
  }
}
