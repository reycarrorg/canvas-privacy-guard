// Copyright © 2026 Rolando Carreon. All rights reserved.

import { classifyRedacted } from "./classifier.mjs";
import { NETWORK_ACTION } from "./constants.mjs";
import {
  CANVAS_CLOUD_OPTIONAL_PATTERN,
  exactPermissionPattern,
  exactSupportedCanvasOriginFromPermissionPattern,
  hasExactPermission,
  hostedCanvasTargetFromTab,
  isSupportedCanvasOrigin,
  normalizeExactHttpsOrigin,
  PROTOTYPE_ORIGINS,
  sameCanvasTarget,
} from "./origin.mjs";
import { makeRecord, isValidRecord } from "./record.mjs";
import { reduceLifecycle, createInitialState } from "./reducer.mjs";
import { minimizeRawRequest, pathClassFromUrl } from "./request-redactor.mjs";
import { insertRecord, pruneRecords } from "./retention.mjs";
import { makeAuditExport, isValidAuditExport } from "./audit-export.mjs";
import { makeViewModel } from "./view-model.mjs";

const SETTINGS_KEY = "gate2Settings";
const ACTIVITY_KEY = "gate2Activity";
const RETENTION_ALARM = "gate2-retention";
const SYNTHETIC_CANVAS_ORIGIN = PROTOTYPE_ORIGINS[0];
const OPTIONAL_ORIGIN = PROTOTYPE_ORIGINS[1];
const IDENTITY_ORIGIN = "https://idp.test.invalid";

function callApi(owner, name, ...args) {
  if (!owner || typeof owner[name] !== "function") return Promise.reject(new Error("API_UNAVAILABLE"));
  try {
    const result = owner[name](...args);
    return result && typeof result.then === "function" ? result : Promise.resolve(result);
  } catch {
    return Promise.reject(new Error("API_FAILURE"));
  }
}

function assessmentFromPath(pathClass) {
  if (pathClass === "assessment_suspected") return "suspected";
  if (["static_asset", "course_or_navigation"].includes(pathClass)) return "not_suspected";
  return "unknown";
}

function surfaceFromTab(tab, enrolledOrigins, nowMonotonic) {
  if (
    !tab ||
    !Number.isInteger(tab.id) ||
    tab.incognito === true ||
    typeof tab.url !== "string"
  ) return null;
  try {
    const parsed = new URL(tab.url);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      !enrolledOrigins.includes(parsed.origin)
    ) return null;
    const pathClass = pathClassFromUrl(parsed, "enrolled_canvas_origin");
    return {
      key: `tab:${String(tab.id)}`,
      phase: "recognized",
      assessment: assessmentFromPath(pathClass),
      transitDeadline: nowMonotonic,
    };
  } catch {
    return null;
  }
}

function validatedSettings(raw) {
  if (raw === undefined) return { disabled: false, enrolledOrigins: [], schemaVersion: 1 };
  if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1 || typeof raw.disabled !== "boolean") {
    return null;
  }
  if (!Array.isArray(raw.enrolledOrigins) || !raw.enrolledOrigins.every(isSupportedCanvasOrigin)) return null;
  const normalized = [...new Set(raw.enrolledOrigins.map(normalizeExactHttpsOrigin))].sort();
  if (normalized.length > 1 || normalized.some((origin) => origin === null)) return null;
  return { disabled: raw.disabled, enrolledOrigins: normalized, schemaVersion: 1 };
}

