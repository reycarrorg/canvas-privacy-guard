// Copyright © 2026 Rolando Carreon. All rights reserved.

import {
  CANVAS_CLOUD_OPTIONAL_PATTERN,
  exactPermissionPattern,
  exactSupportedCanvasOriginFromPermissionPattern,
  hasExactPermission,
  hostedCanvasTargetFromTab,
  PROTOTYPE_ORIGINS,
  sameCanvasTarget,
  supportedCanvasOriginFromUrl,
} from "../shared/origin.mjs";

const extensionApi = globalThis.browser || globalThis.chrome;
const runtime = extensionApi?.runtime;
let pendingAuditExport = null;
let auditRevision = 0;
let preparedEnrollment = null;
let enrollmentRevision = 0;
let enrollmentBusy = false;
let watchedTabId = null;

export function canvasOriginFromUrl(value) {
  const origin = supportedCanvasOriginFromUrl(value);
  return origin?.endsWith(".instructure.com") ? origin : null;
}

async function readPermissionOrigins(api) {
  const permissions = await api.permissions.getAll();
  if (!Array.isArray(permissions?.origins)) throw new Error("INVALID_PERMISSION_READBACK");
  return permissions.origins;
}

function hostedResidualCount(permissionOrigins, enrolledOrigin) {
  return new Set(permissionOrigins.filter((pattern) => {
    if (pattern === CANVAS_CLOUD_OPTIONAL_PATTERN) return true;
    const origin = exactSupportedCanvasOriginFromPermissionPattern(pattern);
    return (
      origin !== null &&
      origin !== PROTOTYPE_ORIGINS[0] &&
      origin !== enrolledOrigin
    );
  })).size;
}

async function removeWithReadback(api, origin) {
  try {
    await api.permissions.remove({ origins: [exactPermissionPattern(origin)] });
  } catch {
    // The API may fail after applying the change, so authoritative readback decides.
  }
  return !hasExactPermission(origin, await readPermissionOrigins(api));
}

async function readView(runtimeApi) {
  const response = await runtimeApi.sendMessage({ command: "GET_VIEW" });
  if (!response?.ok || !response.view) throw new Error("VIEW_READBACK_FAILED");
  return response;
}

function failedResult(code, view, residualPermissionCount = 0) {
  return { ok: false, code, view, residualPermissionCount };
}

export async function prepareCanvasOriginAccess(api = extensionApi, runtimeApi = runtime) {
  const tabs = await api.tabs.query({ active: true, currentWindow: true });
  const target = tabs?.length === 1 ? hostedCanvasTargetFromTab(tabs[0]) : null;
  if (!target) return null;
  const [{ view }, permissionOrigins] = await Promise.all([readView(runtimeApi), readPermissionOrigins(api)]);
  const currentTabs = await api.tabs.query({ active: true, currentWindow: true });
  if (currentTabs?.length !== 1 || !sameCanvasTarget(target, hostedCanvasTargetFromTab(currentTabs[0]))) {
    return null;
  }
  return Object.freeze({
    target: Object.freeze({ ...target, expectedPriorOrigin: view.enrolledOrigin || null }),
    view,
    alreadyGranted: hasExactPermission(target.origin, permissionOrigins),
  });
}

export async function switchCanvasOriginAccess(prepared, api = extensionApi, runtimeApi = runtime, stillCurrent = () => true) {
  const target = prepared?.target;
  const origin = canvasOriginFromUrl(target?.origin);
  if (!origin || origin !== target.origin || !api?.permissions || !runtimeApi?.sendMessage || !stillCurrent()) {
    return failedResult("ENROLLMENT_TARGET_CHANGED", prepared?.view || null);
  }

  let granted = prepared.alreadyGranted;
  if (!granted) {
    try {
      // Called by the click handler before any await or extension message.
      granted = await api.permissions.request({ origins: [exactPermissionPattern(origin)] });
    } catch {
      granted = false;
    }
  }

  try {
    const { view } = await readView(runtimeApi);
    const prior = view.enrolledOrigin || null;
    const permissionOrigins = await readPermissionOrigins(api);
    const residual = hostedResidualCount(permissionOrigins, prior);
    // A grant may belong to an existing or competing enrollment. Never remove
    // it on an unconfirmed attempt. Report residual access for explicit review.
    if (!granted) return failedResult("PERMISSION_NOT_GRANTED", view, residual);
    if (!hasExactPermission(origin, permissionOrigins)) return failedResult("TARGET_PERMISSION_MISSING", view, residual);
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    const current = tabs?.length === 1 ? hostedCanvasTargetFromTab(tabs[0]) : null;
    if (!stillCurrent() || !sameCanvasTarget(target, current)) {
      return failedResult("ENROLLMENT_TARGET_CHANGED", view, residual);
    }
    if (prior !== target.expectedPriorOrigin) {
      return failedResult("PRIOR_ENROLLMENT_CHANGED", view, residual);
    }

    const committed = await runtimeApi.sendMessage({ command: "ENROLL_ORIGIN", origin, preparedTarget: target });
    const readback = await readPermissionOrigins(api);
    const finalView = committed?.view || view;
    const finalResidual = hostedResidualCount(readback, finalView.enrolledOrigin || null);
    if (committed?.ok && finalView.enrolledOrigin === origin &&
        hasExactPermission(origin, readback) && finalResidual === 0) {
      return { ok: true, view: finalView, residualPermissionCount: 0 };
    }
    return failedResult(committed?.code || "ENROLLMENT_READBACK_FAILED", {
      ...finalView,
      residualPermissionCount: finalResidual,
    }, finalResidual);
  } catch {
    return failedResult("ENROLLMENT_READBACK_FAILED", prepared.view, 1);
  }
}

