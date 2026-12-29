// Copyright © 2026 Rolando Carreon. All rights reserved.

import assert from "node:assert/strict";
import test from "node:test";
import { createObservationAdapter } from "../../extension/shared/browser-adapter.mjs";
import { FakeEvent, makeFakeBrowser, flushAsyncWork } from "./fake-browser.mjs";

const ALPHA = "https://alpha-university.instructure.com";
const BETA = "https://beta-university.instructure.com";
const GAMMA = "https://gamma-university.instructure.com";
const grant = (origin) => `${origin}/*`;
let fixtureId = 0;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeDocument() {
  const nodes = new Map();
  function makeNode() {
    const listeners = new Map();
    return {
      disabled: false, textContent: "",
      addEventListener: (type, fn) => listeners.set(type, fn),
      fire: (type) => listeners.get(type)(),
      append() {},
      replaceChildren() {},
    };
  }
  return {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, makeNode());
      return nodes.get(id);
    },
    createElement: makeNode,
  };
}

async function setup(t, { holdPreflight = false, addGrantedOrigin = true, tab = {} } = {}) {
  const browser = makeFakeBrowser({
    settings: { schemaVersion: 1, disabled: false, enrolledOrigins: [ALPHA] },
    permissions: [grant(ALPHA), "https://optional.test.invalid/*"],
    tabs: [{ id: 1, windowId: 2, incognito: false, url: `${BETA}/courses/synthetic`, ...tab }],
  });
  browser.tabs.onActivated = new FakeEvent();
  delete browser.tabs.onReplaced;
  const adapter = createObservationAdapter(browser, "firefox");
  await adapter.start();
  const preflight = deferred();
  if (!holdPreflight) preflight.resolve();
  const query = browser.tabs.query;
  browser.tabs.query = async (options) => {
    if (options?.currentWindow) await preflight.promise;
    return query();
  };

  const requests = [];
  const messages = [];
  const hooks = {};
  const decision = deferred();
  let gesture = false;
  const request = browser.permissions.request;
  browser.permissions.request = (details) => {
    requests.push({ details: structuredClone(details), inGesture: gesture });
    return decision.promise.then(async (approved) => {
      if (approved && addGrantedOrigin) {
        await request(details);
        browser.permissions.onAdded.emitSync(details);
      }
      return approved;
    });
  };
  browser.runtime.sendMessage = async (message) => {
    messages.push(message);
    if (message.preparedTarget) await hooks.beforeCommit?.();
    return adapter.handleMessage(message);
  };

  const originalBrowser = globalThis.browser;
  const originalDocument = globalThis.document;
  const document = fakeDocument();
  globalThis.browser = browser;
  globalThis.document = document;
  t.after(async () => {
    preflight.resolve();
    decision.resolve(false);
    await flushAsyncWork();
    globalThis.browser = originalBrowser;
    globalThis.document = originalDocument;
  });
  await import(`../../extension/ui/popup.mjs?gesture=${++fixtureId}`);
  await flushAsyncWork();

  const node = (id) => document.getElementById(id);
  const button = node("enroll-origin");
  function click() {
    gesture = true;
    try {
      return button.fire("click");
    } finally {
      gesture = false;
    }
  }
  return { browser, adapter, preflight, decision, requests, messages, hooks, node, button, click };
}

const writes = (f) => f.messages.filter((message) => message.command === "ENROLL_ORIGIN");
const selected = (f) => f.browser.storage.local.data.gate2Settings.enrolledOrigins;

test("real popup waits for preflight and requests exactly once on the click stack", async (t) => {
  const f = await setup(t, { holdPreflight: true });
  assert.equal(f.button.disabled, true);
  await f.click();
  assert.deepEqual(f.requests, []);
  f.preflight.resolve();
  await flushAsyncWork();
  assert.equal(f.button.disabled, false);
  assert.equal(f.node("enrollment-target").textContent, `Exact site: ${BETA}`);

  const attempt = f.click();
  assert.deepEqual(f.requests, [{ details: { origins: [grant(BETA)] }, inGesture: true }]);
  assert.equal(f.button.disabled, true);
  await f.click();
  assert.equal(f.requests.length, 1);
  assert.equal(writes(f).length, 0);
  assert.deepEqual(selected(f), [ALPHA]);

  f.decision.resolve(true);
  await attempt;
  assert.equal(writes(f).length, 1);
  assert.deepEqual(writes(f)[0].preparedTarget, {
    origin: BETA, tabId: 1, windowId: 2, expectedPriorOrigin: ALPHA,
  });
  assert.deepEqual(selected(f), [BETA]);
  assert.deepEqual(f.browser.permissions.removeCalls, [{ origins: [grant(ALPHA)] }]);
  assert.match(f.node("action-result").textContent, /granted and read back/);
  assert.equal(f.adapter.getState().networkAction, "ALLOW");
});

