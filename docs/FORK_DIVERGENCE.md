# Fork divergence and rebase hygiene

This document is the inventory of upstream files modified by the posnic-customization fork. It exists so future rebases can tell deliberate integration seams from accidental upstream churn.

## Scope and method

- Upstream base: posnic release `a59ade053` (the commit `feature/posnic-customization` starts from).
- Inventory command: `git diff --name-status a59ade053..HEAD`, filtered to status `M`.
- Files newly added by the fork (services, controllers, route modules, tests, this document and the other fork docs) are not listed because they do not create upstream rebase conflicts.
- The business-catalog, sku-schemes/internal-identifiers, startup-wizard and purchase-intake slices have landed; later port PRs append their own entries here in the same commit that touches the upstream file.
- `frontend/public` is ignored upstream and has zero tracked files on this branch, matching upstream exactly; no hashed build artifact is part of the divergence.

A one-line reason is intentionally terse. It answers "why does the fork need to touch this upstream file?", not the whole design; feature documentation and tests carry the detail.

## Business catalog, item types and catalog seeding

Data-only retail taxonomy, additive catalog seeding and branch item types owned by Inventory Settings. Specification: [specs/business-catalog.md](specs/business-catalog.md) (`BC-###`).

- `api/src/routes/index.js` — Mount the isolated `setup.routes.js` router at `/setup` for the catalog menu, seeding and item-type endpoints; the sku-schemes slice's isolated SKU/identifier router mounts at `/items` before the legacy parameterised item routes.
- `api/src/sync/collections.json` — Classify `item_types` as a `branch` lane.
- `frontend/modules/settings_write.html` — Add the Business catalog tab (seed tree, seeding action, branch item-type list with usage counts) to Inventory Settings; never a Features-card control.
- `frontend/static/script/js/modules/js/item-settings-report.js` — Render the catalog tree, post additive seed selections, and drive the usage-guarded item-type delete UI.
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

## Purchase intake and supplier-line review

Reviewed supplier-line intake on the purchase-order page: typed/pasted/scanned rows, non-writing preview with a review token, idempotent commit writing catalog items plus exactly one purchase order and no stock. Specification: [specs/purchase-intake.md](specs/purchase-intake.md) (`PI-###`).

- `api/src/controllers/purchase-orders.controller.js` — Add the intake preview/commit endpoints behind the dual receiving-write plus item-write permission gate.
- `api/src/controllers/items.controller.js` — Add the reviewed item intake batch endpoint delegating to the catalog batch service.
- `api/src/repositories/purchase-order.repository.js` — Carry `intake_batch_id`/line `intake_row_key` identity for idempotent commit reuse, preserve row keys across received-quantity recomputation, and soft-delete through the recycle_bin lane because purchase orders synchronize.
- `api/src/repositories/item.repository.js` — Enforce the numeric sanity funnel every item write passes through, persist intake batch/row identity and provenance only when the batch service explicitly supplies them, suppress the item-creation stock log for intake rows (stock belongs to receiving), and honor `suppressCreateIdentifierPolicy` so the batch stays the generation authority for its rows.
- `api/src/models/item.model.js` — Persist `intake_batch_id`/`intake_row_key` on items.
- `api/src/routes/purchase-orders.routes.js` — Register the intake routes before the parameterised `/:id` order route.
- `api/src/routes/items.routes.js` — Register `POST /intake-batches` before the parameterised item route.
- `api/src/sync/collections.json` — Reclassify `purchase_orders` from upstream `undecided` to the `branch` lane: an intake order is shared business data.
- `api/src/utils/branch-access.js` — Mark validation refusals operational so the client reads the precise reason instead of an opaque HTTP 500.
- `frontend/modules/purchaseOrders.html` — Add the supplier-line intake panel (typed and paste modes, multi-colour drawer, generation consent checkboxes, review/commit, committed-batch read-only banner) and the compact PO receive margin field.
- `frontend/modules/items.html` — Add the shelf-label source-context and exclusion-notice markup the ordered-basis label injection uses.
- `frontend/modules/quick_items.html` and `frontend/static/script/js/modules/js/quick_items.js` — Bulk/quick item entry shares the intake type engine, the reviewed batch endpoint and the generation consent stack.
- `frontend/static/script/js/modules/js/receiving_add.js` — Purchase-page quick-create autocomplete, shelf-label handoff, PO receive overlay behavior and one-order-one-door gating. The receiving-pricing panel object and `price_updates` wiring are listed under the receiving-pricing slice below.
- `frontend/static/script/js/core/shelf-labels.js` — Injected entries with quantity bases (`ordered`/`received`/`stock`/`custom`), missing-barcode exclusion and in-place consented barcode generation escape.
- `frontend/static/script/js/core/command-palette.js` — Register the purchase-order intake wording and the bulk-add destination in universal search.
- `frontend/static/script/js/jquery.min.js` — Replace the obsolete vendored 3.3.1 copy with the maintained 3.7.1 dependency copy (pinned by `tests/jquery-runtime.test.js`); the shelf-label selection behavior the intake label handoff uses depends on it.
- `frontend/pages_css_js_map.json` — Ship `identifier-settings.js`, `intake_type_engine.js`, `purchase_intake.js` and the shared margin-pricing helper in the built bundle.
- `languages/_english.json` and the shipped language packs — Add the intake, bulk-entry, generation-consent and shelf-label injection wording keys.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the new keys (mechanical output of `scripts/build-wording-catalog.js`).