export async function removeCanvasOriginAccess(api = extensionApi, runtimeApi = runtime) {
  let before;
  try {
    before = await readView(runtimeApi);
  } catch {
    return failedResult("PRIOR_ENROLLMENT_UNVERIFIED", null);
  }
  const priorOrigin = before.view.enrolledOrigin || null;
  let committed;
  try {
    committed = await runtimeApi.sendMessage({ command: "REMOVE_ENROLLMENT" });
  } catch {
    committed = null;
  }
  if (!committed?.ok || committed.view?.enrolledOrigin !== null) {
    return failedResult(committed?.code || "ENROLLMENT_REMOVAL_FAILED", committed?.view || before.view);
  }

  let priorPermissionRemoved = priorOrigin === null;
  let removalReadbackFailed = false;
  if (priorOrigin) {
    try {
      priorPermissionRemoved = await removeWithReadback(api, priorOrigin);
    } catch {
      removalReadbackFailed = true;
    }
  }
  if (!priorPermissionRemoved) {
    try {
      const rollback = await runtimeApi.sendMessage({ command: "ENROLL_ORIGIN", origin: priorOrigin });
      if (rollback?.ok && rollback.view?.enrolledOrigin === priorOrigin) {
        return failedResult(
          removalReadbackFailed ? "PERMISSION_READBACK_FAILED" : "PERMISSION_REMOVAL_FAILED",
          rollback.view,
          removalReadbackFailed ? 1 : 0,
        );
      }
    } catch {
      // Reconciliation below reports any remaining exact grant.
    }
  }

  let reconciled;
  try {
    reconciled = await runtimeApi.sendMessage({ command: "RECONCILE_PERMISSIONS" });
  } catch {
    reconciled = null;
  }
  let permissionOrigins;
  try {
    permissionOrigins = await readPermissionOrigins(api);
  } catch {
    return failedResult("PERMISSION_READBACK_FAILED", reconciled?.view || committed.view, 1);
  }
  const residualPermissionCount = hostedResidualCount(permissionOrigins, null);
  if (reconciled?.ok && reconciled.view?.enrolledOrigin === null && residualPermissionCount === 0) {
    return { ok: true, view: reconciled.view, residualPermissionCount: 0 };
  }
  return failedResult("RESIDUAL_PERMISSION", reconciled?.view || committed.view, residualPermissionCount);
}

function text(id, value) {
  document.getElementById(id).textContent = String(value);
}

function clearAuditPreview() {
  // Cancel outstanding preview and save replies before another local action.
  auditRevision += 1;
  pendingAuditExport = null;
  const preview = document.getElementById("audit-preview");
  const json = document.getElementById("audit-preview-json");
  const save = document.getElementById("save-audit");
  preview.hidden = true;
  json.value = "";
  save.disabled = true;
}

