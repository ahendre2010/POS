# Fork divergence and rebase hygiene

This document is the inventory of upstream files modified by the posnic-customization fork. It exists so future rebases can tell deliberate integration seams from accidental upstream churn.

## Scope and method

- Upstream base: posnic release `a59ade053` (the commit `feature/posnic-customization` starts from).
- Inventory command: `git diff --name-status a59ade053..HEAD`, filtered to status `M`.
- Files newly added by the fork (services, controllers, route modules, tests, this document and the other fork docs) are not listed because they do not create upstream rebase conflicts.
- The business-catalog, sku-schemes/internal-identifiers and startup-wizard slices have landed; later port PRs append their own entries here in the same commit that touches the upstream file.
- `frontend/public` is ignored upstream and has zero tracked files on this branch, matching upstream exactly; no hashed build artifact is part of the divergence.

A one-line reason is intentionally terse. It answers "why does the fork need to touch this upstream file?", not the whole design; feature documentation and tests carry the detail.

## Business catalog, item types and catalog seeding

Data-only retail taxonomy, additive catalog seeding and branch item types owned by Inventory Settings. Specification: [specs/business-catalog.md](specs/business-catalog.md) (`BC-###`).

- `api/src/routes/index.js` — Mount the isolated `setup.routes.js` router at `/setup` and the isolated SKU/identifier router at `/items` before the legacy parameterised item routes.
- `api/src/sync/collections.json` — Classify `item_types` and `sku_schemes` as `branch` lanes (the scheme collection is classified now because item-type deletion deactivates overrides; its owning engine arrives with the sku-schemes port).
- `frontend/modules/settings_write.html` — Add the Business catalog tab (seed tree, seeding action, branch item-type list with usage counts) to Inventory Settings; never a Features-card control.
- `frontend/static/script/js/modules/js/item-settings-report.js` — Render the catalog tree, post additive seed selections, invalidate the intake type cache after seeding/deletion, and drive the usage-guarded item-type delete UI.
- `frontend/pages_css_js_map.json` — Register `catalog-tree.css` in the built asset bundle.
- `languages/_english.json` and the shipped language packs — Add the catalog seeding, tree-badge and item-type-delete wording keys.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the new keys (mechanical output of `scripts/build-wording-catalog.js`).

## SKU schemes and internal identifiers

Business-default SKU templates, explicit overrides, installation-local sequence lanes, opt-in generation on ordinary item creation, and operator-invoked legacy repair. Specification: [specs/sku-schemes.md](specs/sku-schemes.md) (`SKU-###`).

- `api/src/constants/runtime.constants.js` — Advance the API schema marker to include migrations 005-007.
- `api/src/db/migrations/index.js` — Register the slice's 005-007 migrations without reusing upstream migration numbers.
- `api/src/models/item.model.js` — Persist whether item identifiers were operator-supplied or internally generated.
- `api/src/models/setting.model.js` — Preserve the synchronized internal-identifier consent policy only when a settings write carries it.
- `api/src/repositories/item.repository.js` — Apply blank-only, nonblocking identifier generation inside the ordinary item-create write funnel while preserving typed values and legacy fallback behavior.
- `api/src/sync/collections.json` — Explain why `sku_scheme_counters` is intentionally installation-local; `sku_schemes` already uses the branch lane introduced by the catalog slice.
- `api/src/utils/item-barcodes.js` — Make the license-scoped identifier write lock re-entrant within one composed item-create generation write while independent writes still queue.
- `api/src/helpers/sales-search-fields.js` — Include the structured item brand in the existing name-search lane so compressed SKUs remain findable by the brand an operator types.
- `api/tests/fixtures/item-barcode-validation.cjs` — Extend the existing item barcode/repository fixture with end-to-end consent, typed-identifier, blank-collapse and compression coverage.
- `tests/sales-search-preferences.test.js` — Keep the exact default sales-search field expectation honest when brand joins the existing name lane.
- `tests/universal-search.test.js` — Cover discovery and fresh-shop hiding of the new settings controls through the existing command-palette test.
- `docs/ITEM_BARCODES.md` — Document the internal identifier consent contract, provenance, synchronization and collision limits.
- `docs/API.md` and `docs/openapi.json` — Carry only this slice's isolated SKU/identifier endpoint reference additions; catalog endpoints remain the catalog slice's own documentation debt rather than leakage here.
- `frontend/modules/settings_write.html` — Add Inventory Settings sections/tabs for item identifiers, repair review and SKU scheme management; never a Features-card control.
- `frontend/static/script/js/modules/js/item-settings-report.js` — Add settings behavior for consent persistence, live blank/compression examples, business-default and subcategory/item-type override management, and explicit repair.
- `frontend/static/script/js/core/command-palette.js` — Index eligible settings action buttons and reveal nested Inventory Settings tabs so the new identifier/SKU controls are discoverable at their exact controls.
- `languages/_english.json`, shipped frontend language packs and server language packs — Add the SKU scheme, consent, repair and validation wording keys.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the new keys (mechanical output of `scripts/build-wording-catalog.js`).


