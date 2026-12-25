# Issue #7 Evidence Boundaries & Preview Readiness Note

Status: **Research preview; observation-only (`ALLOW`); no release or enforcement authority**

## 1. Pinned Baselines & Distinct Verification Contexts

- **Canonical `main` baseline:** `ce4631ca14d0daee692862f57a2b797c45ac32b6` (*Surface current development status, issues, and pull requests in README*), descending from `968e8fb10209a7e9c91965716b7ab56f3a37e8bf`.
- **Distinct synthetic `#6` scratch verification (not merged into `main`):** An independent scratch branch (`test/issue6-observation-boundary` off `ce4631ca14d0daee692862f57a2b797c45ac32b6`) passed **52/52** Node synthetic tests (`node --test tests/gate2/*.test.mjs`), confirming the same `start()`/wakeup race behavior already addressed in the separate dirty local `968e8fb` checkout (`54/54` local tests). Neither local dirty work nor scratch branches alter canonical `main`.

## 2. Confirmed Synthetic Evidence vs. Real-Browser / Physical Gates

| Area | Confirmed Synthetic Evidence (`FakeBrowser` / Isolated Fixture) | Remaining Real-Browser / Physical Gate |
| --- | --- | --- |
| **Permission grant & revoke** | Single exact `*.instructure.com` origin enrollment, `alpha` → `beta` switch with prior-grant revocation, rollback/residual-count reporting, and `permissions.remove` fail-closed to `NO_PERMISSION`. | Supervised non-headless interactive `chrome.permissions.request` / `remove` UI prompt (headless Edge timed out on interactive prompt). |
| **Lifecycle & wake/restart** | Same-origin `stylesheet` + `optional.test.invalid` `beacon` observation (`ALLOW`, query canaries stripped), `/quizzes/*` and delivered `sub_frame` (`parentFrameId: 0`) suspension to `ASSESSMENT_SAFE`, `tabs.onRemoved` teardown to `IDLE`, and `onSuspend` + cold-wake reconstruction. | Real Firefox (`162.0`) temporary unsigned addon + `.test.invalid` HTTPS routing (requires `web-ext` or WebDriver BiDi addon-install driver) and physical/device lifecycle testing. |
| **Unpermitted-origin non-delivery** | When an unpermitted separate origin (`external-frame.example.invalid`) is not in `host_permissions` and not delivered to `webRequest`, listener filters remain scoped to `["https://canvas.test.invalid/*", "https://optional.test.invalid/*"]` and state stays `ALLOW`-only with zero leaked rows. | Real-browser external-subframe discovery remains intentionally unexercised under exact two-host permissions without content scripts or `webNavigation` (see [Gate 2 Synthetic Evidence](GATE_2_SYNTHETIC_EVIDENCE.md)). |

## 3. Traffic & Release Authority Boundary

- Every lifecycle state and classifier output emits `networkAction: "ALLOW"`; active optional blocking rules remain **0**.
- No release authority, browser-store packaging, extension installation, or live Canvas / school-account testing is authorized by synthetic or preview evidence (see [ADR 0002](../adr/0002-enforcement-authorization-boundary.md) and [ADR 0003](../adr/0003-authenticated-origin-access.md)).

## 4. Reproducible Source-Only Verification & Package Inventory

Run from a clean checkout without installing or operating an extension:

```text
python tests/check_markdown_links.py
python tests/validate_contracts.py
python tests/check_gate2_policy.py
node --test tests/gate2/*.test.mjs
node tests/gate2/synthetic-harness.mjs
```

Source-only offline package inventory & manifest parity (inspecting [Chromium manifest](../../extension/manifest.chromium.json) and [Firefox manifest](../../extension/manifest.firefox.json) together with `extension/background/<target>.mjs`, `extension/shared/*.mjs`, and `extension/ui/*` into a temporary ZIP):

- Both targets declare exact `permissions: ["activeTab", "alarms", "storage", "webRequest"]`, `host_permissions: ["https://canvas.test.invalid/*", "https://optional.test.invalid/*"]`, `optional_host_permissions: ["https://*.instructure.com/*"]`, `incognito: "not_allowed"`, and `background.type: "module"` (14 extension files per target, excluding tests and docs).
