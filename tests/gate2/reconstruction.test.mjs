// Copyright © 2026 Rolando Carreon. All rights reserved.

import assert from "node:assert/strict";
import test from "node:test";

import { createObservationAdapter } from "../../extension/shared/browser-adapter.mjs";
import { makeFakeBrowser, flushAsyncWork, completeSyntheticNavigation, startWithSyntheticNavigation } from "./fake-browser.mjs";

const CANVAS = "https://canvas.test.invalid";

function holdFirstRead(owner, key, match = () => true) {
  const original = owner[key].bind(owner);
  let signal;
  let release;
  const entered = new Promise((resolve) => { signal = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  owner[key] = async (...args) => {
    if (!match(...args)) return original(...args);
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
    assert.equal(browser.webRequest.onBeforeRequest.listeners.size, event === "suspend" ? 0 : 1);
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
      ? holdFirstRead(browser.storage.local, "get", (key) => key === "gate2Settings")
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
    assert.equal(adapter.getState().state, "ASSESSMENT_SAFE");
    completeSyntheticNavigation(browser, tab);
    assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
    assert.equal(adapter.isRequestObserverAttached(), true);
  });
}

test("a delivered child frame stays paused across permission refresh until its tab closes", async () => {
  const browser = makeFakeBrowser();
  browser.tabs.rows.push({ ...browser.tabs.rows[0], id: 2 });
  const adapter = createObservationAdapter(browser, "synthetic");
  await startWithSyntheticNavigation(adapter, browser);
  const result = browser.webRequest.onBeforeRequest.emitSync({
    tabId: 1, parentFrameId: 0, type: "sub_frame", url: "https://optional.test.invalid/frame",
  });
  assert.deepEqual(result, [undefined, undefined]);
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
  await startWithSyntheticNavigation(adapter, browser);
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
  await startWithSyntheticNavigation(adapter, browser);
  assert.equal(attempts, 3);
  assert.equal(adapter.getState().state, "UNCERTAIN_ALLOW");
  assert.equal(adapter.isRequestObserverAttached(), false);
  browser.tabs.query = query;
  await adapter.reconstruct();
  assert.equal(adapter.getState().state, "ASSESSMENT_SAFE");
  completeSyntheticNavigation(browser, browser.tabs.rows[0]);
  assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
});

async function withActivity() {
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic");
  await startWithSyntheticNavigation(adapter, browser);
  browser.webRequest.onBeforeRequest.emitSync({
    url: "https://optional.test.invalid/collect", initiator: CANVAS,
    method: "POST", type: "beacon", tabId: 1, parentFrameId: -1,
  });
  await flushAsyncWork();
  assert.equal(browser.storage.local.data.gate2Activity.length, 1);
  return { browser, adapter };
}

test("enrollment changes cannot override the user's emergency disable preference", async () => {
  const { browser, adapter } = await withActivity();
  await adapter.handleMessage({ command: "TOGGLE_DISABLED" });
  for (const command of ["ENROLL_ORIGIN", "REMOVE_ENROLLMENT", "ENROLL_ORIGIN"]) {
    const reply = await adapter.handleMessage({ command, origin: CANVAS });
    assert.equal(reply.ok, true);
    assert.equal(reply.view.state, "DISABLED");
    assert.equal(browser.storage.local.data.gate2Settings.disabled, true);
    assert.equal(adapter.isRequestObserverAttached(), false);
  }
  await adapter.reconstruct();
  assert.equal(adapter.getState().state, "DISABLED");
  const enabled = await adapter.handleMessage({ command: "TOGGLE_DISABLED" });
  assert.equal(enabled.view.state, "ASSESSMENT_SAFE");
  completeSyntheticNavigation(browser, browser.tabs.rows[0]);
  assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("an older enrollment cannot overwrite a concurrent emergency disable", async () => {
  const { browser, adapter } = await withActivity();
  const read = holdFirstRead(browser.storage.local, "get");
  const enrollment = adapter.handleMessage({ command: "ENROLL_ORIGIN", origin: CANVAS });
  await read.entered;
  const disabling = adapter.handleMessage({ command: "TOGGLE_DISABLED" });
  await flushAsyncWork();
  read.release();
  await Promise.all([enrollment, disabling]);
  await adapter.reconstruct();
  assert.equal(browser.storage.local.data.gate2Settings.disabled, true);
  assert.equal(adapter.getState().state, "DISABLED");
  assert.equal(browser.webRequest.onBeforeRequest.listeners.size, 0);
  assert.equal(adapter.isRequestObserverAttached(), false);
});

test("deleting activity cannot resolve a residual permission mismatch", async () => {
  const { browser, adapter } = await withActivity();
  browser.permissions.origins.push("https://alpha.instructure.com/*");
  await adapter.reconstruct();
  assert.equal(adapter.getState().state, "UNCERTAIN_ALLOW");
  const reply = await adapter.handleMessage({ command: "DELETE_ACTIVITY" });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.view.activity, []);
  assert.equal(reply.view.residualPermissionCount, 1);
  assert.equal(reply.view.state, "UNCERTAIN_ALLOW");
  assert.equal(reply.view.reasonCode, "PERMISSION_READBACK_MISMATCH");
  assert.equal(adapter.isRequestObserverAttached(), false);
  const verified = await adapter.handleMessage({ command: "RECONCILE_PERMISSIONS" });
  assert.equal(verified.view.residualPermissionCount, 0);
  assert.equal(verified.view.state, "ASSESSMENT_SAFE");
  completeSyntheticNavigation(browser, browser.tabs.rows[0]);
  assert.equal(adapter.getState().state, "ACTIVE_OBSERVE");
  assert.equal(adapter.isRequestObserverAttached(), true);
});

test("reads submitted immediately after delete cannot expose the old activity", async () => {
  const { adapter } = await withActivity();
  const [deleted, audit, view] = await Promise.all(
    ["DELETE_ACTIVITY", "GET_AUDIT_EXPORT", "GET_VIEW"].map((command) =>
      adapter.handleMessage({ command })),
  );
  assert.equal(deleted.ok, true);
  assert.deepEqual(audit, { ok: false, code: "AUDIT_STATE_CHANGED" });
  assert.deepEqual(view.view.activity, []);
  const fresh = await adapter.handleMessage({ command: "GET_AUDIT_EXPORT" });
  assert.deepEqual(fresh.exportData.records, []);
});

test("delete leaves a pending permission check in control of observation", async () => {
  const { browser, adapter } = await withActivity();
  browser.permissions.origins = [];
  const read = holdFirstRead(browser.permissions, "getAll");
  const checking = adapter.reconstruct();
  await read.entered;
  const deletion = await adapter.handleMessage({ command: "DELETE_ACTIVITY" });
  assert.equal(deletion.ok, true);
  assert.equal(adapter.isRequestObserverAttached(), false);
  read.release();
  await checking;
  assert.equal(adapter.getState().state, "NO_PERMISSION");
  assert.equal(adapter.isRequestObserverAttached(), false);
});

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

for (const [command, expected] of [
  ["TOGGLE_DISABLED", "DISABLED"],
  ["REMOVE_ENROLLMENT", "NO_PERMISSION"],
]) {
  test("startup " + command + " preserves retained activity before the first read", async () => {
    const prior = await withActivity();
    const activity = structuredClone(prior.browser.storage.local.data.gate2Activity);
    const browser = makeFakeBrowser({ activity });
    const adapter = createObservationAdapter(browser, "synthetic");
    const read = holdFirstRead(browser.storage.local, "get");
    const startup = adapter.start();
    await read.entered;
    const action = adapter.handleMessage({ command });
    assert.equal(adapter.isRequestObserverAttached(), false);
    read.release();
    const [, reply] = await Promise.all([startup, action]);
    assert.equal(reply.ok, true);
    assert.equal(reply.view.state, expected);
    assert.equal(adapter.isRequestObserverAttached(), false);
    assert.deepEqual(browser.storage.local.data.gate2Activity, activity);
    const audit = await adapter.handleMessage({ command: "GET_AUDIT_EXPORT" });
    assert.deepEqual(audit.exportData.records, activity);
    assert.equal((await adapter.handleMessage({ command: "DELETE_ACTIVITY" })).ok, true);
    assert.deepEqual(browser.storage.local.data.gate2Activity ?? [], []);
  });
}

function gate() {
  let entered;
  let release;
  const reached = new Promise((resolve) => { entered = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  return { entered, reached, wait, release };
}

async function timedActivity({ twoRows = false, readProspectiveRules } = {}) {
  let currentTime = Date.parse("2026-01-01T12:07:39Z");
  const browser = makeFakeBrowser();
  const adapter = createObservationAdapter(browser, "synthetic", {
    now: () => currentTime, monotonic: () => 100, readProspectiveRules,
  });
  await startWithSyntheticNavigation(adapter, browser);
  const capture = async () => {
    browser.webRequest.onBeforeRequest.emitSync({
      url: "https://optional.test.invalid/collect", initiator: CANVAS,
      method: "POST", type: "beacon", tabId: 1, parentFrameId: -1,
    });
    await flushAsyncWork();
  };
  await capture();
  if (twoRows) {
    currentTime += 15 * 60 * 1000;
    await capture();
  }
  const rows = structuredClone(browser.storage.local.data.gate2Activity);
  assert.equal(rows.length, twoRows ? 2 : 1);
  const deadline = Date.parse(rows[0].retentionExpiresAtBucket);
  assert.deepEqual(browser.alarms.rows["gate2-retention"], { when: deadline });
  return { browser, adapter, rows, deadline, setTime: (value) => { currentTime = value; } };
}

for (const twoRows of [false, true]) {
  test(`competing settings transactions cannot resurrect an expired baseline (${twoRows ? "mixed rows" : "sole row"})`, async () => {
    const rules = gate();
    let holdRules = false;
    const f = await timedActivity({ twoRows, readProspectiveRules: async () => {
      if (holdRules) {
        holdRules = false;
        rules.entered();
        await rules.wait;
      }
      return [];
    } });
    holdRules = true;
    const settings = gate();
    const local = f.browser.storage.local;
    const set = local.set.bind(local);
    local.set = async (values) => {
      if (values.gate2Settings?.disabled === true) {
        local.set = set;
        settings.entered();
        await settings.wait;
      }
      return set(values);
    };

    const disabled = f.adapter.handleMessage({ command: "TOGGLE_DISABLED" });
    await settings.reached;
    const enrollment = f.adapter.handleMessage({ command: "REMOVE_ENROLLMENT" });
    f.setTime(f.deadline);
    f.browser.alarms.onAlarm.emitSync({ name: "gate2-retention" });
    await flushAsyncWork();

    const expected = f.rows.slice(1);
    const alarm = expected.length
      ? { when: Date.parse(expected[0].retentionExpiresAtBucket) }
      : undefined;
    try {
      assert.deepEqual(local.data.gate2Activity ?? [], expected);
      assert.deepEqual(f.browser.alarms.rows["gate2-retention"], alarm);
      settings.release();
      await rules.reached;
      // No final GET_VIEW or reconstruction has yet had a chance to repair data.
      assert.deepEqual(local.data.gate2Activity ?? [], expected);
      assert.deepEqual(f.browser.alarms.rows["gate2-retention"], alarm);
    } finally {
      settings.release();
      rules.release();
      await Promise.all([disabled, enrollment]);
    }
    assert.deepEqual(local.data.gate2Activity ?? [], expected);
    assert.deepEqual(f.browser.alarms.rows["gate2-retention"], alarm);
    const audit = await f.adapter.handleMessage({ command: "GET_AUDIT_EXPORT" });
    assert.deepEqual(audit.exportData.records, expected);
    assert.equal(f.adapter.getState().networkAction, "ALLOW");
  });
}

test("a retained row expiring during the rollback write is pruned before the settings action continues", async () => {
  const rules = gate();
  let holdRules = false;
  const f = await timedActivity({ readProspectiveRules: async () => {
    if (holdRules) {
      holdRules = false;
      rules.entered();
      await rules.wait;
    }
    return [];
  } });
  const storage = gate();
  const local = f.browser.storage.local;
  const set = local.set.bind(local);
  local.set = async (values) => {
    if (values.gate2Activity?.length) {
      local.set = set;
      storage.entered();
      await storage.wait;
    }
    return set(values);
  };
  holdRules = true;
  const disabling = f.adapter.handleMessage({ command: "TOGGLE_DISABLED" });
  try {
    await storage.reached;
    f.setTime(f.deadline);
    storage.release();
    await rules.reached;
    assert.deepEqual(local.data.gate2Activity ?? [], []);
    assert.equal(f.browser.alarms.rows["gate2-retention"], undefined);
  } finally {
    storage.release();
    rules.release();
    await disabling;
  }
});

test("a row expiring during alarm creation is pruned before a view is returned", async () => {
  const f = await timedActivity();
  const alarm = gate();
  const original = f.browser.alarms.create;
  f.browser.alarms.create = async (...args) => {
    f.browser.alarms.create = original;
    alarm.entered();
    await alarm.wait;
    return original(...args);
  };
  const viewing = f.adapter.handleMessage({ command: "GET_VIEW" });
  try {
    await alarm.reached;
    f.setTime(f.deadline);
  } finally {
    alarm.release();
  }
  const view = await viewing;
  assert.equal(view.ok, true);
  assert.deepEqual(view.view.activity, []);
  assert.deepEqual(f.browser.storage.local.data.gate2Activity ?? [], []);
  assert.equal(f.browser.alarms.rows["gate2-retention"], undefined);
});

test("malformed reason codes in preseeded storage are rejected without exporting or rewriting raw data", async () => {
  const f = await timedActivity();
  const local = f.browser.storage.local;
  local.data.gate2Activity[0].reasonCode = ["FORBIDDEN_CANARY_REASON"];
  const set = local.set.bind(local);
  const writes = [];
  local.set = async (values) => {
    writes.push(structuredClone(values));
    return set(values);
  };
  const view = await f.adapter.handleMessage({ command: "GET_VIEW" });
  assert.equal(view.ok, false);
  assert.deepEqual(view.view.activity, []);
  const audit = await f.adapter.handleMessage({ command: "GET_AUDIT_EXPORT" });
  assert.equal(audit.ok, false);
  assert.equal(JSON.stringify([view, audit]).includes("FORBIDDEN_CANARY_REASON"), false);
  assert.deepEqual(writes, []);
  assert.equal(f.adapter.isRequestObserverAttached(), false);
  assert.equal(f.adapter.getState().networkAction, "ALLOW");
});