test("denied gesture leaves the prior enrollment and grants untouched", async (t) => {
  const f = await setup(t);
  const attempt = f.click();
  f.decision.resolve(false);
  await attempt;
  assert.equal(f.requests.length, 1);
  assert.equal(writes(f).length, 0);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.equal(f.browser.permissions.origins.includes(grant(BETA)), false);
  assert.match(f.node("action-result").textContent, /PERMISSION_NOT_GRANTED/);
});

test("navigation during the grant drops enrollment without revoking a stale grant", async (t) => {
  const f = await setup(t);
  const attempt = f.click();
  const tab = f.browser.tabs.rows[0];
  tab.url = `${GAMMA}/courses/synthetic`;
  f.browser.tabs.onUpdated.emitSync(tab.id, { url: tab.url }, tab);
  f.decision.resolve(true);
  await attempt;
  await flushAsyncWork();
  assert.equal(writes(f).length, 0);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.equal(f.browser.permissions.origins.includes(grant(BETA)), true);
  assert.match(f.node("action-result").textContent, /ENROLLMENT_TARGET_CHANGED/);
  assert.match(f.node("action-result").textContent, /Exact access may remain/);
  assert.equal(f.adapter.isRequestObserverAttached(), false);
});

test("adapter verifies the active tab again immediately before storing enrollment", async (t) => {
  const f = await setup(t);
  f.hooks.beforeCommit = () => {
    f.browser.tabs.rows[0].id = 3;
  };
  const attempt = f.click();
  f.decision.resolve(true);
  await attempt;
  assert.equal(writes(f).length, 1);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.match(f.node("action-result").textContent, /ENROLLMENT_TARGET_CHANGED/);
});

