# First-run setup wizard specification

- **Requirement prefix:** `SW-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `frontend/setup.html`
  - `frontend/static/script/js/setup-wizard.js`
  - `api/src/routes/install.routes.js`
  - `api/src/controllers/install.controller.js`
  - `api/src/middleware/install.validation.js`
  - `api/src/services/install-wizard.service.js`
  - `api/src/services/install.service.js`
  - `api/src/repositories/install.repository.js`

## 1. Purpose and problem statement

A new self-hosted or desktop installation must not open on a blank login screen with no shop, owner account, catalog, or receipt defaults. The wizard is the first-run-only guided flow that creates one shop in a single reviewed submit by orchestrating the existing install machinery plus catalog seeding, SKU scheme configuration, optional receipt layout, and optional GSTIN capture.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                        | Status        | Verification                                                                              |
| -------- | ---------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------- |
| `SW-001` | Five-step guided first-run setup without exposing internal `register_*` contract   | `verified`    | `tests/setup-wizard.test.js`, `api/tests/install-wizard.integration.cjs`                  |
| `SW-002` | Safe step navigation, early-submit prevention, and `beforeunload` protection       | `verified`    | `tests/setup-wizard.test.js`                                                              |
| `SW-003` | Country/state/currency dropdowns with race-safe state loading                      | `verified`    | `tests/setup-wizard.test.js`                                                              |
| `SW-004` | Idempotent `setup_id` replay without re-disclosing one-time recovery codes         | `verified`    | `api/tests/install-wizard.integration.cjs`                                                |
| `SW-005` | Resumable partial install after post-account seeding/scheme failure                | `implemented` | `api/tests/install-wizard-resume.integration.cjs` (browser refresh UX gap open; see §5.6) |
| `SW-006` | Catalog seeding, business SKU schemes, optional receipt layout, and tolerant GSTIN | `verified`    | `api/tests/install-wizard.integration.cjs`, `tests/setup-wizard.test.js`                  |
| `SW-007` | Narrow pre-setup endpoints and loopback-only credential bootstrap                  | `implemented` | `tests/public-routes.test.js` (IPv6 ULA overreach open; see §5.6)                         |
| `SW-008` | Concurrent first-run install lease (`install_state`)                               | `implemented` | `api/tests/install-lock.integration.cjs` (lock release lacks ownership token; see §5.6)   |
| `SW-009` | CSRF token reflection on wizard write requests                                     | `verified`    | Commit `b2413fb9`, `tests/setup-wizard.test.js`                                           |

---

### `SW-001`: Five-step guided first-run setup without exposing internal `register_*` contract

- **Status:** `verified`
- **Requirement:** First-run users complete setup through five plain-language steps (Shop, Account, What do you sell, Receipt layout, Finish) mapped server-side onto the legacy install contract with `register_demo: false`.
- **Acceptance criteria:**
  - Login page links to `setup.html` only when `GET /api/install/status` reports `needsSetup: true`.
  - `POST /api/install/wizard` maps wizard fields onto `validateInstallation` / `InstallService.processInstallation` and forces `register_demo: false`.
- **Verification:** `tests/setup-wizard.test.js`, `api/tests/install-wizard.integration.cjs`

### `SW-002`: Safe step navigation, early-submit prevention, and `beforeunload` protection

- **Status:** `verified`
- **Requirement:** Pressing Enter or triggering implicit form submission before step 5 never submits setup early, and unsaved input warns on navigation without persisting secrets to browser storage.
- **Acceptance criteria:**
  - Submit handler refuses unless `step === maxStep`; steps 1-3 revalidate before posting.
  - Any input arms `beforeunload`; passwords and install secrets are never stored in `localStorage`/`sessionStorage`.
- **Verification:** `tests/setup-wizard.test.js`

### `SW-003`: Country/state/currency dropdowns with race-safe state loading

- **Status:** `verified`
- **Requirement:** Country, state, and currency use real selects where changing country clears stale states, ignores out-of-order state responses, and auto-selects currency without overwriting a later manual choice.
- **Acceptance criteria:**
  - Older state fetch responses cannot overwrite a newer country selection.
  - Manual currency choice survives subsequent validation/navigation.
- **Verification:** `tests/setup-wizard.test.js`

### `SW-004`: Idempotent `setup_id` replay without re-disclosing one-time recovery codes

- **Status:** `verified`
- **Requirement:** Retrying a completed setup with the same `setup_id` returns the original result (`replayed: true`) with `recoveryCodes: null`, while any new `setup_id` after completion is refused with HTTP 403 (`setup-complete`).
- **Acceptance criteria:**
  - `setup_submissions` stores the completion ledger without recovery codes.
  - Replays return `replayed: true`, `recoveryCodes: null`, and an explanatory `recoveryNote`.
  - Completed installations refuse new `setup_id` requests with HTTP 403.
- **Verification:** `api/tests/install-wizard.integration.cjs`

### `SW-005`: Resumable partial install after post-account seeding/scheme failure

- **Status:** `implemented`
- **Requirement:** If catalog seeding or SKU scheme configuration fails after user creation, retrying resumes cleanly without duplicating accounts or catalog rows, including after a browser refresh.
- **Acceptance criteria:**
  - Backend detects `users > 0` with no completion ledger and resumes post-install steps on retry.
  - Browser refresh after a partial install still guides the operator to resume rather than stranding them on "already set up". _(Not yet met: `needsSetup` returns `false`; see §5.6.)_
- **Verification:** `api/tests/install-wizard-resume.integration.cjs` (backend verified; browser refresh UX open)

### `SW-006`: Catalog seeding, business SKU schemes, optional receipt layout, and tolerant GSTIN

- **Status:** `verified`
- **Requirement:** The wizard applies selected business subcategories, configures the business default SKU scheme plus optional overrides, writes optional receipt layout (`thermal`/`a4`, header, footer), and accepts optional GSTIN without blocking setup on malformed GSTIN.
- **Acceptance criteria:**
  - Invalid SKU templates block setup with HTTP 400.
  - Malformed optional GSTIN is dropped non-blockingly and surfaced via `gstinNote`.
  - Receipt step offers **Skip** and leaves branch defaults untouched when omitted.
- **Verification:** `api/tests/install-wizard.integration.cjs`, `tests/setup-wizard.test.js`

### `SW-007`: Narrow pre-setup endpoints and loopback-only credential bootstrap

- **Status:** `implemented`
- **Requirement:** Pre-setup status exposes only `{ users, needsSetup }`, and `GET /api/install/bootstrap-credentials` serves install credentials only to direct local loopback peers before setup completes.
- **Acceptance criteria:**
  - Proxied requests (`X-Forwarded-For`) and post-setup requests (`users > 0`) are refused.
  - Non-loopback peers are refused strictly. _(Not yet met: IPv6 `fc00::/7` ULA range is currently accepted as loopback; see §5.6.)_
- **Verification:** `tests/public-routes.test.js` (IPv6 ULA hardening open)

### `SW-008`: Concurrent first-run install lease (`install_state`)

- **Status:** `implemented`
- **Requirement:** Concurrent first-run installs serialize via an atomic `install_state` lease (`install-lock`), rejecting a second concurrent installer with `install-in-progress` and reclaiming stale leases safely.
- **Acceptance criteria:**
  - Second concurrent install returns `install-in-progress`.
  - Stale lease older than 15 minutes can be reclaimed without an older installer deleting the new owner's lock. _(Not yet met: `releaseInstallLock()` deletes by constant `_id` without an ownership token; see §5.6.)_
- **Verification:** `api/tests/install-lock.integration.cjs` (ownership-token release open)

### `SW-009`: CSRF token reflection on wizard write requests

- **Status:** `verified`
- **Requirement:** Wizard write requests reflect the `X-CSRF-TOKEN` header into `X-XSRF-TOKEN` just like the main application.
- **Acceptance criteria:**
  - `POST /api/install/wizard` carries the reflected CSRF token when issued by the server.
- **Verification:** Commit `b2413fb9`, `tests/setup-wizard.test.js`

## 3. Non-goals

- The wizard does **not** run after setup is complete (post-setup reseeding and SKU editing belong in Inventory Settings).
- The wizard does **not** silently install demo/sample packs (`register_demo` is forced to `false`).
- The wizard does **not** persist passwords or install credentials in browser storage.
- The wizard does **not** re-display recovery codes on replay or resume.

## 4. Open questions

1. **IPv6 ULA loopback fix (`SW-007`):** Remove `fc00::/7` from the loopback check in `install.controller.js` so only true loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) passes.
2. **Install-lock ownership token (`SW-008`):** Add a per-attempt owner token to `install_state` and make `releaseInstallLock()` delete conditionally on `{ _id: 'install-lock', owner }`.
3. **Browser refresh resume UX (`SW-005`):** Decide whether `GET /api/install/status` should expose a non-sensitive boolean or whether `setup.html` should offer a resume state when `users > 0` without a completion ledger.

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch._

### 5.1 UX flow

`frontend/setup.html` + `frontend/static/script/js/setup-wizard.js` implement five steps:

1. **Your shop** — shop name, address, phone, country, state, currency, optional GSTIN.
2. **Your account** — first/last name, username, email, password, confirmation.
3. **What do you sell?** — business SKU pattern (seeded from `business-catalog.json` `defaultSkuScheme`: `{type}-{brand}-{colour}-{size}-{seq:3}`), optional subcategory overrides, and expandable catalog tree (subcategory checkboxes are the real payload; vertical checkboxes are bulk toggles).
4. **Receipt layout** — optional paper width (`thermal` -> `print_type: 'standard'`, `a4` -> `print_type: 'a4'`), header (`header_print`, max 500), footer (`footer_print`, max 500), with **Skip**.
5. **Finish** — review summary plus install key/secret fields when loopback bootstrap was unavailable.

`setup_id` is generated once per tab and stored in `sessionStorage` as `posnic_setup_id`. After success, login links to `login.html?username=<username>`.

### 5.2 HTTP contracts

- `GET /api/install/status` (unauthenticated): returns `{ users, needsSetup }`.
- `GET /api/install/catalog` (unauthenticated): returns static `businessCatalog.listVerticals()`.
- `GET /api/install/bootstrap-credentials` (pre-setup, checks `req.socket.remoteAddress`, rejects `X-Forwarded-For`, `users > 0`, or missing env creds -> 503): returns `{ key, secret }`.
- `POST /api/install/wizard` (protected by install key/secret middleware): accepts `{ setup_id, key, secret, shop, admin, businessCategories, skuSchemeDefault, skuSchemeOverrides, printDesign }`. Validates `setup_id` (8-128 chars), non-empty `businessCategories`, optional `printDesign`, optional `gstin` (<=32 chars), and SKU templates via `validateTemplate`, then delegates mapped fields to `validateInstallation`.

### 5.3 Server execution order

`InstallWizardService.processWizard` executes sequentially:

1. Replay lookup in `setup_submissions` by `setup_id` (returns `replayed: true`, `recoveryCodes: null`).
2. Finished-shop refusal (`users > 0` and any completion ledger -> 403 `setup-complete`).
3. Resume detection (`users > 0` and no ledger -> reuse first branch, skip account creation).
4. Fresh `InstallService.processInstallation` (acquires `install_state` lock, creates license/branch/users/defaults).
5. `businessCatalog.applyCatalog` (failure -> `catalog-seed-failed`, no ledger).
6. `skuSchemes.configureBusinessSchemes` + sets `inventory_internal_identifiers.enabled = true`, `generate_sku = true` and `generate_barcode = true` - a shop that chose scheme-owned internal identifiers gets the whole printable chain by default; either half can still be switched off deliberately in settings (failure -> `sku-scheme-setup-failed`, no ledger).
7. Receipt print fields written to branch.
8. Optional GSTIN normalized; well-formed 15-char Indian GSTIN written to `branch_gstin_number`, malformed produces `gstinNote`.
9. Completion ledger written to `setup_submissions` **without recovery codes**.

### 5.4 Data written and sync classification

- Existing lanes: `users`, `branches`, taxes/defaults, `categories`, `variants`, `item_types`, `sku_schemes`.
- Installation-local (`local` in `api/src/sync/collections.json`): `setup_submissions`, `install_state`.

### 5.5 Error behavior

- Validation failure: HTTP 400 with field errors and `data.readable`.
- Bad/missing credentials: HTTP 401 (reveals credential inputs).
- Completed setup: HTTP 403.
- Catalog/SKU failure: HTTP 400 telling operator shop was not lost and to retry.
- Network failure: browser keeps fields intact.

### 5.6 Known limitations

- `GET /api/install/bootstrap-credentials` currently treats IPv6 `fc00::/7` as loopback (`SW-007`).
- `releaseInstallLock()` deletes `install_state` by constant `_id` without an ownership token (`SW-008`).
- Refreshing the browser after a partial install shows the generic "already set up" state because `needsSetup` is `false` even though the backend supports resume (`SW-005`).
- Physical/desktop browser behavior beyond the JSDOM harness is not claimed by unit/DOM tests.

### 5.7 Tests

- `tests/setup-wizard.test.js` — shipped markup in JSDOM, payload shape, dropdowns, validation, scheme editor, hidden-submit guard, unload warning.
- `api/tests/install-wizard.integration.cjs` — first-run orchestration against in-memory MongoDB.
- `api/tests/install-wizard-resume.integration.cjs` — backend resume after partial install.
- `api/tests/install-lock.integration.cjs` — install lease behavior.
- `tests/public-routes.test.js` — narrow unauthenticated route allowlist.
