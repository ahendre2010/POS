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

| ID       | Requirement                                                                        | Status     | Verification                                                                                            |
| -------- | ---------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| `SW-001` | Five-step guided first-run setup without exposing internal `register_*` contract   | `verified` | `tests/setup-wizard.test.js`, `api/tests/install-wizard.integration.cjs`                                |
| `SW-002` | Safe step navigation, early-submit prevention, and `beforeunload` protection       | `verified` | `tests/setup-wizard.test.js`                                                                            |
| `SW-003` | Country/state/currency dropdowns with race-safe state loading                      | `verified` | `tests/setup-wizard.test.js`                                                                            |
| `SW-004` | Idempotent `setup_id` replay without re-disclosing one-time recovery codes         | `verified` | `api/tests/install-wizard.integration.cjs`                                                              |
| `SW-005` | Resumable partial install after post-account seeding/scheme failure                | `verified` | `api/tests/install-wizard-resume.integration.cjs`, `tests/setup-wizard.test.js`                         |
| `SW-006` | Catalog seeding, business SKU schemes, optional receipt layout, and tolerant GSTIN | `verified` | `api/tests/install-wizard.integration.cjs`, `tests/setup-wizard.test.js`                                |
| `SW-007` | Narrow pre-setup endpoints and loopback-only credential bootstrap                  | `verified` | `tests/public-routes.test.js`, `api/tests/unit/controllers/install.controller.test.js`                  |
| `SW-008` | Concurrent first-run install lease (`install_state`)                               | `verified` | `api/tests/install-lock.integration.cjs`                                                                |
| `SW-009` | CSRF token reflection on wizard write requests                                     | `verified` | `tests/setup-wizard.test.js`                                                                            |
| `SW-010` | Locale handoff prefills the existing post-login setup assistant                    | `verified` | `tests/setup-wizard.test.js`, `api/tests/install-wizard.integration.cjs`, browser end-to-end validation |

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

- **Status:** `verified`
- **Requirement:** If installation is interrupted after user creation, or catalog seeding or SKU scheme configuration fails, retrying resumes cleanly without duplicating accounts or catalog rows, including after a browser refresh.
- **Acceptance criteria:**
  - Backend detects `users > 0` with a pending setup marker and resumes post-install steps on retry.
  - A user created before any branch is treated as incomplete setup debris and the install restarts exactly once.
  - Browser refresh after a partial install shows the resumable wizard instead of the generic "already set up" state.
- **Verification:** `api/tests/install-wizard-resume.integration.cjs`, `tests/setup-wizard.test.js`

### `SW-006`: Catalog seeding, business SKU schemes, optional receipt layout, and tolerant GSTIN

- **Status:** `verified`
- **Requirement:** The wizard applies selected business subcategories, configures the business default SKU scheme plus optional overrides, writes optional receipt layout (`thermal`/`a4`, header, footer), and accepts optional GSTIN without blocking setup on malformed GSTIN.
- **Acceptance criteria:**
  - Invalid SKU templates block setup with HTTP 400.
  - Malformed optional GSTIN is dropped non-blockingly and surfaced via `gstinNote`.
  - Receipt step offers **Skip** and leaves branch defaults untouched when omitted.
- **Verification:** `api/tests/install-wizard.integration.cjs`, `tests/setup-wizard.test.js`

### `SW-007`: Narrow pre-setup endpoints and loopback-only credential bootstrap

- **Status:** `verified`
- **Requirement:** Pre-setup status exposes only `{ users, needsSetup }`, and `GET /api/install/bootstrap-credentials` serves install credentials only to direct local loopback peers before setup completes.
- **Acceptance criteria:**
  - Proxied requests (`X-Forwarded-For`) and completed-setup requests are refused; an interrupted pending setup may still bootstrap locally so the operator can finish.
  - Non-loopback peers are refused strictly, including IPv6 unique-local addresses.
- **Verification:** `tests/public-routes.test.js`, `api/tests/unit/controllers/install.controller.test.js`

### `SW-008`: Concurrent first-run install lease (`install_state`)

