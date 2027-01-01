// Copyright © 2026 Rolando Carreon. All rights reserved.

import assert from "node:assert/strict";
import test from "node:test";

import { completeSyntheticNavigation, flushAsyncWork, makeFakeBrowser } from "./fake-browser.mjs";

const CANVAS = "https://canvas.test.invalid";
const RETENTION_ALARM = "gate2-retention";
const RECORDABLE = {
  type: "stylesheet", method: "GET", tabId: 1, frameId: 0, parentFrameId: -1,
  url: `${CANVAS}/courses/synthetic/layout.css?QUERY_CANARY`, initiator: CANVAS,
};

function hold() {
  let signal;
  let release;
  const reached = new Promise((resolve) => { signal = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  return { reached, pending, signal, release };
}

async function openBackground(family, name) {
  const browser = makeFakeBrowser();
  const global = family === "chromium" ? "chrome" : "browser";
  const previous = globalThis[global];
  if (family === "firefox") delete browser.tabs.onReplaced;
  globalThis[global] = browser;
  try {
    await import(`../../extension/background/${family}.mjs?privacy-wake=${name}`);
  } finally {
    if (previous === undefined) delete globalThis[global];
    else globalThis[global] = previous;
  }
  await flushAsyncWork();
  const [listener] = browser.runtime.onMessage.listeners;
  assert.equal(typeof listener, "function");
  const send = (command) => new Promise((resolve) => {
    assert.equal(listener({ command }, {}, resolve), true);
  });
  return { browser, send, tab: browser.tabs.rows[0] };
}

function injectRecord(browser, { active }) {
  assert.deepEqual(browser.webRequest.onBeforeRequest.emitSync(RECORDABLE), active ? [undefined] : []);
}

async function recordActivity(browser, tab) {
  completeSyntheticNavigation(browser, tab);
  injectRecord(browser, { active: true });
  await flushAsyncWork();
  assert.equal(browser.storage.local.data.gate2Activity.length, 1);
}

function assertEmptyAudit(reply) {
  assert.equal(reply.ok, true);
  assert.equal(reply.exportData.networkAction, "ALLOW");
  assert.equal(reply.exportData.blockingRuleCount, 0);
  assert.deepEqual(reply.exportData.records, []);
}

for (const family of ["chromium", "firefox"]) {
  test(`${family} Clear across wake fences audits before a delayed tab query returns`, async () => {
    const { browser, send, tab } = await openBackground(family, "clear");
    await recordActivity(browser, tab);
    browser.runtime.onSuspend.emitSync();
    const query = hold();
    const original = browser.tabs.query;
    browser.tabs.query = async (...args) => {
      browser.tabs.query = original;
      const rows = await original(...args);
      query.signal();
      await query.pending;
      return rows;
    };
    const clearing = send("DELETE_ACTIVITY");
    let immediate;
    try {
      await query.reached;
      immediate = await send("GET_AUDIT_EXPORT");
      injectRecord(browser, { active: false });
    } finally {
      query.release();
    }
    assert.equal((await clearing).ok, true);
    if (immediate.ok) assertEmptyAudit(immediate);
    else assert.equal(immediate.code, "AUDIT_STATE_CHANGED");
    assertEmptyAudit(await send("GET_AUDIT_EXPORT"));
    assert.equal(browser.storage.local.data.gate2Activity, undefined);
    assert.equal((await send("GET_VIEW")).view.state, "ASSESSMENT_SAFE");
  });

  test(`${family} alarm failure after Clear cannot let an overlapping site removal restore cleared rows`, async () => {
    const { browser, send, tab } = await openBackground(family, "alarm-failure");
    await recordActivity(browser, tab);
    const local = browser.storage.local;
    const write = hold();
    const originalSet = local.set.bind(local);
    local.set = async (values) => {
      if (values.gate2Activity?.length === 2) {
        local.set = originalSet;
        write.signal();
        await write.pending;
      }
      return originalSet(values);
    };
    const originalClear = browser.alarms.clear;
    browser.alarms.clear = async (name) => {
      if (name === RETENTION_ALARM && local.data.gate2Activity === undefined) {
        browser.alarms.clear = originalClear;
        throw new Error("SYNTHETIC_ALARM_FAILURE");
      }
      return originalClear(name);
    };

    injectRecord(browser, { active: true });
    await write.reached;
    const clearing = send("DELETE_ACTIVITY");
    const removing = send("REMOVE_ENROLLMENT");
    injectRecord(browser, { active: false });
    write.release();
    assert.equal((await clearing).ok, false);
    const removed = await removing;
    assert.equal(removed.ok, true);
    assert.equal(removed.view.state, "NO_PERMISSION");
    assert.equal(removed.view.enrolledOrigin, null);
    assert.deepEqual(local.data.gate2Settings.enrolledOrigins, []);
    assertEmptyAudit(await send("GET_AUDIT_EXPORT"));
    assert.equal(local.data.gate2Activity, undefined);
    assert.equal(browser.alarms.rows[RETENTION_ALARM], undefined);
    injectRecord(browser, { active: false });
  });

  test(`${family} a delayed settings read cannot return pre-clear activity after Clear succeeds`, async () => {
    const { browser, send, tab } = await openBackground(family, "stale-popup");
    await recordActivity(browser, tab);
    const settings = hold();
    const local = browser.storage.local;
    const original = local.get.bind(local);
    local.get = async (key) => {
      if (key !== "gate2Settings") return original(key);
      local.get = original;
      const value = await original(key);
      settings.signal();
      await settings.pending;
      return value;
    };

    const delayedView = send("GET_VIEW");
    await settings.reached;
    try {
      assert.equal((await send("DELETE_ACTIVITY")).ok, true);
      assert.equal(local.data.gate2Activity, undefined);
    } finally {
      settings.release();
    }
    const view = await delayedView;
    assert.equal(view.ok, true);
    assert.deepEqual(view.view.activity, []);
    assertEmptyAudit(await send("GET_AUDIT_EXPORT"));
  });

  test(`${family} permission removal during wake overrides an older exact-grant snapshot`, async () => {
    const { browser, send, tab } = await openBackground(family, "grant-snapshot");
    await recordActivity(browser, tab);
    browser.runtime.onSuspend.emitSync();
    const permission = hold();
    const original = browser.permissions.getAll;
    browser.permissions.getAll = async () => {
      browser.permissions.getAll = original;
      const grants = await original();
      permission.signal();
      await permission.pending;
      return grants;
    };

    browser.runtime.onSuspendCanceled.emitSync();
    await permission.reached;
    const grant = { origins: [`${CANVAS}/*`] };
    try {
      assert.equal(await browser.permissions.remove(grant), true);
      browser.permissions.onRemoved.emitSync(grant);
      await flushAsyncWork();
      assert.equal((await send("GET_VIEW")).view.state, "NO_PERMISSION");
    } finally {
      permission.release();
    }
    await flushAsyncWork();
    assert.equal((await send("GET_VIEW")).view.state, "NO_PERMISSION");
    completeSyntheticNavigation(browser, tab);
    injectRecord(browser, { active: false });
    const audit = await send("GET_AUDIT_EXPORT");
    assert.equal(audit.exportData.networkAction, "ALLOW");
    assert.equal(audit.exportData.recordCount, 1);

    await browser.permissions.request(grant);
    browser.permissions.onAdded.emitSync(grant);
    await flushAsyncWork();
    assert.equal((await send("GET_VIEW")).view.state, "ASSESSMENT_SAFE");
    completeSyntheticNavigation(browser, tab);
    assert.equal((await send("GET_VIEW")).view.state, "ACTIVE_OBSERVE");
  });

  test(`${family} a tab restored between HTTP and tab completion needs a new course load`, async () => {
    const { browser, send, tab } = await openBackground(family, "restore");
    await recordActivity(browser, tab);
    browser.runtime.onSuspend.emitSync();
    browser.runtime.onSuspendCanceled.emitSync();
    await flushAsyncWork();
    const request = {
      ...RECORDABLE, type: "main_frame", requestId: "before-discard", url: tab.url,
    };
    tab.status = "loading";
    browser.tabs.onUpdated.emitSync(tab.id, { status: "loading" }, tab);
    assert.deepEqual(browser.webRequest.onBeforeRequest.emitSync(request), [undefined]);
    assert.deepEqual(browser.webRequest.onCompleted.emitSync({ ...request, statusCode: 200 }), [undefined]);

    Object.assign(tab, { discarded: true, status: "unloaded" });
    browser.tabs.onUpdated.emitSync(tab.id, { discarded: true }, tab);
    Object.assign(tab, { discarded: false, status: "complete" });
    browser.tabs.onUpdated.emitSync(tab.id, { status: "complete", discarded: false }, tab);

    assert.equal((await send("GET_VIEW")).view.state, "ASSESSMENT_SAFE");
    injectRecord(browser, { active: false });
    const paused = await send("GET_AUDIT_EXPORT");
    assert.equal(paused.exportData.recordCount, 1);
    assert.equal(paused.exportData.networkAction, "ALLOW");

    completeSyntheticNavigation(browser, tab);
    assert.equal((await send("GET_VIEW")).view.state, "ACTIVE_OBSERVE");
    injectRecord(browser, { active: true });
    await flushAsyncWork();
    const active = await send("GET_AUDIT_EXPORT");
    assert.equal(active.exportData.recordCount, 2);
    assert.equal(active.exportData.networkAction, "ALLOW");
    assert.doesNotMatch(JSON.stringify(active.exportData), /QUERY_CANARY/);
  });
}
