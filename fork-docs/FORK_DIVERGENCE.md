# Fork divergence and rebase hygiene

This document is the inventory of upstream files modified by the posnic-customization fork. It exists so future rebases can tell deliberate integration seams from accidental upstream churn.

## Scope and method

- Upstream base: posnic release `a59ade053` (the commit `feature/posnic-customization` starts from).
- Inventory command: `git diff --name-status a59ade053..HEAD`, filtered to status `M`.
- Files newly added by the fork (services, controllers, route modules, tests, this document and the other fork docs) are not listed because they do not create upstream rebase conflicts.
- The business-catalog, sku-schemes/internal-identifiers, startup-wizard and purchase-intake slices have landed; append each entry in the same commit that touches the upstream file.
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
- `frontend/modules/purchaseOrders.html` — Add the supplier-line intake panel (typed and paste modes, multi-colour drawer, generation consent checkboxes, review/commit, committed-batch read-only banner) and the compact PO receive overlay.
- `frontend/modules/items.html` — Add the shelf-label source-context and exclusion-notice markup the ordered-basis label injection uses.
- `frontend/modules/quick_items.html` and `frontend/static/script/js/modules/js/quick_items.js` — Bulk/quick item entry shares the intake type engine, the reviewed batch endpoint and the generation consent stack.
- `frontend/static/script/js/modules/js/receiving_add.js` — Purchase-page quick-create autocomplete, shelf-label handoff, PO receive overlay behavior and one-order-one-door gating. The receiving-pricing panel object and `price_updates` wiring are listed under the receiving-pricing slice below.
- `frontend/static/script/js/core/shelf-labels.js` — Injected entries with quantity bases (`ordered`/`received`/`stock`/`custom`), missing-barcode exclusion and in-place consented barcode generation escape.
- `frontend/static/script/js/core/command-palette.js` — Register the purchase-order intake wording and the bulk-add destination in universal search.
- `frontend/static/script/js/jquery.min.js` — Replace the obsolete vendored 3.3.1 copy with the maintained 3.7.1 dependency copy (pinned by `tests/jquery-runtime.test.js`); the shelf-label selection behavior the intake label handoff uses depends on it.
- `frontend/pages_css_js_map.json` — Ship `identifier-settings.js`, `intake_type_engine.js` and `purchase_intake.js` in the built bundle.
- `languages/_english.json` and the shipped language packs — Add the intake, bulk-entry, generation-consent and shelf-label injection wording keys.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the new keys (mechanical output of `scripts/build-wording-catalog.js`).

## Receiving pricing and MRP enforcement

Reviewed price decisions while receiving stock: explicit dirty-row consent, shared margin arithmetic, before-write validation, after-write item price application and receiving quantity/PO guards. Specification: [specs/receiving-pricing.md](specs/receiving-pricing.md) (`RP-###`).