## Receiving pricing and MRP enforcement

Reviewed price decisions while receiving stock: explicit dirty-row consent, shared margin arithmetic, before-write validation, after-write item price application and receiving quantity/PO guards. Specification: [specs/receiving-pricing.md](specs/receiving-pricing.md) (`RP-###`).

- `api/src/controllers/receivings.controller.js` — Require item write permission whenever a receiving payload contains non-empty `price_updates`.
- `api/src/models/receiving.model.js` — Validate pricing decisions, negative/non-finite quantities, detached purchase-order price rows and over-receipt before the receiving write; apply reviewed rows through the item price path after the write and return honest `price_results`.
- `api/src/models/setting.model.js` — Presence-gate `receiving_default_margin` and `receiving_margin_mode` on the branch settings write so explicit blanks survive partial saves.
- `api/src/repositories/item.repository.js` — Centralize the MRP cap in the item write funnel, expose current MRP/variant pricing fields to receiving searches, and add `applyReceivingPrice` with price-hold enforcement, `Receiving` history and sync nudge.
- `api/src/services/po-receive-bridge.js` — Add the outstanding-by-item calculation used by the before-write over-receiving guard; the bridge remains the purchase-intake/receiving seam rather than intake internals.
- `frontend/modules/receivings_write.html` — Add the collapsed opt-in pricing panel and compact margin controls to the receiving form.
- `frontend/static/script/js/modules/js/receiving_add.js` — Add the explicit reviewed pricing panel, variant-family expansion, dirty-row persistence across rebuilds and `price_updates` save payload.
- `frontend/static/script/js/modules/js/settings.js` — Load, localize and save receiving price-suggestion defaults on Inventory Settings.
- `frontend/static/style/css/modules/receiving.css` — Style the collapsed pricing panel, numeric inputs and rows the operator changed.
- `frontend/pages_css_js_map.json` — Ship the shared `api/src/helpers/margin-pricing.js` verbatim in the receiving browser bundle (already registered by the purchase-intake slice and verified here).
- `languages/_english.json`, shipped frontend language packs and server language packs — Add the pricing panel, margin-defaults and server validation wording keys.
- `languages/server/_english.json` — Regenerate the server message catalog with `node tests/tools/i18n-server-text.js --write` after the new validation/write messages.

## Bulk item intake grid and internal identifiers

Spreadsheet-like catalog-only item creation: the reviewed batch endpoint, internal identifier policy, generation consent, retry-safe batch identity and the legacy row-at-a-time fallback. Specification: [specs/bulk-item-add.md](specs/bulk-item-add.md) (`BA-###`). Most of this surface (the grid, the shared engine, the batch service and the consent stack) already reached this branch inside the purchase-intake slice because the fork couples them; this slice wires what was still missing and documents the module.

