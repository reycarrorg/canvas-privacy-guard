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
  let requestObserverAttached = false;
  let started = false;
  let reconstructionVersion = 0;
  let observationGeneration = 0;
  let tabRevision = 0;
  // A tab snapshot has no frame information. Keep delivered pauses in memory
  // across permission refreshes for the lifetime of the affected tab.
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
    if (changesSettings) reconstructionVersion += 1;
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
    const surface = key ? coreState.surfaces[key] : null;
    if (!surface || surface.phase !== "recognized") {
      enterFault("ADAPTER_ERROR");
      return;
    }
    pausedTabs.set(key, assessment);
    const baseline = activityBaseline();
    observationGeneration += 1;
    detachRequestObserver();
    dispatch({
      kind: "FRAME_CLASS_CHANGED",
      surface: { ...surface, assessment },
      nowMonotonic: monotonic(),
    });
    void restoreActivityBaseline(baseline).catch(() => enterFault("STORAGE_ERROR"));
  }

  function detachRequestObserver() {
    if (!requestObserverAttached) return;
    browserApi.webRequest.onBeforeRequest.removeListener(onBeforeRequest);
    requestObserverAttached = false;
  }

  function syncRequestObserver() {
    const shouldAttach = pendingPrivacyActions === 0 && coreState.observationEligible === true;
    if (!shouldAttach) {
      detachRequestObserver();
      return;
    }
    if (!requestObserverAttached) {
      const canvasPattern = enrolledOrigins.length === 1
        ? exactPermissionPattern(enrolledOrigins[0])
        : null;
      if (!canvasPattern) {
        enterFault("ADAPTER_ERROR");
        return;
      }
      browserApi.webRequest.onBeforeRequest.addListener(
        onBeforeRequest,
        { urls: [canvasPattern, exactPermissionPattern(OPTIONAL_ORIGIN)] },
      );
      requestObserverAttached = true;
    }
  }

  function enterFault(kind = "ADAPTER_ERROR") {
    reconstructionVersion += 1;
    observationGeneration += 1;
    detachRequestObserver();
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
    let retained = records;
    for (;;) {
      committedActivity = structuredClone(retained);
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
    try {
      if (generation !== observationGeneration) return;
      const activity = await readActivity();
      if (generation !== observationGeneration || !coreState.observationEligible) return;
      const next = insertRecord(activity, record, now());
      if (generation !== observationGeneration) return;
      const retained = await writeRetainedActivity(next);
      if (generation !== observationGeneration) {
        // A pause or permission change arrived during storage.set. Restore only
        // still-retained pre-write rows before any waiting export reads.
        const restored = await writeRetainedActivity(activity, { removeEmpty: true });
        await commitActivityRetention(restored, { removeEmpty: true });
        return;
      }
      await commitActivityRetention(retained);
    } catch {
      enterFault("STORAGE_ERROR");
    }
  }

  function onBeforeRequest(rawEvent) {
    let redacted = null;
    const generation = observationGeneration;
    try {
      const key = rawEvent && Number.isInteger(rawEvent.tabId) ? `tab:${rawEvent.tabId}` : null;
      const recognizedSurface = key !== null && coreState.surfaces[key]?.phase === "recognized";
      if (
        recognizedSurface &&
        (!Number.isInteger(rawEvent.parentFrameId) || rawEvent.parentFrameId < -1)
      ) {
        suspendSurface(key, "unknown");
        return undefined;
      }
      if (recognizedSurface && rawEvent.parentFrameId >= 0) {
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

  async function reconstruct(kind = "WAKE", { reconcilePermissions = false } = {}) {
    const version = ++reconstructionVersion;
    observationGeneration += 1;
    detachRequestObserver();
    dispatch({ kind, nowMonotonic: monotonic() });
    try {
      const rules = await readProspectiveRules();
      if (version !== reconstructionVersion) return coreState;
      const ruleStateEmpty = Array.isArray(rules) && rules.length === 0;
      const settings = await readSettings();
      if (version !== reconstructionVersion) return coreState;
      await enqueueActivity(readActivity);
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
      const surfaces = tabs.map(currentSurface).filter(Boolean);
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

  function currentSurface(tab) {
    const surface = surfaceFromTab(tab, enrolledOrigins, monotonic());
    if (surface && pausedTabs.has(surface.key)) {
      surface.assessment = pausedTabs.get(surface.key);
    }
    return surface;
  }

  async function handleTabChanged(tabId, tab) {
    try {
      if (!Number.isInteger(tabId) || tab?.id !== tabId) throw new Error("INVALID_TAB_EVENT");
      tabRevision += 1;
      const surface = currentSurface(tab);
      const key = `tab:${String(tabId)}`;
      if (surface) {
        const prior = coreState.surfaces[key];
        if (prior?.phase === "recognized" && prior.assessment !== "not_suspected") {
          surface.assessment = prior.assessment;
        }
        dispatch({ kind: "TAB_COMMITTED", surface, nowMonotonic: monotonic() });
      } else if (coreState.surfaces[key]) {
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
      await callApi(browserApi.storage.local, "remove", ACTIVITY_KEY);
      await callApi(browserApi.alarms, "clear", RETENTION_ALARM);
      const readback = await callApi(browserApi.storage.local, "get", ACTIVITY_KEY);
      const empty = readback?.[ACTIVITY_KEY] === undefined;
      if (empty) {
        deletionRevision += 1;
        committedActivity = [];
      }
      return empty;
    });
    dispatch({ kind: "DELETE_ACTIVITY", readbackEmpty, nowMonotonic: monotonic() });
    return readbackEmpty;
  }

  async function handleMessage(message) {
    if (!message || typeof message !== "object") return { ok: false, code: "INVALID_COMMAND" };
    try {
      if (message.command === "GET_VIEW") {
        if (pendingPrivacyActions > 0) await privacyQueue;
        const activity = await enqueueActivity(readActivity);
        const settings = await readSettings();
        return {
          ok: true,
          view: makeViewModel(
            coreState,
            activity,
            settings.enrolledOrigins[0] || null,
            residualPermissionCount,
          ),
        };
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
      const activity = await enqueueActivity(readActivity);
      const settings = await readSettings();
      return {
        ok: refusal === null,
        ...(refusal === null ? {} : { code: refusal }),
        view: makeViewModel(
          coreState,
          activity,
          settings.enrolledOrigins[0] || null,
          residualPermissionCount,
        ),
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
        pausedTabs.clear();
        detachRequestObserver();
        dispatch({ kind: "SUSPEND", nowMonotonic: monotonic() });
      });
    }
    browserApi.permissions.onAdded.addListener(() => void reconstruct("WAKE"));
    browserApi.permissions.onRemoved.addListener(() => void reconstruct("WAKE"));
    browserApi.alarms.onAlarm.addListener((alarm) => {
      if (alarm?.name !== RETENTION_ALARM) return;
      void enqueueActivity(() => readActivity()).catch(() => enterFault("STORAGE_ERROR"));
    });
    browserApi.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => void handleTabChanged(tabId, tab));
    const onActivated = browserApi.tabs.onActivated;
    if (typeof onActivated?.addListener === "function") {
      onActivated.addListener(() => { tabRevision += 1; });
    }
    browserApi.tabs.onRemoved.addListener((tabId) => {
      tabRevision += 1;
      const key = `tab:${String(tabId)}`;
      pausedTabs.delete(key);
      if (coreState.surfaces[key]) dispatch({ kind: "TAB_REMOVED", key, nowMonotonic: monotonic() });
    });
    const onReplaced = browserApi.tabs.onReplaced;
    if (typeof onReplaced?.addListener === "function") {
      onReplaced.addListener((_addedTabId, removedTabId) => {
        tabRevision += 1;
        pausedTabs.delete(`tab:${String(removedTabId)}`);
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
    isRequestObserverAttached: () => requestObserverAttached,
    constants: Object.freeze({ SYNTHETIC_CANVAS_ORIGIN, OPTIONAL_ORIGIN, IDENTITY_ORIGIN }),
  });
}