function settingsMatch(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function createObservationAdapter(browserApi, browserFamily, options = {}) {
  if (!["firefox", "chromium", "synthetic"].includes(browserFamily)) {
    throw new Error("UNSUPPORTED_BROWSER_FAMILY");
  }

  let coreState = createInitialState();
  let enrolledOrigins = [];
  let requestObserver = null;
  let navigationObserver = null;
  let started = false;
  let suspended = false;
  let reconstructionVersion = 0;
  let observationGeneration = 0;
  let tabRevision = 0;
  // A top-level tab snapshot cannot identify the document's existing frames.
  // Positive evidence lasts only while this runtime can watch its navigation.
  const confirmedTabs = new Set();
  const pendingNavigations = new Map();
  const loadingTabs = new Map();
  const pausedTabs = new Map();
  let activityQueue = Promise.resolve();
  let privacyQueue = Promise.resolve();
  let pendingPrivacyActions = 0;
  // A command can arrive before startup has read the retained records.
  let committedActivity = null;
  let deletionRevision = 0;
  let residualPermissionCount = 0;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const monotonic = typeof options.monotonic === "function" ? options.monotonic : () => performance.now();
  const readProspectiveRules = typeof options.readProspectiveRules === "function"
    ? options.readProspectiveRules
    : async () => [];

  function dispatch(event) {
    const wasObserving = coreState.observationEligible;
    coreState = reduceLifecycle(coreState, event);
    if (wasObserving && !coreState.observationEligible) observationGeneration += 1;
    syncRequestObserver();
    return coreState;
  }

  function enqueueActivity(operation) {
    const result = activityQueue.then(operation);
    activityQueue = result.catch(() => undefined);
    return result;
  }

  async function runPrivacyAction(operation, { changesSettings = true } = {}) {
    // Detach immediately, even when another settings transaction is in progress.
    // Tab events must not reattach the observer while either action is pending.
    pendingPrivacyActions += 1;
    if (changesSettings) {
      reconstructionVersion += 1;
      resetDocumentEvidence();
    }
    observationGeneration += 1;
    detachRequestObserver();
    const baseline = activityBaseline();
    const result = privacyQueue.then(() => operation(baseline));
    privacyQueue = result.catch(() => undefined);
    try {
      return await result;
    } catch (error) {
      enterFault();
      throw error;
    } finally {
      pendingPrivacyActions -= 1;
      syncRequestObserver();
    }
  }

  function activityBaseline() {
    return { revision: deletionRevision, records: structuredClone(committedActivity) };
  }

  async function restoreActivityBaseline({ revision, records: baseline }) {
    await enqueueActivity(async () => {
      // A concurrent delete takes precedence over every older rollback.
      if (revision !== deletionRevision || baseline === null) return;
      const retained = await writeRetainedActivity(baseline, { removeEmpty: true });
      await commitActivityRetention(retained, { removeEmpty: true });
    });
  }

  function suspendSurface(key, assessment) {
    if (!key) {
      enterFault();
      return;
    }
    const surface = coreState.surfaces[key];
    pausedTabs.set(key, assessment);
    observationGeneration += 1;
    detachRequestObserver();
    if (surface?.phase === "recognized") {
      dispatch({
        kind: "FRAME_CLASS_CHANGED",
        surface: { ...surface, assessment },
        nowMonotonic: monotonic(),
      });
    }
  }

  function detachRequestObserver() {
    const previous = requestObserver;
    requestObserver = null;
    if (previous) browserApi.webRequest.onBeforeRequest.removeListener(previous);
  }

  function syncRequestObserver() {
    const shouldAttach = pendingPrivacyActions === 0 && navigationObserver !== null &&
      coreState.observationEligible === true;
    if (!shouldAttach) {
      detachRequestObserver();
      return;
    }
    if (!requestObserver) {
      const canvasPattern = enrolledOrigins.length === 1
        ? exactPermissionPattern(enrolledOrigins[0])
        : null;
      if (!canvasPattern) {
        enterFault("ADAPTER_ERROR");
        return;
      }
      const observer = (details) => {
        if (requestObserver === observer) onBeforeRequest(details);
      };
      browserApi.webRequest.onBeforeRequest.addListener(observer, {
        urls: [canvasPattern, exactPermissionPattern(OPTIONAL_ORIGIN)],
      });
      requestObserver = observer;
    }
  }

  function resetDocumentEvidence() {
    const previous = navigationObserver;
    navigationObserver = null;
    confirmedTabs.clear();
    pendingNavigations.clear();
    loadingTabs.clear();
    pausedTabs.clear();
    if (previous) {
      browserApi.webRequest.onBeforeRequest.removeListener(previous.started);
      browserApi.webRequest.onCompleted.removeListener(previous.completed);
    }
  }

  function watchNavigation(origin) {
    if (origin === (navigationObserver?.origin ?? null)) return;
    resetDocumentEvidence();
    if (!origin) return;
    const { onBeforeRequest, onCompleted } = browserApi.webRequest;
    // This listener only fences document changes. It has no activity path.
    const observer = {
      origin,
      started(details) {
        if (navigationObserver === observer) onNavigationStarted(details, origin);
      },
      completed(details) {
        if (navigationObserver === observer) onNavigationCompleted(details, origin);
      },
    };
    const navigationFilter = {
      urls: [exactPermissionPattern(origin), exactPermissionPattern(OPTIONAL_ORIGIN)],
      types: ["main_frame", "sub_frame"],
    };
    onBeforeRequest.addListener(observer.started, navigationFilter);
    try {
      onCompleted.addListener(observer.completed, {
        urls: [exactPermissionPattern(origin)], types: ["main_frame"],
      });
    } catch (error) {
      onBeforeRequest.removeListener(observer.started);
      throw error;
    }
    navigationObserver = observer;
  }

  function forgetTab(tabId) {
    const key = `tab:${tabId}`;
    confirmedTabs.delete(key);
    pendingNavigations.delete(key);
    loadingTabs.delete(key);
    pausedTabs.delete(key);
    return key;
  }

  function onNavigationStarted(details, origin) {
    try {
      if (details?.incognito === true || !Number.isInteger(details?.tabId) ||
          details.tabId < 0) return undefined;
      const key = `tab:${details.tabId}`;
      const pending = pendingNavigations.get(key);
      if (details.type === "sub_frame") {
        if (pending) pending.childSeen = true;
        if (loadingTabs.has(key)) loadingTabs.set(key, true);
        if (confirmedTabs.has(key) && !pausedTabs.has(key)) suspendSurface(key, "unknown");
        return undefined;
      }
      if (details.type !== "main_frame") return undefined;
      const surface = surfaceFromTab({ id: details.tabId, url: details.url }, [origin], monotonic());
      const prior = coreState.surfaces[key];
      if (!surface && !prior && !pending) return undefined;
      confirmedTabs.delete(key);
      const assessment = surface?.assessment === "suspected" ? "suspected" : "unknown";
      if (surface?.assessment === "not_suspected" && details.frameId === 0 && details.parentFrameId === -1 &&
          typeof details.requestId === "string" && details.requestId.length > 0) {
        if (pending?.requestId !== details.requestId) {
          pendingNavigations.set(key, { requestId: details.requestId, completed: false, childSeen: false });
          // A new member can begin loading before its enrolled URL becomes
          // readable in tabs.onUpdated. The enrolled main request is its start.
          if (!prior && !loadingTabs.has(key)) loadingTabs.set(key, false);
        }
      } else {
        pendingNavigations.delete(key);
      }
      if (prior?.phase === "recognized") {
        suspendSurface(key, assessment);
      } else if (surface) {
        dispatch({ kind: "TAB_COMMITTED", surface: { ...surface, assessment }, nowMonotonic: monotonic() });
      }
    } catch {
      enterFault();
    }
    return undefined;
  }

  function onNavigationCompleted(details, origin) {
    try {
      if (details?.incognito === true || details?.type !== "main_frame" ||
          !Number.isInteger(details.tabId) || details.frameId !== 0 || details.parentFrameId !== -1) {
        return undefined;
      }
      const pending = pendingNavigations.get(`tab:${details.tabId}`);
      if (!pending || pending.requestId !== details.requestId) return undefined;
      const surface = surfaceFromTab({ id: details.tabId, url: details.url }, [origin], monotonic());
      pending.completed = surface?.assessment === "not_suspected" &&
        [200, 203, 304].includes(details.statusCode);
    } catch {
      enterFault();
    }
    return undefined;
  }

  function enterFault(kind = "ADAPTER_ERROR") {
    reconstructionVersion += 1;
    observationGeneration += 1;
    detachRequestObserver();
    resetDocumentEvidence();
    dispatch({ kind, nowMonotonic: monotonic() });
  }

  async function readActivity() {
    const stored = await callApi(browserApi.storage.local, "get", ACTIVITY_KEY);
    const current = stored?.[ACTIVITY_KEY];
    if (current !== undefined && (!Array.isArray(current) || !current.every(isValidRecord))) {
      throw new Error("INVALID_ACTIVITY");
    }
    let pruned = pruneRecords(current || [], now());
    if (JSON.stringify(pruned) !== JSON.stringify(current || [])) {
      pruned = await writeRetainedActivity(pruned);
    }
    return commitActivityRetention(pruned);
  }

  async function readSettings() {
    const stored = await callApi(browserApi.storage.local, "get", SETTINGS_KEY);
    const settings = validatedSettings(stored?.[SETTINGS_KEY]);
    if (!settings) throw new Error("INVALID_SETTINGS");
    return settings;
  }

  function residualHostedCanvasPatterns(permissionOrigins, storedOrigin) {
    return [...new Set((Array.isArray(permissionOrigins) ? permissionOrigins : [])
      .filter((pattern) => {
        if (pattern === CANVAS_CLOUD_OPTIONAL_PATTERN) return true;
        const origin = exactSupportedCanvasOriginFromPermissionPattern(pattern);
        return (
          origin !== null &&
          origin !== SYNTHETIC_CANVAS_ORIGIN &&
          origin !== storedOrigin
        );
      }))].sort();
  }

  async function inspectPermissions(storedOrigin, reconcilePermissions, version) {
    let permissions = await callApi(browserApi.permissions, "getAll");
    if (version !== reconstructionVersion) return null;
    let permissionOrigins = Array.isArray(permissions?.origins) ? permissions.origins : [];
    let residualPatterns = residualHostedCanvasPatterns(permissionOrigins, storedOrigin);
    residualPermissionCount = residualPatterns.length;
    if (reconcilePermissions && residualPatterns.length > 0) {
      await callApi(browserApi.permissions, "remove", {
        origins: residualPatterns,
      });
      permissions = await callApi(browserApi.permissions, "getAll");
      if (version !== reconstructionVersion) return null;
      permissionOrigins = Array.isArray(permissions?.origins) ? permissions.origins : [];
      residualPatterns = residualHostedCanvasPatterns(permissionOrigins, storedOrigin);
      residualPermissionCount = residualPatterns.length;
    }
    return { permissionOrigins, residualPatterns };
  }

  // These helpers run only inside the activity queue. A saved baseline is not
  // a retention exemption: prune before each restore and again after slow I/O.
  async function writeRetainedActivity(records, { removeEmpty = false } = {}) {
    let retained = pruneRecords(records, now());
    for (;;) {
      if (removeEmpty && retained.length === 0) {
        await callApi(browserApi.storage.local, "remove", ACTIVITY_KEY);
      } else {
        await callApi(browserApi.storage.local, "set", { [ACTIVITY_KEY]: retained });
      }
      const current = pruneRecords(retained, now());
      if (current.length === retained.length) return retained;
      retained = current;
    }
  }

  async function commitActivityRetention(records, options = {}) {
    const retained = await refreshRetention(records, options);
    committedActivity = structuredClone(retained);
    return retained;
  }

  async function refreshRetention(records, options = {}) {
    let retained = records;
    for (;;) {
      await scheduleRetention(retained);
      const current = pruneRecords(retained, now());
      if (current.length === retained.length) return retained;
      // The alarm call may itself have crossed the retention deadline.
      retained = await writeRetainedActivity(current, options);
    }
  }

  async function scheduleRetention(records) {
    if (records.length === 0) {
      await callApi(browserApi.alarms, "clear", RETENTION_ALARM);
      return;
    }
    // Never clear the only alarm merely because a stored deadline became due.
    // If storage or alarm I/O crosses that boundary, schedule a due wake-up.
    const deadline = Math.min(...records.map((record) => Date.parse(record.retentionExpiresAtBucket)));
    await callApi(browserApi.alarms, "create", RETENTION_ALARM, { when: Math.max(deadline, now()) });
  }

  async function persistRecord(record, generation) {
    if (!isValidRecord(record) || record.networkAction !== NETWORK_ACTION) {
      enterFault("SCHEMA_ERROR");
      return;
    }
    let baseline;
    try {
      if (generation !== observationGeneration) return;
      const activity = await readActivity();
      if (generation !== observationGeneration || !coreState.observationEligible) return;
      const next = insertRecord(activity, record, now());
      if (generation !== observationGeneration) return;
      baseline = activity;
      const retained = await refreshRetention(await writeRetainedActivity(next));
      if (generation === observationGeneration) {
        committedActivity = structuredClone(retained);
        return;
      }
    } catch {
      enterFault("STORAGE_ERROR");
    }
    if (baseline) {
      // A pause, suspend or failure can arrive during storage or alarm I/O.
      // Restore only still-retained rows before any waiting audit read.
      try {
        const restored = await writeRetainedActivity(baseline, { removeEmpty: true });
        await commitActivityRetention(restored, { removeEmpty: true });
      } catch {
        enterFault("STORAGE_ERROR");
      }
    }
  }

  function onBeforeRequest(rawEvent) {
    if (rawEvent?.incognito === true ||
        rawEvent?.type === "main_frame" || rawEvent?.type === "sub_frame") return undefined;
    let redacted = null;
    const generation = observationGeneration;
    try {
      const key = rawEvent && Number.isInteger(rawEvent.tabId) ? `tab:${rawEvent.tabId}` : null;
      const recognizedSurface = key !== null && coreState.surfaces[key]?.phase === "recognized";
      if (recognizedSurface && (rawEvent.parentFrameId !== -1 ||
          (rawEvent.frameId !== undefined && rawEvent.frameId !== 0))) {
        suspendSurface(key, "unknown");
        return undefined;
      }
      redacted = minimizeRawRequest(rawEvent, {
        active: coreState.observationEligible,
        recognizedSurface,
        canvasOrigin: enrolledOrigins[0],
        optionalOrigin: OPTIONAL_ORIGIN,
        identityOrigin: IDENTITY_ORIGIN,
        lifecycleState: coreState.state,
      });
    } catch {
      enterFault("ADAPTER_ERROR");
      return undefined;
    }
    if (!redacted) return undefined;

    const decision = classifyRedacted(redacted, { optionalCandidateAccepted: true });
    if (decision.suspendObservation) {
      const key = rawEvent && Number.isInteger(rawEvent.tabId) ? `tab:${rawEvent.tabId}` : null;
      suspendSurface(key, "suspected");
      return undefined;
    }
    if (decision.observationAction === "REDACTED_RECORD") {
      const record = makeRecord(redacted, decision, browserFamily, now());
      void enqueueActivity(() => persistRecord(record, generation));
    }
    return undefined;
  }

  async function reconstruct(kind = "WAKE", { reconcilePermissions = false, resetDocuments = false } = {}) {
    const version = ++reconstructionVersion;
    suspended = false;
    observationGeneration += 1;
    detachRequestObserver();
    if (resetDocuments || kind !== "WAKE") resetDocumentEvidence();
    dispatch({ kind, nowMonotonic: monotonic() });
    try {
      await enqueueActivity(readActivity);
      if (version !== reconstructionVersion) return coreState;
      const rules = await readProspectiveRules();
      if (version !== reconstructionVersion) return coreState;
      const ruleStateEmpty = Array.isArray(rules) && rules.length === 0;
      const settings = await readSettings();
      if (version !== reconstructionVersion) return coreState;
      const permissions = await inspectPermissions(
        settings.enrolledOrigins[0] || null,
        reconcilePermissions,
        version,
      );
      if (!permissions || version !== reconstructionVersion) return coreState;
      const { permissionOrigins, residualPatterns } = permissions;
      enrolledOrigins = settings.enrolledOrigins;
      const enrollmentValid = enrolledOrigins.length === 1 && isSupportedCanvasOrigin(enrolledOrigins[0]);
      const permissionValid = enrollmentValid && hasExactPermission(enrolledOrigins[0], permissionOrigins);
      const permissionsConsistent = residualPatterns.length === 0;
      const navTarget = !settings.disabled && permissionValid && permissionsConsistent && ruleStateEmpty
        ? enrolledOrigins[0]
        : null;
      if ((navigationObserver?.origin ?? null) !== navTarget) resetDocumentEvidence();
      // onUpdated/onRemoved may arrive while query() still holds an older
      // snapshot. Never attach from that snapshot or spin on a busy browser.
      let tabs;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const revision = tabRevision;
        tabs = await callApi(browserApi.tabs, "query", {});
        if (version !== reconstructionVersion) return coreState;
        if (revision === tabRevision) break;
        if (attempt === 2) throw new Error("UNSTABLE_TAB_SNAPSHOT");
      }
      if (!Array.isArray(tabs)) throw new Error("INVALID_TAB_SNAPSHOT");
      const surfaces = tabs.map((tab) => currentSurface(surfaceFromTab(tab, enrolledOrigins, monotonic()), tab))
        .filter(Boolean);
      watchNavigation(navTarget);
      dispatch({
        kind: "TAB_SNAPSHOT",
        disabled: settings.disabled,
        enrollmentValid,
        permissionValid,
        consistent: permissionsConsistent,
        ruleStateEmpty,
        surfaces,
        reasonCode: !ruleStateEmpty
          ? "RULE_READBACK_MISMATCH"
          : permissionsConsistent
            ? "SNAPSHOT_RECONCILED"
            : "PERMISSION_READBACK_MISMATCH",
        nowMonotonic: monotonic(),
      });
      return coreState;
    } catch {
      if (version === reconstructionVersion) enterFault("ADAPTER_ERROR");
      return coreState;
    }
  }

  function currentSurface(surface, tab) {
    if (surface?.assessment === "not_suspected") {
      surface.assessment = pausedTabs.get(surface.key) ||
        (confirmedTabs.has(surface.key) && tab.status === "complete" && tab.discarded !== true
          ? "not_suspected"
          : "unknown");
    }
    return surface;
  }

  async function handleTabChanged(tabId, tab, changeInfo = {}) {
    try {
      if (!Number.isInteger(tabId) || tab?.id !== tabId) throw new Error("INVALID_TAB_EVENT");
      tabRevision += 1;
      if (suspended) {
        await reconstruct();
        return;
      }
      const key = `tab:${String(tabId)}`;
      const prior = coreState.surfaces[key];
      const next = surfaceFromTab(tab, enrolledOrigins, monotonic());
      const discarded = changeInfo.discarded === true || tab.discarded === true || tab.status === "unloaded";
      const discardChanged = discarded || changeInfo.discarded === false;
      if (discardChanged) {
        // A restored tab can reuse its ID and URL with an older load still pending.
        pendingNavigations.delete(key);
        loadingTabs.delete(key);
        confirmedTabs.delete(key);
      }
      if (!discarded && changeInfo.status === "loading" && (next || prior || pendingNavigations.has(key))) {
        loadingTabs.set(key, loadingTabs.get(key) ?? false);
      }
      if (tab.status !== "complete" || tab.discarded === true || next?.assessment !== "not_suspected") {
        confirmedTabs.delete(key);
      }
      if (changeInfo.status === "complete") {
        const pending = pendingNavigations.get(key);
        const cleanLoad = loadingTabs.get(key) === false;
        pendingNavigations.delete(key);
        loadingTabs.delete(key);
        confirmedTabs.delete(key);
        if (cleanLoad && tab.status === "complete" && tab.discarded !== true && next?.assessment === "not_suspected" &&
            pending?.completed && !pending.childSeen) {
          pausedTabs.delete(key);
          confirmedTabs.add(key);
        }
      }
      const surface = currentSurface(next, tab);
      if (surface) {
        dispatch({ kind: "TAB_COMMITTED", surface, nowMonotonic: monotonic() });
      } else if (prior && tab.incognito !== true &&
          (typeof tab.url !== "string" || changeInfo.status === "loading" || tab.status === "loading")) {
        // A temporarily unreadable tab does not prove the document left.
        dispatch({ kind: "TAB_COMMITTED", surface: { ...prior, assessment: "unknown" }, nowMonotonic: monotonic() });
      } else if (prior) {
        forgetTab(tabId);
        dispatch({ kind: "TAB_REMOVED", key, nowMonotonic: monotonic() });
      }
    } catch {
      enterFault("ADAPTER_ERROR");
    }
  }

  async function setDisabled(disabled, baseline) {
    if (disabled) {
      try {
        const stored = await callApi(browserApi.storage.local, "get", SETTINGS_KEY);
        const settings = validatedSettings(stored?.[SETTINGS_KEY]);
        if (!settings) throw new Error("INVALID_SETTINGS");
        await callApi(browserApi.storage.local, "set", {
          [SETTINGS_KEY]: { ...settings, disabled: true },
        });
        await restoreActivityBaseline(baseline);
        const rules = await readProspectiveRules();
        reconstructionVersion += 1;
        resetDocumentEvidence();
        dispatch({ kind: "DISABLE", ruleStateEmpty: Array.isArray(rules) && rules.length === 0, nowMonotonic: monotonic() });
      } catch (error) {
        await restoreActivityBaseline(baseline);
        throw error;
      }
    } else {
      reconstructionVersion += 1;
      const stored = await callApi(browserApi.storage.local, "get", SETTINGS_KEY);
      const settings = validatedSettings(stored?.[SETTINGS_KEY]);
      if (!settings) throw new Error("INVALID_SETTINGS");
      await callApi(browserApi.storage.local, "set", {
        [SETTINGS_KEY]: { ...settings, disabled: false },
      });
      dispatch({ kind: "REENABLE", nowMonotonic: monotonic() });
      await reconstruct("WAKE");
    }
  }

  async function preparedTabRevision(prepared) {
    const revision = tabRevision;
    const tabs = await callApi(browserApi.tabs, "query", { active: true, windowId: prepared.windowId });
    return revision === tabRevision && tabs?.length === 1 &&
      sameCanvasTarget(prepared, hostedCanvasTargetFromTab(tabs[0])) ? revision : null;
  }

  async function setEnrolledOrigin(origin, baseline, prepared = null) {
    const normalized = origin === null ? null : normalizeExactHttpsOrigin(origin);
    if (normalized !== null && !isSupportedCanvasOrigin(normalized)) {
      throw new Error("UNSUPPORTED_CANVAS_ORIGIN");
    }
    let priorSettings = null;
    let desiredMayBeStored = false;
    try {
      priorSettings = await readSettings();
      if (prepared) {
        if ((priorSettings.enrolledOrigins[0] || null) !== prepared.expectedPriorOrigin) {
          return "PRIOR_ENROLLMENT_CHANGED";
        }
        const permissions = await callApi(browserApi.permissions, "getAll");
        if (!Array.isArray(permissions?.origins)) return "PERMISSION_READBACK_FAILED";
        if (!hasExactPermission(normalized, permissions.origins)) return "TARGET_PERMISSION_MISSING";
        if ((await preparedTabRevision(prepared)) === null) return "ENROLLMENT_TARGET_CHANGED";
      }
      const desiredSettings = {
        disabled: priorSettings.disabled,
        enrolledOrigins: normalized ? [normalized] : [],
        schemaVersion: 1,
      };
      await callApi(browserApi.storage.local, "set", { [SETTINGS_KEY]: desiredSettings });
      desiredMayBeStored = true;
      if (!settingsMatch(await readSettings(), desiredSettings)) {
        throw new Error("SETTINGS_READBACK_MISMATCH");
      }
      await restoreActivityBaseline(baseline);
      if (!prepared) await reconstruct("WAKE");
      if (!settingsMatch(await readSettings(), desiredSettings)) {
        throw new Error("SETTINGS_READBACK_MISMATCH");
      }
      if (prepared) {
        // Storage and retention I/O can outlast the selected tab. Confirm its
        // exact grant after rechecking the tab and fence that last read too.
        const revision = await preparedTabRevision(prepared);
        if (revision === null) throw new Error("ENROLLMENT_TARGET_CHANGED");
        const permissions = await callApi(browserApi.permissions, "getAll");
        if (revision !== tabRevision) throw new Error("ENROLLMENT_TARGET_CHANGED");
        if (!hasExactPermission(normalized, permissions?.origins)) {
          throw new Error("TARGET_PERMISSION_MISSING");
        }
      }
      return null;
    } catch (error) {
      let rollbackVerified = priorSettings !== null && !desiredMayBeStored;
      if (priorSettings !== null && desiredMayBeStored) {
        try {
          await callApi(browserApi.storage.local, "set", { [SETTINGS_KEY]: priorSettings });
          rollbackVerified = settingsMatch(await readSettings(), priorSettings);
        } catch {
          rollbackVerified = false;
        }
      }
      try {
        await restoreActivityBaseline(baseline);
        if (rollbackVerified) await reconstruct("WAKE");
      } catch {
        rollbackVerified = false;
      }
      if (!rollbackVerified) enterFault("STORAGE_ERROR");
      if (prepared && rollbackVerified && error?.message === "ENROLLMENT_TARGET_CHANGED") {
        return "ENROLLMENT_TARGET_CHANGED";
      }
      throw error;
    }
  }

  async function enrollPreparedCanvasOrigin(prepared, baseline) {
    const refusal = await setEnrolledOrigin(prepared.origin, baseline, prepared);
    if (refusal) {
      await reconstruct("WAKE");
      return refusal;
    }
    // Cleanup is in the same serialized transaction, and only the former
    // enrollment may be revoked after verifying the newly stored one.
    const prior = prepared.expectedPriorOrigin;
    if (prior && prior !== prepared.origin) {
      try {
        await callApi(browserApi.permissions, "remove", { origins: [exactPermissionPattern(prior)] });
      } catch {
        // Read back the result; an API failure may follow an applied removal.
      }
    }
    await reconstruct("WAKE");
    const permissions = await callApi(browserApi.permissions, "getAll");
    if (!Array.isArray(permissions?.origins)) return "PERMISSION_READBACK_FAILED";
    if (!hasExactPermission(prepared.origin, permissions.origins)) return "TARGET_PERMISSION_MISSING";
    return residualHostedCanvasPatterns(permissions.origins, prepared.origin).length > 0
      ? "RESIDUAL_PERMISSION"
      : null;
  }

  async function deleteActivity() {
    const readbackEmpty = await enqueueActivity(async () => {
      // Fence older settings rollbacks even if storage removal succeeds but
      // its alarm cleanup or readback fails. The store remains authoritative.
      deletionRevision += 1;
      committedActivity = null;
      await callApi(browserApi.storage.local, "remove", ACTIVITY_KEY);
      await callApi(browserApi.alarms, "clear", RETENTION_ALARM);
      const readback = await callApi(browserApi.storage.local, "get", ACTIVITY_KEY);
      const empty = readback?.[ACTIVITY_KEY] === undefined;
      if (empty) committedActivity = [];
      return empty;
    });
    dispatch({ kind: "DELETE_ACTIVITY", readbackEmpty, nowMonotonic: monotonic() });
    return readbackEmpty;
  }

  async function readView() {
    const revision = deletionRevision;
    const activity = await enqueueActivity(readActivity);
    const settings = await readSettings();
    // A delayed settings result cannot return history from before Clear.
    return makeViewModel(
      coreState,
      revision === deletionRevision ? activity : [],
      settings.enrolledOrigins[0] || null,
      residualPermissionCount,
    );
  }

  async function handleMessage(message) {
    if (!message || typeof message !== "object") return { ok: false, code: "INVALID_COMMAND" };
    try {
      if (suspended) {
        const waking = reconstruct();
        // Clear and removal must fence audit reads before a tab snapshot can finish.
        if (message.command !== "DELETE_ACTIVITY" && message.command !== "REMOVE_ENROLLMENT") await waking;
      }
      if (message.command === "GET_VIEW") {
        if (pendingPrivacyActions > 0) await privacyQueue;
        return { ok: true, view: await readView() };
      }
      if (message.command === "GET_AUDIT_EXPORT") {
        if (pendingPrivacyActions > 0) return { ok: false, code: "AUDIT_STATE_CHANGED" };
        const generation = observationGeneration;
        const activity = await enqueueActivity(readActivity);
        if (generation !== observationGeneration) return { ok: false, code: "AUDIT_STATE_CHANGED" };
        const exportData = makeAuditExport(coreState, activity, now());
        if (!isValidAuditExport(exportData)) {
          enterFault("SCHEMA_ERROR");
          return { ok: false, code: "SCHEMA_ERROR" };
        }
        return { ok: true, exportData };
      }
      let refusal = null;
      if (message.command === "TOGGLE_DISABLED") {
        const disable = coreState.state !== "DISABLED";
        await runPrivacyAction((baseline) => setDisabled(disable, baseline));
      } else if (message.command === "DELETE_ACTIVITY") {
        const empty = await runPrivacyAction(deleteActivity, { changesSettings: false });
        if (!empty) return { ok: false, code: "DELETE_READBACK_FAILED" };
      } else if (message.command === "ENROLL_ORIGIN") {
        if (!isSupportedCanvasOrigin(message.origin)) throw new Error("UNSUPPORTED_CANVAS_ORIGIN");
        const prepared = message.preparedTarget;
        if (prepared !== undefined) {
          if (!prepared || prepared.origin !== message.origin ||
              !Number.isInteger(prepared.tabId) || prepared.tabId < 0 ||
              !Number.isInteger(prepared.windowId) || prepared.windowId < 0 ||
              (prepared.expectedPriorOrigin !== null && !isSupportedCanvasOrigin(prepared.expectedPriorOrigin))) {
            return { ok: false, code: "INVALID_ENROLLMENT_TARGET" };
          }
          refusal = await runPrivacyAction((baseline) => enrollPreparedCanvasOrigin(prepared, baseline));
        } else {
          await runPrivacyAction((baseline) => setEnrolledOrigin(message.origin, baseline));
        }
      } else if (message.command === "REMOVE_ENROLLMENT") {
        await runPrivacyAction((baseline) => setEnrolledOrigin(null, baseline));
      } else if (message.command === "RECONCILE_PERMISSIONS") {
        await reconstruct("WAKE", { reconcilePermissions: true });
      } else {
        return { ok: false, code: "UNKNOWN_COMMAND" };
      }
      return {
        ok: refusal === null,
        ...(refusal === null ? {} : { code: refusal }),
        view: await readView(),
      };
    } catch {
      enterFault("ADAPTER_ERROR");
      let verifiedOrigin = null;
      try {
        const settings = await readSettings();
        verifiedOrigin = settings.enrolledOrigins[0] || null;
      } catch {
        verifiedOrigin = null;
      }
      return {
        ok: false,
        code: "ADAPTER_ERROR",
        view: makeViewModel(coreState, [], verifiedOrigin, residualPermissionCount),
      };
    }
  }

  function addBaseListeners() {
    browserApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      void handleMessage(message).then(sendResponse);
      return true;
    });
    browserApi.runtime.onStartup.addListener(() =>
      void reconstruct("START", { reconcilePermissions: true }));
    browserApi.runtime.onInstalled.addListener((details) =>
      void reconstruct(details?.reason === "update" ? "UPDATE" : "INSTALL", {
        reconcilePermissions: true,
      }));
    if (browserApi.runtime.onSuspend) {
      browserApi.runtime.onSuspend.addListener(() => {
        reconstructionVersion += 1;
        observationGeneration += 1;
        suspended = true;
        detachRequestObserver();
        resetDocumentEvidence();
        dispatch({ kind: "SUSPEND", nowMonotonic: monotonic() });
      });
    }
    if (typeof browserApi.runtime.onSuspendCanceled?.addListener === "function") {
      browserApi.runtime.onSuspendCanceled.addListener(() => { if (suspended) void reconstruct(); });
    }
    browserApi.permissions.onAdded.addListener(() => void reconstruct("WAKE", { resetDocuments: true }));
    browserApi.permissions.onRemoved.addListener(() => void reconstruct("WAKE", { resetDocuments: true }));
    browserApi.alarms.onAlarm.addListener((alarm) => {
      if (alarm?.name !== RETENTION_ALARM) return;
      if (suspended) void reconstruct();
      else void enqueueActivity(readActivity).catch(() => enterFault("STORAGE_ERROR"));
    });
    browserApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => void handleTabChanged(tabId, tab, changeInfo));
    const onActivated = browserApi.tabs.onActivated;
    if (typeof onActivated?.addListener === "function") {
      onActivated.addListener(() => {
        tabRevision += 1;
        if (suspended) void reconstruct();
      });
    }
    browserApi.tabs.onRemoved.addListener((tabId) => {
      tabRevision += 1;
      const key = forgetTab(tabId);
      if (suspended) void reconstruct();
      if (coreState.surfaces[key]) dispatch({ kind: "TAB_REMOVED", key, nowMonotonic: monotonic() });
    });
    const onReplaced = browserApi.tabs.onReplaced;
    if (typeof onReplaced?.addListener === "function") {
      onReplaced.addListener((addedTabId, removedTabId) => {
        tabRevision += 1;
        forgetTab(removedTabId);
        forgetTab(addedTabId);
        void reconstruct("WAKE");
      });
    }
  }

  async function start() {
    if (started) return coreState;
    started = true;
    addBaseListeners();
    return reconstruct("WAKE", { reconcilePermissions: true });
  }

  return Object.freeze({
    start,
    reconstruct,
    handleMessage,
    handleTabChanged,
    getState: () => structuredClone(coreState),
    isRequestObserverAttached: () => requestObserver !== null,
    constants: Object.freeze({ SYNTHETIC_CANVAS_ORIGIN, OPTIONAL_ORIGIN, IDENTITY_ORIGIN }),
  });
}