- `api/src/routes/sku-schemes.routes.js` — Already carries `GET`/`PUT /internalIdentifierSettings` in this port: the sku-schemes slice placed every fixed `/items` path in this small router, mounted at `/items` immediately before the legacy item router so the parameterised `/:id` route can never claim them. The fork instead registers the pair inside the hot upstream `items.routes.js`; the port placement is deliberate and pinned by `api/tests/item-intake-route.cjs`. Verified in this slice, not re-ported.
- `api/src/services/internal-identifier-settings.js` — Resolve the fork's open permission question: writes check `branch.write` rather than the nonstandard `setting.write` key, so delegated matrix-only administrators can manage the policy (`BA-008`).
- `api/src/services/item-intake-batches.js` — Pass `suppressCreateIdentifierPolicy` for batch rows: in this port the ordinary item-create path generates consented identifiers (sku-schemes slice), and a reviewed batch is its own generation authority, so the create-time policy must not second-guess an opted-out row.
- `api/tests/item-intake-batches.integration.cjs` — Encode the port semantics where they diverge from the fork's: scheme-rendered batch SKUs (zero-padded sequence, never the bare numeric fallback when a scheme can render) and honest `operator` provenance on ordinary creates rather than absent provenance.
- `tests/bulk-item-intake.test.js` — Port the grid contract test (the one bulk-add artifact still missing after the earlier slices), updating its file-header references to this branch's specification and server test and correcting the validation-rejection batch-identity expectation to the documented contract: batch payloads, consent defaults, mirror behavior, failure retention, legacy fallback, brand/size datalist merging, price carry-forward and paste suppression (`BA-001`..`BA-011`).
- `frontend/static/script/js/modules/js/quick_items.js` — `BA-006` port correction: row-level validation rejection retains the batch id until the batch completes or is explicitly cleared, matching the specification. The fork rotated the id after an all-rejected validation answer even though nothing needed resume protection; retention is still safe there and is required for mixed row-level rejection.
- `frontend/modules/quick_items.html` and `frontend/static/script/js/modules/js/intake_type_engine.js` — Already byte-identical to the fork's round-7 state via the purchase-intake slice; verified in this slice rather than re-ported. No upstream duplication exists to prefer: upstream has no intake batch endpoint, no intake type engine and no internal identifier policy, so the fork's layer is the whole feature on top of the newer upstream quick-item grid.
- `frontend/static/script/js/core/command-palette.js` — Mark `#/bulkitems` as a create surface even though its route does not end in `/new`, so operator wording such as “bulk add items” reaches the existing grid without submitting it and restricted users do not see the action.
- `languages/_english.json`, shipped frontend language packs and `api/src/catalogs/wording-core.json` — Add the remaining dynamic bulk-grid wording keys (`Fewer columns`, row-not-written, named missing category, no response, and unsaved-rows-cleared) and fill every shipped pack; mechanical catalog output regenerated with `node scripts/build-wording-catalog.js`.

## HSN/SAC directory and GST rate suggestions

Offline HSN/SAC reference search, conservative GST rate suggestions, item-form lookup/apply consent, and receiving threshold hints. Specification: [specs/hsn-gst.md](specs/hsn-gst.md) (`HSN-###`).

- `api/src/routes/index.js` — Mount the isolated HSN router at `/hsn` alongside the other feature routers.
- `api/src/repositories/item.repository.js` — Include `hsncode` in the item/receiving read projections the item editor and receiving pricing panel consume, without changing item write authority.
- `frontend/modules/items_write.html` — Add the legacy editor's HSN suggestion panel beside the tax selector.
- `frontend/static/script/js/modules/js/items.js` — Legacy editor HSN server typeahead, suggestion chips, rate-suggestion rendering, stale-response protection, validation and explicit-only apply.
- `frontend/static/script/js/modules/js/items-v2-details.js` — Reapply the same seam to upstream's newer default item editor: tenant-local HSN search datalist/chips, sale-value-aware rate suggestion, source/caveat display and explicit-only apply. This replaces the old partial `items/getJSONhsncode` lookup for that form rather than copying the reference fork blindly.
- `frontend/static/script/js/modules/js/receiving_add.js` — Carry item HSN into reviewed pricing rows and show the non-blocking GST threshold-crossing hint (`RP-008` completes here).
- `docs/API.md` and `docs/openapi.json` — Regenerated API reference for the two isolated HSN endpoints; diff is limited to the HSN group and endpoint counts.
- `languages/_english.json`, shipped frontend language packs and `api/src/catalogs/wording-core.json` — Add/fill the HSN lookup, threshold, caveat, uncovered-rate and explicit-apply wording keys; catalog output regenerated mechanically.