- **Status:** `verified`
- **Requirement:** Concurrent first-run installs serialize via an atomic `install_state` lease (`install-lock`) spanning install, catalog application and ledger completion; a second concurrent installer is rejected with `install-in-progress`, and stale leases are reclaimed safely.
- **Acceptance criteria:**
  - Second concurrent install returns `install-in-progress`.
  - Stale lease older than 15 minutes can be reclaimed, and release is conditional on the owning attempt token.
- **Verification:** `api/tests/install-lock.integration.cjs`

### `SW-009`: CSRF token reflection on wizard write requests

- **Status:** `verified`
- **Requirement:** Wizard write requests reflect the `X-CSRF-TOKEN` header into `X-XSRF-TOKEN` just like the main application, retrying once when the server rotates it.
- **Acceptance criteria:**
  - `POST /api/install/wizard` carries the reflected CSRF token when issued by the server.
  - A `CSRF_TOKEN_MISMATCH` carrying a fresh token is retried once with that token; the stable `setup_id` makes the retry safe.
- **Verification:** `tests/setup-wizard.test.js`

### `SW-010`: Locale handoff prefills the existing post-login setup assistant

- **Status:** `verified`
- **Requirement:** A shop that completes the first-run wizard in a browser sees the existing post-login setup assistant prefilled with the locale choices already made during setup, without editing that upstream assistant. The branch remains authoritative; the browser handoff is only a same-origin progressive enhancement for the first sign-in.
- **Acceptance criteria:**
  - The wizard must not read or collect the browser-reported timezone. A client-supplied timezone is ignored and the initial branch timezone remains the existing fixed Indian default, written as `Asia/Kolkata` so the application reference list can represent it.
  - Successful fresh, resumed, and replayed wizard responses include a non-secret `locale` object read from the created branch: country, country id, state, currency display text, currency symbol, timezone, client/server date formats, and date-format label.
  - On success the setup page writes only those non-secret locale values to the existing localStorage keys consumed by the post-login assistant. When the branch uses the legacy `Asia/Calcutta` spelling, the browser handoff writes the equivalent reference-list spelling `Asia/Kolkata` without changing the branch. Passwords, install credentials, setup ids, recovery codes, and catalog/SKU/receipt choices are never written to localStorage for this handoff.
  - The upstream post-login assistant files are not modified for this handoff; if their storage contract changes upstream, the handoff degrades to the existing unprefilled behavior rather than blocking setup or login.
  - Catalog-selected business type, stock preference, feature recommendations, and sample-data behavior are explicitly unchanged by this requirement.
- **Verification:** `tests/setup-wizard.test.js`, `api/tests/install-wizard.integration.cjs`, `api/tests/install-wizard-resume.integration.cjs`, plus browser end-to-end validation of fresh setup, assistant prefill, ignored client timezones, the Calcutta/Kolkata alias handoff, and localStorage exclusions

## 3. Non-goals

- The wizard does **not** run after setup is complete (post-setup reseeding and SKU editing belong in Inventory Settings).
- The wizard does **not** read or collect the browser's timezone.
- The wizard does **not** silently install demo/sample packs (`register_demo` is forced to `false`).
- The wizard does **not** persist passwords or install credentials in browser storage.
- The wizard does **not** re-display recovery codes on replay or resume.

## 4. Open questions

None. The IPv6 ULA overreach, install-lock ownership gap and browser-refresh resume dead end are closed on this branch.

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

Validation errors render before the step fields so the message is visible on the step that owns it. `setup_id` is generated once per tab and stored in `sessionStorage` as `posnic_setup_id`. Static wizard markup uses the standalone pre-login translation pass with English fallback. After success, the browser writes only non-secret branch locale fields to the localStorage keys the existing post-login assistant already reads, translating only the legacy `Asia/Calcutta` spelling to the equivalent reference-list `Asia/Kolkata`, then login links to `login.html?username=<username>`.

### 5.2 HTTP contracts