test("adapter rejects a competing enrollment after the popup readback", async (t) => {
  const f = await setup(t);
  f.hooks.beforeCommit = async () => {
    f.browser.permissions.origins.push(grant(GAMMA));
    const competing = await f.adapter.handleMessage({ command: "ENROLL_ORIGIN", origin: GAMMA });
    assert.equal(competing.ok, true);
  };
  const attempt = f.click();
  f.decision.resolve(true);
  await attempt;
  assert.equal(writes(f).length, 1);
  assert.deepEqual(selected(f), [GAMMA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.equal(f.browser.permissions.origins.includes(grant(GAMMA)), true);
  assert.match(f.node("action-result").textContent, /PRIOR_ENROLLMENT_CHANGED/);
});

test("successful prompt return without exact grant never enrolls", async (t) => {
  const f = await setup(t, { addGrantedOrigin: false });
  const attempt = f.click();
  f.decision.resolve(true);
  await attempt;
  assert.equal(writes(f).length, 0);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.match(f.node("action-result").textContent, /TARGET_PERMISSION_MISSING/);
});

test("a permission-added event alone never enrolls a site", async (t) => {
  const f = await setup(t);
  f.browser.permissions.origins.push(grant(BETA));
  f.browser.permissions.onAdded.emitSync({ origins: [grant(BETA)] });
  await flushAsyncWork();
  assert.equal(writes(f).length, 0);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.equal(f.adapter.isRequestObserverAttached(), false);
  assert.equal(f.adapter.getState().networkAction, "ALLOW");
});

test("grant lost during settings commit restores the prior without revoking any permission", async (t) => {
  const f = await setup(t);
  const set = f.browser.storage.local.set.bind(f.browser.storage.local);
  f.browser.storage.local.set = async (values) => {
    await set(values);
    if (values.gate2Settings?.enrolledOrigins[0] === BETA) {
      f.browser.permissions.origins = f.browser.permissions.origins.filter((pattern) => pattern !== grant(BETA));
    }
  };
  const attempt = f.click();
  f.decision.resolve(true);
  await attempt;
  assert.equal(writes(f).length, 1);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.equal(f.browser.permissions.origins.includes(grant(ALPHA)), true);
  assert.match(f.node("action-result").textContent, /Enrollment not confirmed/);
});

test("private or pending-navigation targets do not arm the Grant control", async (t) => {
  await t.test("private tab", async (child) => {
    const f = await setup(child, { tab: { incognito: true } });
    assert.equal(f.button.disabled, true);
    await f.click();
    assert.deepEqual(f.requests, []);
  });
  await t.test("pending navigation", async (child) => {
    const f = await setup(child, { tab: { pendingUrl: `${GAMMA}/courses/synthetic` } });
    assert.equal(f.button.disabled, true);
    await f.click();
    assert.deepEqual(f.requests, []);
  });
});

for (const checkpoint of ["settings write", "activity retention"]) {
  test(`a tab navigation during the ${checkpoint} preserves the prior enrollment and grant`, { timeout: 3000 }, async (t) => {
    const f = await setup(t);
    const paused = deferred();
    const resume = deferred();
    t.after(() => resume.resolve());
    const storage = f.browser.storage.local;
    const set = storage.set.bind(storage);
    let proposed = false;
    let held = false;
    storage.set = async (values) => {
      if (values.gate2Settings?.enrolledOrigins[0] === BETA) {
        proposed = true;
        if (checkpoint === "settings write") {
          paused.resolve();
          await resume.promise;
        }
      }
      return set(values);
    };
    const alarms = f.browser.alarms;
    const clear = alarms.clear.bind(alarms);
    alarms.clear = async (name) => {
      if (proposed && checkpoint === "activity retention" && !held) {
        held = true;
        paused.resolve();
        await resume.promise;
      }
      return clear(name);
    };

    const attempt = f.click();
    f.decision.resolve(true);
    await paused.promise;
    try {
      assert.deepEqual(f.browser.permissions.removeCalls, []);
      assert.equal(f.adapter.isRequestObserverAttached(), false);
      const tab = f.browser.tabs.rows[0];
      tab.url = `${GAMMA}/courses/synthetic`;
      f.browser.tabs.onUpdated.emitSync(tab.id, { url: tab.url }, tab);
    } finally {
      resume.resolve();
      await attempt;
    }

    assert.equal(writes(f).length, 1);
    assert.deepEqual(selected(f), [ALPHA]);
    assert.deepEqual(f.browser.permissions.removeCalls, []);
    assert.equal(f.browser.permissions.origins.includes(grant(ALPHA)), true);
    assert.equal(f.browser.permissions.origins.includes(grant(BETA)), true);
    assert.match(f.node("action-result").textContent, /ENROLLMENT_TARGET_CHANGED.*Exact access may remain/);
    assert.equal(f.adapter.isRequestObserverAttached(), false);
    assert.equal(f.adapter.getState().networkAction, "ALLOW");
  });
}

test("a grant withdrawn during the final tab check preserves the previous grant", async (t) => {
  const f = await setup(t);
  const tabs = f.browser.tabs;
  const query = tabs.query.bind(tabs);
  let withdrew = false;
  tabs.query = async (options) => {
    if (!withdrew && options?.windowId === 2 && selected(f)[0] === BETA) {
      withdrew = true;
      f.browser.permissions.origins = f.browser.permissions.origins.filter((pattern) => pattern !== grant(BETA));
      f.browser.permissions.onRemoved.emitSync({ origins: [grant(BETA)] });
    }
    return query(options);
  };
  const attempt = f.click();
  f.decision.resolve(true);
  await attempt;
  assert.equal(withdrew, true);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.equal(f.browser.permissions.origins.includes(grant(ALPHA)), true);
  assert.equal(f.browser.permissions.origins.includes(grant(BETA)), false);
  assert.equal(f.adapter.getState().networkAction, "ALLOW");
});

test("navigation during the final permission read remains fenced by the tab version", async (t) => {
  const f = await setup(t);
  const tabs = f.browser.tabs;
  const query = tabs.query.bind(tabs);
  let verifiedTab = false;
  tabs.query = async (options) => {
    if (options?.windowId === 2 && selected(f)[0] === BETA) verifiedTab = true;
    return query(options);
  };
  const permissions = f.browser.permissions;
  const getAll = permissions.getAll.bind(permissions);
  let navigated = false;
  permissions.getAll = async () => {
    const snapshot = await getAll();
    if (verifiedTab && !navigated) {
      navigated = true;
      const tab = tabs.rows[0];
      tab.url = `${GAMMA}/courses/synthetic`;
      tabs.onUpdated.emitSync(tab.id, { url: tab.url }, tab);
    }
    return snapshot;
  };
  const attempt = f.click();
  f.decision.resolve(true);
  await attempt;
  assert.equal(navigated, true);
  assert.deepEqual(selected(f), [ALPHA]);
  assert.deepEqual(f.browser.permissions.removeCalls, []);
  assert.match(f.node("action-result").textContent, /ENROLLMENT_TARGET_CHANGED/);
});