## Sale-completion receipt truthfulness

Receipt corrections; the customer receipt tells the truth about payment, never leaks the unset-header sentinel, always carries the sale's line items, and completion printing never closes the flow. Specification: [specs/receipt-print.md](specs/receipt-print.md) (`RCP-###`).

- `frontend/static/script/js/core/tender-receipt.js` — Render the completion-screen preview from the completed sale instead of the reset cart, and never print the `default` header/footer sentinel.
- `frontend/static/script/js/core/receipt-designer.js` — Print a truthful payment status (server status first, tendered/pending figures as fallback), never print any payment status before the sale exists, and settle the print surface whether or not `afterprint` ever fires inside the sandboxed frame so later print clicks are never swallowed.
- `frontend/static/script/js/modules/js/sales_view.js` — Apply the same truthfulness in the legacy template path and pass print options through `printSale` to the designer print.
- `frontend/static/script/js/modules/js/sales.js` — Pass `preserveWorkspace` from the completion panel's Print receipt, Thermal and A4 actions so printing never closes the completion flow.
- `frontend/modules/sales_write.html` — Rename the completion preview card to `Sale print preview` (customer receipts never carry the internal-report phrasing `SALE SUMMARY`).
- `languages/_english.json` — Drop the now unreferenced `lang_sale_summary_2` key; no receipt keys are added because upstream already carries every payment-status wording key.
- `api/src/catalogs/wording-core.json` and `api/src/catalogs/document-wording.json` — Regenerated mechanically by `scripts/build-wording-catalog.js`; the document catalog now carries the payment-status keys the print path resolves.

## Sale business-date invariant

Upstream issue #19, ported here as issue #38: sale wall-clock input must be interpreted once in the selling branch timezone, independently of the server timezone. Specification: [specs/sale-business-date.md](specs/sale-business-date.md) (`SBD-###`).

- `api/src/helpers/sale-business-date.js` — Own parsing of sale wall-clock input and exact-instant input once at the sale write boundary.
- `api/src/services/sale.service.js` — Replace server-timezone-dependent native Date parsing in the shared sale write path with the branch-aware sale business-date parser. Deliberately minimal so the correction is upstreamable as a bugfix.
- `api/tests/unit/helpers/sale-business-date.test.js` — Timezone-invariant parsing coverage, run under multiple server `TZ` values.
- `api/tests/unit/services/sale.service.test.js` — Add regression coverage for Add, Edit/payment round-trip, exact-instant input and restaurant settlement clock behavior.
- `api/tests/business-return.integration.cjs` — Assert returns do not move the original sale business date.

## Commit-hygiene rules going forward

- Put new feature behavior in new services, helpers, route modules, frontend modules and tests. Touch upstream files only at a documented integration seam.
- Every remaining upstream edit must have a one-line justification in this document. If it cannot be justified, extract it or revert it.
- Keep machine translation fills, handwritten corrections and quality-guard reverts in separate commits.
- Do not commit frontend build output. Upstream ignores `frontend/public/*`, tracks no files there, and this fork must match that exactly.
- Review sync in the same commit as any persisted field or write path. Update `api/src/sync/collections.json` with an explicit shared/local decision; do not leave new business data undecided.
- Register new navigable destinations and create actions in universal search in the same change.
- During conflict resolution, prefer reapplying the feature seam to the new upstream shape over copying the old upstream file wholesale. Record any upstream edit that cannot be isolated in the "concerns" section of the handoff.