- `GET /api/install/status` (unauthenticated): returns `{ users, needsSetup }`.
- `GET /api/install/catalog` (unauthenticated): returns static `businessCatalog.listVerticals()`.
- `GET /api/install/bootstrap-credentials` (while setup is open, checks `req.socket.remoteAddress`, rejects `X-Forwarded-For`, completed setup, or missing env creds -> 503): returns `{ key, secret }`. Direct loopback only; IPv6 private ranges are not loopback.
- `POST /api/install/wizard` (protected by install key/secret middleware): accepts only `{ setup_id, key, secret, shop, admin, businessCategories, skuSchemeDefault, skuSchemeOverrides, printDesign }`; a client-supplied `shop.timezone` is ignored and the fixed Indian default is written in the reference-list spelling `Asia/Kolkata`. Legacy install controls such as `force`, database credentials, password hashes and caller-chosen licenses are discarded and the license is minted server-side. Validates `setup_id` (8-128 chars), non-empty catalog-known `businessCategories`, optional `printDesign`, optional `gstin` (<=32 chars), and SKU templates via `validateTemplate`, then delegates mapped fields to `validateInstallation`.

### 5.3 Server execution order

`InstallWizardService.processWizard` executes sequentially:

1. Replay lookup in `setup_submissions` by `setup_id` (returns `replayed: true`, `recoveryCodes: null`).
2. Pending ledger marker inserted for a fresh attempt (`state: 'pending'`) with the server-minted license for that attempt.
3. Finished-shop refusal (`users > 0` with completion ledger or without pending state -> 403 `setup-complete`).
4. Resume detection (`users > 0` plus a pending submission for the first branch's license -> reuse that branch, replace the owner identity/password, increment `authVersion` to revoke pre-resume sessions, and skip account creation). If the interruption happened before branch creation, the never-usable pre-shop user is removed and the install restarts instead of dead-ending.
5. The wizard holds the `install_state` lease for the whole attempt. Fresh `InstallService.processInstallation` uses that caller-owned lease; the legacy `/install/add` path acquires the same lease itself.
6. `businessCatalog.applyCatalog` (failure -> `catalog-seed-failed`, no ledger).
7. `skuSchemes.configureBusinessSchemes` + sets `inventory_internal_identifiers.enabled = true`, `generate_sku = true` and `generate_barcode = true` - a shop that chose scheme-owned internal identifiers gets the whole printable chain by default; either half can still be switched off deliberately in settings (failure -> `sku-scheme-setup-failed`, no ledger).
8. Receipt print fields written to branch when supplied (`printDesign: null` on Skip leaves install defaults untouched).
9. Optional GSTIN normalized; well-formed 15-char Indian GSTIN written to `branch_gstin_number`, malformed produces `gstinNote`.
10. Successful responses include a non-secret `locale` object read from the created branch for the browser handoff.
11. Completion ledger written to `setup_submissions` **without recovery codes**, then pending rows cleared.

### 5.4 Data written and sync classification

- Existing lanes: `users`, `branches`, taxes/defaults, `categories`, `variants`, `item_types`, `sku_schemes`. Wizard branch writes advance `updated_date`, the checkpoint field the existing branch lane already uses.
- Installation-local (`local` in `api/src/sync/collections.json`): `setup_submissions`, `install_state`.

### 5.5 Error behavior

- Validation failure: HTTP 400 with field errors and `data.readable`.
- Bad/missing credentials: HTTP 401 (reveals credential inputs).
- Completed setup: HTTP 403.
- Catalog/SKU failure: HTTP 400 telling operator shop was not lost and to retry.
- Network failure: browser keeps fields intact.

### 5.6 Known limitations

- The locale handoff is same-browser, same-origin progressive enhancement. A different browser or origin still opens the assistant without prefill, with branch/server data remaining authoritative.
- Physical/browser end-to-end behavior has been manually validated for this branch, but only the JSDOM and API contracts are continuously automated.

### 5.7 Tests

- `tests/setup-wizard.test.js` — shipped markup in JSDOM, payload shape, dropdowns, validation, scheme editor, hidden-submit guard, unload warning.
- `api/tests/install-wizard.integration.cjs` — first-run orchestration against in-memory MongoDB.
- `api/tests/install-wizard-resume.integration.cjs` — backend resume after partial install.
- `api/tests/install-lock.integration.cjs` — install lease behavior.
- `tests/public-routes.test.js` — narrow unauthenticated route allowlist.