## First-run setup wizard

Self-hosted first run: status discovery, idempotent wizard submission, catalog seeding, business-level SKU scheme setup and loopback-only bootstrap handling. Specification: [specs/startup-wizard.md](specs/startup-wizard.md) (`SW-###`).

- `api/src/controllers/install.controller.js` — Add pre-setup status/catalog/bootstrap endpoints and orchestrate the idempotent first-run wizard install.
- `api/src/middleware/install.validation.js` — Map wizard-shaped shop/admin input onto the existing install contract and validate wizard-only fields (setup id, categories, SKU templates, print design, GSTIN shape).
- `api/src/repositories/install.repository.js` — Add user counting, first-branch lookup, the setup_submissions idempotency ledger and the atomic install_state lease.
- `api/src/routes/install.routes.js` — Expose the bounded pre-setup status/catalog/bootstrap routes and the protected wizard POST.
- `api/src/services/install.service.js` — Serialize concurrent first-run installs through the install_state lease and tolerate absent optional country/state values instead of throwing while normalizing installation input.
- `frontend/login.html` — Offer setup.html only when install/status says no user exists, and prefill the wizard-created username.
- `frontend/modals/feature_intro.html` and `frontend/static/script/js/modules/js/settings.js` — Make sample data in the first-run welcome a strict opt-in: nothing preselected, and close/skip/install paths install nothing unless chosen.
- `frontend/pages_html_map.json` and `frontend/pages_css_js_map.json` — Register setup.html and its script/style bundle in the frontend build maps.
- `api/src/sync/collections.json` — Classify `setup_submissions` and `install_state` as installation-local bookkeeping.
- `tests/public-routes.test.js` — Document and allowlist the three intentionally unauthenticated pre-setup install routes.
- `languages/_english.json` and the shipped language packs — Add the wizard wording keys.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the new keys (mechanical output of `scripts/build-wording-catalog.js`).

## Commit-hygiene rules going forward

- Put new feature behavior in new services, helpers, route modules, frontend modules and tests. Touch upstream files only at a documented integration seam.
- Every remaining upstream edit must have a one-line justification in this document. If it cannot be justified, extract it or revert it.
- Keep machine translation fills, handwritten corrections and quality-guard reverts in separate commits.
- Do not commit frontend build output. Upstream ignores `frontend/public/*`, tracks no files there, and this fork must match that exactly.
- Review sync in the same commit as any persisted field or write path. Update `api/src/sync/collections.json` with an explicit shared/local decision; do not leave new business data undecided.
- Register new navigable destinations and create actions in universal search in the same change.
- During conflict resolution, prefer reapplying the feature seam to the new upstream shape over copying the old upstream file wholesale. Record any upstream edit that cannot be isolated in the "concerns" section of the handoff.