- `api/src/controllers/receivings.controller.js` — Require item write permission whenever a receiving payload contains non-empty `price_updates`, preserve the legacy update response shape while adding top-level `price_results`, re-sync the stored PO mirror even when an edit payload omits `source_po_id`, and re-sync the mirror after legacy mark-received/status transitions while preserving the stored receiving date when that flow reuses the display-shaped payload.
- `api/src/routes/receivings.routes.js` — Wire the receiving-pricing express-validator boundary before create/update controllers.
- `api/src/models/receiving.model.js` — Validate pricing decisions, negative/non-finite quantities, detached purchase-order price rows, malformed, noncanonical or changed purchase-order links, close-short reopen or exact-composition edits that would corrupt cancelled remainder stock, malformed or negative partial-receive quantities, create/edit over-receipt and PO-linked reopening before the receiving write; parse receiving datetimes in the shop timezone rather than server time and return detail dates in the branch timezone; apply reviewed rows through the item price path after the write, return honest `price_results`, infer and return the stored PO link when an edit omits it while preserving PO cost and Kenya inclusive-tax semantics, enforce active-branch isolation, the outstanding ceiling and mirror resync for legacy linked partial-receive events, persist/validate positional purchase-order line identity on keyed receipts, and re-sync the source purchase order after voiding a PO-linked receipt.
- `api/src/utils/date-preference.js` — Add shop-local datetime parsing for POS form input while preserving explicit ISO offsets, with a validated branch-timezone fallback.
- `api/src/models/setting.model.js` — Presence-gate `receiving_default_margin`, `receiving_margin_mode` and `receiving_price_rounding_step` on the branch settings write so explicit blanks survive partial saves and invalid cent-precision steps reject.
- `api/src/helpers/margin-pricing.js` — Share exact margin/markup arithmetic plus upward retail rounding for receiving suggestions: an optional branch-configured cent-precision step, otherwise ₹5 steps for INR and minor-unit steps for other currencies, never below the POS catalog's cent precision.
- `api/src/repositories/item.repository.js` — Centralize the MRP cap in the item write funnel, expose current MRP/variant pricing fields to receiving searches, scope variant-family lookup to undeleted branch-accessible members, and add `applyReceivingPrice` with price-hold enforcement, `Receiving` history and sync nudge.
- `api/src/services/po-receive-bridge.js` — Add the outstanding-by-item calculation used by the before-write over-receiving guard, exclude voided receivings from fulfilment math, count physically received quantities rather than open face quantities, allocate exact keyed duplicate lines before the legacy keyless item pool with narrow fractional-close tolerance, and return a nonterminal zero-received PO from `partial` to `ordered` so the void-and-correct workflow can re-receive; the bridge remains the purchase-intake/receiving seam rather than intake internals.
- `frontend/modules/receivings_write.html` — Add the collapsed opt-in pricing panel and compact margin controls to the receiving form, with item/write ACL ownership; keep the suggestion action's explanatory copy in the standard tooltip rather than a paragraph below the button and place selling before the optional MRP column so the suggestion target is unambiguous, and explain blank-keeps-current behavior in the standard tooltip; simplify the adjacent supplier quick-create tooltip to the direct action “Add new supplier”.
- `frontend/modules/purchaseOrders.html` — Add the mount slot that embeds the same pricing panel in the purchase-order receive overlay.
- `frontend/modules/settings_write.html` — Put receiving price-suggestion defaults in Inventory Settings with exact-control universal-search aliases.
- `frontend/static/script/js/modules/js/receiving_add.js` — Add the explicit reviewed pricing panel, variant-family expansion, branch-default, rounding-step and branch-currency loading, current-table quantity/cost refresh, blank decision fields with current-price reference placeholders, a live `Will be saved` decision badge, dirty-row persistence across rebuilds and `price_updates` save payload; carry positional purchase-order line identity through the receive overlay, display fractional quantities without floating-point noise, hide the open datepicker when its validation message must be readable, and map the legacy mark-received table callback onto the unified purchase list.
- `frontend/static/script/js/modules/js/settings.js` — Load, localize and save receiving price-suggestion margin/mode/rounding defaults on Inventory Settings while preserving the cached rounding step and branch currency used by offline suggestions; block browser-native malformed numeric settings input so it cannot serialize as an explicit blank.
- `frontend/static/style/css/modules/receiving.css` — Style the collapsed pricing panel, numeric inputs and rows the operator changed.
- `frontend/pages_css_js_map.json` — Ship the shared `api/src/helpers/margin-pricing.js` verbatim in the receiving browser bundle (already registered by the purchase-intake slice and verified here).
- `api/scripts/lib/parse-validation.js` and `api/scripts/generate-api-docs.js` — Recover express-validator array bounds and wildcard array/object members as nested request schemas instead of literal `items.*` properties, preserving object wildcard values as `additionalProperties` and reporting validation versus request-body coverage accurately.
- `docs/API.md` and `docs/openapi.json` — Document the `price_updates` request schema on receiving create/update.
- `languages/_english.json`, shipped frontend language packs and server language packs — Add the pricing panel, margin/rounding-defaults and server validation wording keys; keep the stable supplier quick-create wording key for existing branch overrides while correcting its text so it no longer promises “easily”.
- `languages/server/_english.json` — Regenerate the server message catalog with `node tests/tools/i18n-server-text.js --write` after the new validation/write messages.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the receiving-pricing keys and supplier-copy correction (mechanical output of `scripts/build-wording-catalog.js`).

## Commit-hygiene rules going forward

- Put new feature behavior in new services, helpers, route modules, frontend modules and tests. Touch upstream files only at a documented integration seam.
- Every remaining upstream edit must have a one-line justification in this document. If it cannot be justified, extract it or revert it.
- Keep machine translation fills, handwritten corrections and quality-guard reverts in separate commits.
- Do not commit frontend build output. Upstream ignores `frontend/public/*`, tracks no files there, and this fork must match that exactly.
- Review sync in the same commit as any persisted field or write path. Update `api/src/sync/collections.json` with an explicit shared/local decision; do not leave new business data undecided.
- Register new navigable destinations and create actions in universal search in the same change.
- During conflict resolution, prefer reapplying the feature seam to the new upstream shape over copying the old upstream file wholesale. Record any upstream edit that cannot be isolated in the "concerns" section of the handoff.