function render(view) {
  clearAuditPreview();
  text("state-code", view.state);
  text("state-title", view.title);
  text("state-detail", view.detail);
  text("traffic-statement", view.trafficStatement);
  text("reason-code", view.reasonCode);
  text("toggle-disabled", view.disableLabel);
  text("enrolled-origin", view.enrolledOrigin || "None");
  text("residual-permission-count", Number.isInteger(view.residualPermissionCount)
    ? view.residualPermissionCount
    : 0);
  text("blocking-rule-count", Number.isInteger(view.blockingRuleCount) ? view.blockingRuleCount : 0);

  const body = document.getElementById("activity-body");
  body.replaceChildren();
  for (const record of view.activity) {
    const row = document.createElement("tr");
    for (const value of [
      record.observedTimeBucket,
      record.eventClass,
      record.pathClass,
      record.destinationClass,
      record.resourceType,
      record.networkAction,
    ]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    body.append(row);
  }
  text(
    "activity-caption",
    view.activity.length === 0
      ? "No local activity records"
      : `${view.activity.length} redacted local record${view.activity.length === 1 ? "" : "s"}`,
  );
}

async function send(command) {
  clearAuditPreview();
  text("action-result", "Working…");
  try {
    const response = await runtime.sendMessage({ command });
    if (!response?.ok) {
      text("action-result", `Action not confirmed: ${response?.code || "UNKNOWN_ERROR"}`);
      if (response?.view) render(response.view);
      return;
    }
    render(response.view);
    text("action-result", "Local action confirmed by readback.");
  } catch {
    text("action-result", "Action not confirmed: ADAPTER_ERROR");
  }
}

function updateEnrollmentButtons() {
  document.getElementById("enroll-origin").disabled = !preparedEnrollment || enrollmentBusy;
  document.getElementById("remove-origin").disabled = enrollmentBusy;
}

async function prepareCurrentCanvasOrigin() {
  const revision = ++enrollmentRevision;
  preparedEnrollment = null;
  updateEnrollmentButtons();
  if (enrollmentBusy) return;
  watchedTabId = null;
  text("enrollment-target", "Checking the active Canvas tab…");
  try {
    const prepared = await prepareCanvasOriginAccess();
    if (revision !== enrollmentRevision) return;
    if (!prepared) {
      text("enrollment-target", "Open a supported institution Canvas tab to grant access.");
      return;
    }
    preparedEnrollment = prepared;
    watchedTabId = prepared.target.tabId;
    text("enrollment-target", `Exact site: ${prepared.target.origin}`);
    updateEnrollmentButtons();
  } catch {
    if (revision === enrollmentRevision) {
      text("enrollment-target", "Could not verify the active Canvas tab or existing access.");
    }
  }
}

async function enrollCurrentCanvasOrigin() {
  if (!preparedEnrollment || enrollmentBusy) return;
  const prepared = preparedEnrollment;
  const revision = enrollmentRevision;
  preparedEnrollment = null;
  enrollmentBusy = true;
  updateEnrollmentButtons();
  clearAuditPreview();
  text("action-result", "Waiting for exact-origin access…");
  try {
    const result = await switchCanvasOriginAccess(
      prepared, extensionApi, runtime, () => revision === enrollmentRevision,
    );
    if (result.view) render(result.view);
    if (!result.ok) {
      const residual = result.residualPermissionCount > 0
        ? " Exact access may remain. Review the extension’s site permissions."
        : "";
      text("action-result", `Enrollment not confirmed: ${result.code}.${residual}`);
      return;
    }
    text("action-result", `Exact-origin access granted and read back for ${prepared.target.origin}.`);
  } finally {
    enrollmentBusy = false;
    void prepareCurrentCanvasOrigin();
  }
}

async function removeCanvasOrigin() {
  if (enrollmentBusy) return;
  enrollmentBusy = true;
  void prepareCurrentCanvasOrigin();
  clearAuditPreview();
  text("action-result", "Removing exact-origin access…");
  try {
    const result = await removeCanvasOriginAccess();
    if (!result.ok) {
      if (result.view) render(result.view);
      const residual = result.residualPermissionCount > 0
        ? ` ${result.residualPermissionCount} residual or unverified exact permission remains.`
        : " Previous enrollment was preserved.";
      text("action-result", `Enrollment removal not confirmed: ${result.code}.${residual}`);
      return;
    }
    render(result.view);
    text("action-result", "Canvas-origin enrollment and exact permission were removed.");
  } catch {
    text("action-result", "Canvas-origin access may not be fully removed; use browser extension settings to revoke site access.");
  } finally {
    enrollmentBusy = false;
    void prepareCurrentCanvasOrigin();
  }
}

async function previewAuditLog() {
  clearAuditPreview();
  const revision = auditRevision;
  text("action-result", "Preparing exact local audit export for review…");
  try {
    const response = await runtime.sendMessage({ command: "GET_AUDIT_EXPORT" });
    if (revision !== auditRevision) return;
    if (!response?.ok || !response?.exportData) {
      text("action-result", `Export failed safely: ${response?.code || "UNKNOWN_ERROR"}`);
      return;
    }
    pendingAuditExport = Object.freeze({
      json: `${JSON.stringify(response.exportData, null, 2)}\n`,
      filename: `canvas-privacy-guard-audit-${response.exportData.generatedAtBucket.replace(/[:]/g, "-")}.json`,
      recordCount: response.exportData.recordCount,
    });
    document.getElementById("audit-preview-json").value = pendingAuditExport.json;
    document.getElementById("audit-preview").hidden = false;
    document.getElementById("save-audit").disabled = false;
    text("action-result", "Review the exact JSON below, then choose Save reviewed audit JSON.");
  } catch {
    if (revision !== auditRevision) return;
    clearAuditPreview();
    text("action-result", "Export preview failed: ADAPTER_ERROR");
  }
}

// saveReviewedAuditLog is async: at save time it re-issues GET_AUDIT_EXPORT and
// compares the fresh canonical JSON to the exact previewed payload string.
// If they differ (adapter-side activity, lifecycle, or retention revision changed)
// the stale pending payload is consumed and cleared, the download is refused, and
// the user is required to preview again. If they match, the Blob is built from the
// exact preview string (byte-identical to what was reviewed). One-shot consumption
// occurs on every save attempt regardless of outcome.
async function saveReviewedAuditLog() {
  if (!pendingAuditExport) {
    text("action-result", "Nothing was saved: preview the current audit export first.");
    return;
  }
  // One-shot: capture and immediately consume the pending payload so it cannot be reused.
  const payload = pendingAuditExport;
  clearAuditPreview();
  const revision = auditRevision;

  // Adapter-side freshness check: re-issue GET_AUDIT_EXPORT and compare canonical JSON.
  let freshJson;
  try {
    const fresh = await runtime.sendMessage({ command: "GET_AUDIT_EXPORT" });
    if (revision !== auditRevision) return;
    if (!fresh?.ok || !fresh?.exportData) {
      text("action-result", `Export validation failed: ${fresh?.code || "UNKNOWN_ERROR"}. Preview again before saving.`);
      return;
    }
    freshJson = `${JSON.stringify(fresh.exportData, null, 2)}\n`;
  } catch {
    if (revision !== auditRevision) return;
    text("action-result", "Export validation failed: ADAPTER_ERROR. Preview again before saving.");
    return;
  }

  // If the adapter-side state has changed the payload since preview, refuse the download.
  if (freshJson !== payload.json) {
    text("action-result", "Audit data changed since preview. Preview again to review the current export before saving.");
    return;
  }

  // Payload is fresh and byte-identical to what was reviewed. Proceed with download.
  // The object URL is managed in try/finally so revocation is guaranteed even if
  // anchor.click() throws.
  let url = null;
  try {
    const blob = new Blob([payload.json], { type: "application/json" });
    url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = payload.filename;
    anchor.click();
    // Truthful wording: we can only confirm that a download was requested,
    // not that the user accepted it or that the file was written to disk.
    text(
      "action-result",
      `Download of ${payload.recordCount} reviewed local record${payload.recordCount === 1 ? "" : "s"} requested. Save location depends on your browser settings.`,
    );
  } catch {
    text("action-result", "Reviewed export was not saved: LOCAL_SAVE_ERROR");
  } finally {
    // Deferred revocation: safe cleanup after the browser has processed the
    // click event and queued the download. Guaranteed exactly once.
    if (url !== null) setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

if (typeof document !== "undefined") {
  document.getElementById("toggle-disabled").addEventListener("click", () => send("TOGGLE_DISABLED"));
  document.getElementById("delete-activity").addEventListener("click", () => send("DELETE_ACTIVITY"));
  document.getElementById("export-audit").addEventListener("click", previewAuditLog);
  document.getElementById("save-audit").addEventListener("click", saveReviewedAuditLog);
  document.getElementById("enroll-origin").addEventListener("click", enrollCurrentCanvasOrigin);
  document.getElementById("remove-origin").addEventListener("click", removeCanvasOrigin);
  const refreshEnrollment = () => void prepareCurrentCanvasOrigin();
  extensionApi?.tabs?.onActivated?.addListener(refreshEnrollment);
  extensionApi?.tabs?.onReplaced?.addListener(refreshEnrollment);
  extensionApi?.tabs?.onRemoved?.addListener((tabId) => {
    if (watchedTabId === null || tabId === watchedTabId) refreshEnrollment();
  });
  extensionApi?.tabs?.onUpdated?.addListener((tabId, change) => {
    if ((watchedTabId === null || tabId === watchedTabId) && (change?.url || change?.status)) {
      refreshEnrollment();
    }
  });
  void send("GET_VIEW");
  refreshEnrollment();
}
