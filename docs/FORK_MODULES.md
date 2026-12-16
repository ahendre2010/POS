# Fork module registry

Standing registry for the posnic-customization fork. Update the module section in the same commit that changes the module; do not let this file become a separate history lesson. Requirement tracking and spec-first workflow rules live in [SPEC_WORKFLOW.md](SPEC_WORKFLOW.md) and [specs/](specs/).

Modules land one per port pull request. This registry currently covers the business-catalog, sku-schemes/internal-identifiers, startup-wizard, purchase-intake, receiving-pricing, bulk-item-add and HSN/GST slices; later port PRs append their own sections in the same format.

## How to read the grades

- **A** - narrow responsibility, explicit inputs, easy to test, consistent with upstream conventions.
- **B** - mostly cohesive; limited hidden coupling or size is justified by the surrounding codebase.
- **C** - useful boundaries but too many responsibilities, important hidden coupling, or awkward test seams.
- **D** - god-object or unsafe coupling that should be split before further feature growth.

Grades are architecture grades, not a judgment of product value. A module can be well tested and still earn C because it owns too much.

**Sync classification legend.** `branch` and `global` refer to lanes in `api/src/sync/collections.json`; `local` means explicitly installation-local; `static` means shipped reference data; `existing lane` means the fork writes new fields into a collection that already synchronized. The public checkout does not contain the private Gateway or sync-agent sources, so POS-side classification is verified locally but end-to-end delivery through those components is not proven here.

## 1. Business catalog, item types and catalog seeding

- **Architecture grade: C** - the service has one clear job and accepts an injectable database in key paths, but it bypasses repository/domain write paths for three collections, keeps static data in a hidden module cache, seeds non-transactionally, and its name-based idempotency does not survive multi-installation convergence.
- **Purpose:** provide retail verticals, subcategories, variant axes, item types, default HSN/tax hints and at most one vertical-level SKU pattern suggestion for inventory setup.
- **Files owned:**
  - specification: [specs/business-catalog.md](specs/business-catalog.md) (`BC-###`)
  - `api/src/services/business-catalog.js`
  - `api/src/data/business-catalog.json`
  - `api/src/data/gst-rate-table.json` (data-only curated rate reference the taxonomy's `gstRule` hints resolve against)
  - `api/src/controllers/setup.controller.js`
  - `api/src/routes/setup.routes.js`
  - seeding and item-type UI in `frontend/static/script/js/modules/js/item-settings-report.js` and `frontend/modules/settings_write.html`
  - `frontend/static/style/css/modules/catalog-tree.css`
- **Data written and sync classification:**
  - `categories` (`existing branch lane`): exact-name additive seed rows.
  - `variants` (`existing branch lane`): shared Colour/Size masters and values.
  - `item_types` (`branch`): type records with variant fields, HSN and GST rule metadata.
- **Settings introduced:** Inventory Settings -> Business catalog seeding tree and branch item-type list. No independent feature switch; applying a selected subcategory is the operator action.
- **Permissions and routes:** authenticated `GET /api/setup/catalog` and `GET /api/setup/item-types`; `POST /api/setup/seed-catalog` and `DELETE /api/setup/item-types/:id` require branch write.
- **External dependencies:** static committed JSON and MongoDB. The taxonomy itself has no live external dependency.
- **Upstream files touched:** `api/src/routes/index.js` (router mount), `api/src/sync/collections.json` (the `item_types` lane decision), inventory settings markup/script, `frontend/pages_css_js_map.json` (stylesheet registration), wording catalog and language packs.
- **Test coverage pointers:** `api/tests/business-catalog.integration.cjs`, `tests/catalog-seeding-settings.test.js`, `tests/setup-item-types-attributes.test.js`, `tests/item-type-delete.test.js`.
- **Known limitations / maintenance notes:**
  - Seeding is additive and case-insensitive by name; renamed operator records are deliberately respected.
  - Seeding is not transactional, though `GET /api/setup/catalog` checks branch-wide type presence and reports `newTypesAvailable`/`newTypeCount` so partial or version-expanded seeds remain selectable for additive completion.
  - Name-based idempotency is local to one database view. Two independently offline installations can seed the same catalog rows and synchronize duplicates; the authority/convergence model must be fixed before treating offline reseeding as complete.
  - Shared type names/codes across verticals rely on exact-name reuse; audit collisions before editing the taxonomy.
  - The JSON taxonomy is large reference data. Keep it data-only and review upstream translation/search implications whenever it changes.
  - `GET /api/setup/item-types` presents the catalog default SKU pattern virtually for every type; it is read-only reference and writes nothing.

## 2. SKU schemes and internal identifiers

- **Architecture grade: C** - template rendering, installation-local sequence persistence and stable identity are separate focused modules, but the scheme service still orchestrates seeding, tenant reads, generation, permission checks and route handlers; ordinary item creation is integrated at the large legacy item repository seam.
- **Purpose:** one branch business-default SKU template such as `{type}-{brand}-{colour}-{size}-{seq:3}` with explicit item-type or subcategory overrides, installation-local sequence lanes, collision burn-and-retry, blank-attribute collapse, adaptive generation-time compression toward 16-character scanning guidance, explicit branch consent for internal SKU/barcode generation on item create, and operator-invoked repair of legacy numeric identifiers.
- **Files owned:**
  - specification: [specs/sku-schemes.md](specs/sku-schemes.md) (`SKU-###`)
  - `api/src/services/sku-schemes.js`
  - `api/src/services/sku-template.js`
  - `api/src/services/sku-sequence-lanes.js`
  - `api/src/services/sku-scheme-identity.js`
  - `api/src/services/internal-identifiers.js`
  - `api/src/services/internal-identifier-settings.js`
  - `api/src/services/identifier-repair.js`
  - `api/src/routes/sku-schemes.routes.js`
  - `api/src/db/migrations/sku-scheme-backstops.js` (`005`)
  - `api/src/db/migrations/sku-scheme-business-default.js` (`006`)
  - `api/src/db/migrations/identifier-generation-repair.js` (`007`)
  - SKU/identifier UI portions of `frontend/static/script/js/modules/js/item-settings-report.js` and `frontend/modules/settings_write.html`
- **Data written and sync classification:**
  - `sku_schemes` (`branch`): one nullable-target business default plus explicit item-type/subcategory override templates. New rows use deterministic logical-target ids so independent offline creations converge as one document.
  - `sku_scheme_counters` (`local`): per-installation sequence lanes keyed by scheme and branch. Never replay or last-write-merge these counters.
  - `item_types` (`branch`) are read for type/subcategory resolution; migration 006 removes obsolete embedded scheme hints.
  - `items` (`existing branch lane`) receive generated SKU/barcode values and `identifier_provenance` through the ordinary item write funnel.
  - `branches` (`existing lane`) carry the synchronized `inventory_internal_identifiers` consent policy.
- **Settings introduced:** Inventory Settings -> Item identifiers (`enabled`, `generate_sku`, `generate_barcode`; all default off) and Inventory Settings -> SKU schemes (business-default editing plus explicit override management). Neither is a Features-card control.
- **Permissions and routes:** `GET /api/items/skuSchemes` requires item read; scheme writes require branch write; `POST /api/items/generate-sku`, `/generate-barcodes`, and `/repair-legacy-skus` require item write. `GET /api/items/internalIdentifierSettings` requires item read and `PUT` requires branch write. The isolated router mounts before the legacy parameterised `/items/:id` route.
- **External dependencies:** MongoDB and Node crypto only. No external service or package.
- **Upstream files touched:** routes/migration indexes, item model/repository, setting model, item barcode utility, setup controller seam, sync collection manifest, item settings UI wording catalog and language packs.
- **Test coverage pointers:** `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-schemes-route.cjs`, `api/tests/sku-scheme-migration.integration.cjs`, `api/tests/sku-scheme-business-default-migration.integration.cjs`, `api/tests/internal-identifier-settings.integration.cjs`, `api/tests/identifier-repair.integration.cjs`, `api/tests/unit/services/sku-template.test.js`, `api/tests/fixtures/item-barcode-validation.cjs`, `tests/catalog-seeding-settings.test.js`, `tests/setup-item-types-attributes.test.js`.
- **Known limitations / maintenance notes:**
  - Offline installations can independently hand out colliding identifiers before convergence; local lanes remove systematic counter clobbering, not the distributed race. Collision burn-and-retry plus health-scan visibility remains the design.
  - Generation failure during ordinary item creation is deliberately nonblocking so consent never prevents stocking a product; operator-invoked repair is the corrective path.
  - Item type inference for ordinary item names is a convenience, not restructuring: explicit `item_type` wins and unknown names simply render without a type fragment.
  - Migration 005 creates best-effort unique indexes; inspect index build failures before assuming the database backstop exists.
  - Unknown template tokens are rejected at save time; custom attributes beyond `brand`, `colour`, and `size` are not supported.

## 3. First-run install wizard and install lock

- **Architecture grade: C** - the wizard service is cohesive and the browser page is a focused five-step form, but orchestration spans install mapping, legacy install service, catalog seeding, print design, GSTIN tolerance and recovery ledger; credential, lock and refresh-resume invariants are subtle and currently fragile.
- **Purpose:** replace a blank first run with one local setup flow: shop profile, owner account, business categories, business-level SKU scheme configuration, optional print design and optional GSTIN; make double-submit/retry safe.
- **Files owned:**
  - specification: [specs/startup-wizard.md](specs/startup-wizard.md) (`SW-###`)
  - `api/src/services/install-wizard.service.js`
  - `api/src/repositories/install.repository.js` fork additions
  - `api/src/middleware/install.validation.js` fork additions
  - fork parts of `api/src/controllers/install.controller.js`, `api/src/routes/install.routes.js`, `api/src/services/install.service.js`
  - `frontend/setup.html`, `frontend/static/script/js/setup-wizard.js`, `frontend/login.html` fork link/bootstrap behavior
  - `scripts` entries in `frontend/pages_html_map.json` and `frontend/pages_css_js_map.json`
- **Data written and sync classification:**
  - Existing install collections (`users`, `branches`, taxes/defaults) use their existing lanes.
  - `categories`, `variants`, `item_types` are seeded through the business-catalog lanes; `sku_schemes` through the scheme engine's lane.
  - `setup_submissions` (`local`): completed setup idempotency ledger and original result.
  - `install_state` (`local`): atomic install lease.
  - Wizard browser setup id is session-local and is not business data.
- **Settings introduced:** initial branch profile fields, optional GSTIN and print design, plus the branch `inventory_internal_identifiers` consent flipped on with generation because the operator chose scheme-owned identifiers during setup. No runtime feature toggle.
- **Permissions and routes:** unauthenticated static/status endpoints are deliberately narrow; `POST /api/install/wizard` requires install key/secret. `GET /api/install/bootstrap-credentials` is loopback-only, pre-setup-only and refuses proxied requests.
- **External dependencies:** existing install service/repository, business catalog, SKU scheme engine, country/state/currency reference endpoints, browser session storage. No new package dependency.
- **Upstream files touched:** install controller/service/repository/routes/validation, login page, first-run welcome modal and settings script (sample-data strict opt-in), public routes test, frontend build maps, sync collection manifest and translations.
- **Test coverage pointers:** `api/tests/install-wizard.integration.cjs`, `api/tests/install-wizard-resume.integration.cjs`, `api/tests/install-lock.integration.cjs`, `tests/setup-wizard.test.js`, `tests/public-routes.test.js`.
- **Known limitations / maintenance notes:**
  - Backend resume after a partial seed failure is implemented and tested, but a refreshed browser can currently be trapped on the generic "already set up" state; see the spec's findings.
  - The install lease is atomic but release is not ownership-checked; see the spec's findings.
  - Account creation and catalog seeding are intentionally sequenced rather than transactionally atomic because they span legacy install behavior. The completion ledger is the truth marker.
  - Recovery codes are deliberately not replayed in the ledger response.

## 4. Purchase intake and supplier-line review

- **Architecture grade: C** - `api/src/services/purchase-intake.js` enforces the right product invariants but is a ~980-line orchestration module mixing canonicalization, validation, matching, review-token calculation, reference resolution, item creation and order recovery; `frontend/static/script/js/modules/js/purchase_intake.js` mirrors that breadth in the browser.
- **Purpose:** paste, type or scan supplier rows, preview what is new/existing/conflicting without writing anything, require operator decisions, then commit catalog rows and exactly one purchase order without writing stock.
- **Files owned:**
  - specification: [specs/purchase-intake.md](specs/purchase-intake.md) (`PI-###`); legacy contract note: `docs/PURCHASE_INTAKE.md`
  - `api/src/services/purchase-intake.js`
  - `api/src/services/item-intake-batches.js` (the reviewed catalog batch boundary intake commits through; also serves the quick-items bulk grid)
  - `api/src/services/intake-references.js` (shared exact reference resolution)
  - `api/src/helpers/margin-pricing.js` (the shared pure margin/markup arithmetic the browser bundle ships verbatim; intake uses it only for the cost-to-selling prefill suggestion)
  - `frontend/static/script/js/modules/js/purchase_intake.js`
  - `frontend/static/script/js/modules/js/intake_type_engine.js` (shared type/attribute/typeahead engine)
  - `frontend/static/script/js/core/identifier-settings.js` (browser consent cache for the generation checkboxes)
  - fork parts of `api/src/controllers/purchase-orders.controller.js`, `api/src/repositories/purchase-order.repository.js`, `api/src/routes/purchase-orders.routes.js`, `api/src/controllers/items.controller.js`, `api/src/routes/items.routes.js`, `api/src/repositories/item.repository.js`, `api/src/models/item.model.js`, `frontend/modules/purchaseOrders.html`, `frontend/modules/items.html`, `frontend/modules/quick_items.html`, `frontend/static/script/js/modules/js/quick_items.js`, `frontend/static/script/js/modules/js/receiving_add.js`, `frontend/static/script/js/core/shelf-labels.js` and `frontend/static/script/js/core/command-palette.js`
- **Data written and sync classification:**
  - `items` (`existing branch lane`): rows with `create-item` decisions, carrying `intake_batch_id`, `intake_row_key` and `identifier_provenance` through the catalog batch service.
  - `purchase_orders` (`branch`): reclassified from upstream `undecided` by this slice - the intake order is shared business data other authorized installations must see. Carries `intake_batch_id`, line `intake_row_key`, item/barcode/cost snapshots, totals and lifecycle fields; deletion goes through the `recycle_bin` lane like other synchronized collections.
  - `price_history` (`existing branch lane`) only if normal item writes log price changes; intake itself never writes physical stock or receiving documents.
- **Settings introduced:** none directly. It consumes internal identifier policy, SKU schemes and catalog item types. The cost-to-selling margin prefill reads `receiving_default_margin`/`receiving_margin_mode` when a later slice's settings write them; blank means no suggestion.
- **Permissions and routes:** `POST /api/purchaseOrders/intake/preview` and `/commit` require receiving write (including the granular `pos.purchase_receive`/`purchase_order_write` gates) **and** item write. `POST /api/items/intake-batches` requires item write. Frontend destination `#/purchaseorders/new` is registered in universal search with intake wording; `#/bulkitems` is registered as Bulk add items.
- **External dependencies:** MongoDB and Node `crypto` server-side; browser/jQuery and the shelf-label module client-side. No external network dependency.
- **Upstream files touched:** purchase-order controller/repository/routes/page; item controller/routes/model/repository for the batch write funnel, intake identity and the numeric sanity guard; receiving page script for labels, quick-create and the PO receive overlay; items page and shelf-label core for injected ordered-basis label printing; quick items page/script; command palette; build maps; sync collection manifest; translation catalogs; the vendored jQuery runtime (3.3.1 -> the maintained 3.7.1 dependency copy) on which the shelf-label selection behavior depends.
- **Test coverage pointers:** `api/tests/purchase-intake.integration.cjs`, `api/tests/item-intake-batches.integration.cjs`, `api/tests/item-intake-route.cjs`, `api/tests/qa-round5-guards.integration.cjs` (the item-write numeric funnel and intake quantity realism; the receiving-side guard cases are owned by the receiving-pricing slice below), `tests/purchase-intake.test.js`, `tests/purchase-intake-sku.test.js`, `tests/intake-ux-integration.test.js`, `tests/generation-chain.test.js`, `tests/purchase-item-quick-create.test.js`, `tests/quick-items.test.js`, `tests/shelf-labels.test.js`, `tests/shelf-labels-dom.test.js`, `tests/jquery-runtime.test.js`, `tests/purchase-order-receive.test.js`, `tests/purchase-one-door.test.js`, `api/tests/unit/repositories/purchase-order.repository.test.js`.
- **Known limitations / maintenance notes:**
  - Idempotency is strong inside one Node process but depends on the process-local barcode write lock; there are no database uniqueness backstops for item `(batch,row)` or order `batch` identity.
  - Commit is intentionally non-transactional and can return a named partial failure. Preserve the honest partial-failure contract when refactoring.
  - `receive_now` opens the normal receiving flow; it never receives stock itself.
  - This port's ordinary item-create path generates consented identifiers (sku-schemes slice); the batch service suppresses that policy for its own rows because the batch is the generation authority for them (`suppressCreateIdentifierPolicy`), and ordinary creates record honest `operator` provenance rather than none. Batch contract tests encode the port semantics where they diverge from the fork's.
  - The PO receive overlay carries the fork's margin/selling-price editing UI; its server-side price-decision write path (`price_updates` validation/apply in `receiving.model.js`, the pricing panel in `receivings_write.html`, `applyReceivingPrice`) belongs to the receiving-pricing slice below.
  - `PI-013` remains a known defect carried from the fork: browser-generated SKUs persist as `operator` provenance because the batch payload carries no trusted generated marker.
  - Port-time fix beyond the fork: a shelf-label selection change no longer re-renders the product rows. The fork re-rendered on every toggle, which emptied the list mid-gesture and stripped the row handlers under the operator's cursor (jQuery `empty()` removes descendant data/events), so a second click on the same row dead-ended; only the selection-dependent missing-barcode notice re-renders now. `tests/shelf-labels-dom.test.js` selection tests pass with this correction.
  - Review tokens bind branch/license, canonical payload and item-match fingerprint, but not resolved supplier/reference identity. Any change to canonicalization is a breaking API-schema change.
  - Row/reference lookup is sequential and can become N+1-heavy near the 500-row cap.

## 5. Receiving pricing, margin helper and MRP cap

- **Architecture grade: C** - the arithmetic helper itself is a clean shared seam, but receiving pricing validation/application crosses controller, service, the large legacy receiving model and the large item repository, and branch scoping still has the legacy-item hole documented in the spec.
- **Purpose:** let the operator review selling price/MRP while receiving stock, suggest prices from a configured margin, enforce selling price <= MRP at the server write, and record price history as a receiving decision. The central invariant is silence-is-not-consent: untouched rows write nothing.
- **Files owned:**
  - specification: [specs/receiving-pricing.md](specs/receiving-pricing.md) (`RP-###`)
  - `api/src/services/receiving-pricing.js`
  - `api/src/helpers/margin-pricing.js` (shared with purchase intake; the browser bundle ships this file verbatim)
  - fork parts of `api/src/controllers/receivings.controller.js`, `api/src/models/receiving.model.js`, `api/src/repositories/item.repository.js`, `api/src/models/setting.model.js`, and `api/src/services/po-receive-bridge.js`
  - pricing UI in `frontend/static/script/js/modules/js/receiving_add.js`, `frontend/modules/receivings_write.html`, and `frontend/static/style/css/modules/receiving.css`
  - settings controls in `frontend/modules/settings_write.html` and `frontend/static/script/js/modules/js/settings.js`
- **Data written and sync classification:**
  - `items` (`existing branch lane`): reviewed `selling_price` and `mrp_price` only.
  - `price_history` (`existing branch lane`): changes with process `Receiving`.
  - `receivings` (`existing branch lane`): stock/payment/receiving data uses existing write paths; `price_updates` is transient request input, not persisted on the receiving document.
  - `branches` (`existing global lane`): `receiving_default_margin`, `receiving_margin_mode`.
  - No new collection is introduced, so no new sync lane is needed; the existing lanes above were verified rather than duplicated.
- **Settings introduced:** Inventory Settings -> Receiving price suggestions: default margin and margin/markup mode. Blank means no suggestion. Presence-gated writes preserve explicit blanks.
- **Permissions and routes:** normal receiving create/update requires receiving write; a non-empty `price_updates` array additionally requires item write (HTTP 403 otherwise). No new route is introduced.
- **External dependencies:** no new runtime dependency. The same CommonJS helper is served into the frontend bundle through `frontend/pages_css_js_map.json` so server and browser arithmetic cannot drift.
- **Upstream files touched:** receiving controller/model/page/script/css, item repository, settings model/page/script, PO receive bridge, server translation catalog and frontend/server language packs.
- **Test coverage pointers:** `api/tests/receiving-pricing.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`, `tests/receiving-pricing.test.js`, `tests/receiving-pricing-threshold.test.js`, `tests/intake-ux-integration.test.js`.
- **Known limitations / maintenance notes:**
  - Validation happens before the receiving write and application after it; a late price failure can leave stock written and pricing partially applied even though validation rejects known violations first. `price_results` must remain honest about those rows.
  - Legacy items with missing/empty `branch_access` bypass the service's branch availability check; the item repository write itself is license-scoped but not branch-scoped (`RP-006` remains `implemented`, not `verified`).
  - The browser can issue one item lookup per receiving line plus a family lookup for variants; large receipts need batching.
  - Blank MRP is deliberately never written, so the panel cannot clear an existing MRP.
  - The HSN/GST threshold warning is deliberately a hint only: it never blocks receiving, never changes tax, and stays quiet when the item has no HSN or the edit remains on the same side of the threshold.

## 6. Bulk item intake grid and internal identifiers

- **Architecture grade: C** - `item-intake-batches.js` is a recognizable batch boundary with validation-before-write and row identity, but still reaches into `BaseModel`, repositories and the global write lock; `quick_items.js` remains a large legacy DOM/state module carrying quick-add, bulk paste, references, generation and fallback modes together.
- **Purpose:** turn spreadsheet-like rows into catalog items with duplicate checks, optional generated barcodes/SKUs, stable retry identity and no opening-stock write.
- **Files owned:**
  - specification: [specs/bulk-item-add.md](specs/bulk-item-add.md) (`BA-###`)
  - `api/src/services/item-intake-batches.js` (shared with purchase intake, which commits through the same batch boundary)
  - `api/src/services/internal-identifiers.js`
  - `api/src/services/internal-identifier-settings.js`
  - `frontend/static/script/js/core/identifier-settings.js` (browser consent cache for the generation checkboxes)
  - fork parts of `frontend/static/script/js/modules/js/quick_items.js`, `frontend/modules/quick_items.html`, `frontend/static/script/js/modules/js/intake_type_engine.js`, `api/src/controllers/items.controller.js`, `api/src/routes/items.routes.js`, `api/src/repositories/item.repository.js`, `api/src/models/item.model.js`
- **Data written and sync classification:**
  - `items` (`existing branch lane`): new catalog rows plus `intake_batch_id`, `intake_row_key`, `identifier_provenance`, and optional scanned/operator/generated barcode or SKU fields.
  - `branches` (`existing global lane`): `inventory_internal_identifiers` object.
  - No quantity is written by the reviewed bulk grid, and no new sync lane is introduced; the existing lanes above were verified rather than duplicated.
- **Settings introduced:** Inventory Settings -> Internal identifiers: `enabled`, `generate_barcode`, `generate_sku`. Defaults are off and writes are presence-gated so partial settings saves do not erase them.
- **Permissions and routes:** `POST /api/items/intake-batches` requires item write. `GET /api/items/internalIdentifierSettings` requires item read; `PUT` requires `branch.write`. The fork checked the nonstandard `setting.write` key and documented the misalignment as an open question; this port resolves it to `branch.write`, matching SKU schemes and catalog seeding, so matrix-only delegated administrators can save the policy. The policy endpoints live in `api/src/routes/sku-schemes.routes.js` (mounted at `/items` before the legacy item router), not the hot upstream items router. `#/bulkitems` is registered in universal search as Bulk add items.
- **External dependencies:** MongoDB object IDs/random digits server-side; no runtime package added. The frontend uses jQuery plus browser local storage through `PosnicPro.local`.
- **Upstream files touched:** item controller/routes/model/repository, settings page/script, quick items page/script, command palette, item barcode utility, translation catalogs.
- **Test coverage pointers:** `tests/bulk-item-intake.test.js`, `tests/quick-items.test.js`, `tests/intake-ux-integration.test.js`, `tests/generation-chain.test.js`, `tests/universal-search.test.js`, `api/tests/item-intake-batches.integration.cjs`, `api/tests/item-intake-route.cjs`.
- **Known limitations / maintenance notes:**
  - Most of this surface arrived inside the purchase-intake and sku-schemes slices because the fork couples the bulk grid to the shared intake engine and the policy endpoints to the fixed-path SKU router; this slice added the grid contract test and the specification and verified the rest end to end. Keep grid/engine changes aligned with purchase intake - one engine, two doors.
  - Port divergences from the fork are deliberate and encoded in the batch contract tests: batch SKUs are scheme-rendered first (the `9`-prefixed random range is fallback-only), the batch suppresses the create-time identifier policy for its own rows (`suppressCreateIdentifierPolicy`), ordinary creates record honest `operator` provenance, and row-level validation rejection retains the browser batch id as `BA-006` documents.
  - Legacy fallback row-at-a-time behavior is only for servers without the batch endpoint; it cannot provide batch idempotency and must stay visibly a fallback.
  - In-grid duplicate detection is a UX precheck, not the authority; server validation must remain the authority.
  - Internal identifiers are random non-sequential values in reserved leading-digit ranges. They are not a continuous sequence and must not be exposed as one.

## 7. HSN/SAC directory and conservative GST suggestions

- **Architecture grade: B** - lookup and rate selection are concentrated in one small offline service with explicit data files, while UI integration is necessarily spread across the legacy and current item editors and the receiving pricing seam.
- **Purpose:** give Indian shops an offline CBIC HSN/SAC lookup and a conservative, effective-dated GST rate suggestion that names its source and caveat, understands sale-value thresholds, and is applied only by explicit operator consent.
- **Files owned:**
  - specification: [specs/hsn-gst.md](specs/hsn-gst.md) (`HSN-###`)
  - `api/src/services/hsn-codes.js`
  - `api/src/controllers/hsn.controller.js`
  - `api/src/routes/hsn.routes.js`
  - `api/src/data/hsn-master.json`
  - `api/src/data/gst-rate-table.json` (already introduced data-only with business-catalog hints; verified unchanged here)
  - `scripts/import-hsn-master.js`
  - HSN portions of `frontend/static/script/js/modules/js/items.js`, `frontend/static/script/js/modules/js/items-v2-details.js`, `frontend/modules/items_write.html`, and `frontend/static/script/js/modules/js/receiving_add.js`
- **Data written and sync classification:**
  - `hsn-master.json` and `gst-rate-table.json` are `static` application reference data, not Mongo collections and not tenant synchronization lanes.
  - `items` (`existing branch lane`): only the final saved `hsncode`, `hsndescription`, tax method/rate/group fields synchronize as ordinary item data.
  - No new collection or sync lane is introduced. `api/src/sync/collections.json` therefore needs no HSN entry beyond the already verified `items` lane.
- **Settings introduced:** none. The HSN section follows the existing tax module gate and appears only for an Indian business country.
- **Permissions and routes:** authenticated `GET /api/hsn/search` and `GET /api/hsn/rate-suggestion` behind the ordinary `protect` middleware; no narrower permission is imposed because these are read-only public reference data. These are internal API endpoints, not navigable universal-search destinations.
- **External dependencies:** none at runtime. `scripts/import-hsn-master.js` is a maintainer tool for converting a reviewed official CBIC CSV/XLSX export into the committed JSON.
- **Upstream files touched:** `api/src/routes/index.js` router mount, `api/src/repositories/item.repository.js` HSN fields in receiving/item read projections, legacy/current item editor scripts and markup, receiving script, API reference generation output, wording catalog and language packs.
- **Test coverage pointers:** `api/tests/hsn-codes.integration.cjs`, `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`, `tests/receiving-pricing-threshold.test.js`; browser verification recorded in the spec.
- **Known limitations / maintenance notes:**
  - The curated table covers selected retail chapters only and must never invent fallback rates for uncovered chapters.
  - GST notifications change; the committed table is offline reference data and requires a reviewed application data release.
  - SAC rows are searchable, but curated rate matching is goods-chapter oriented.
  - The upstream/new default item editor already existed on this port line. The port therefore reapplies the fork seam there (`items-v2-details.js`) rather than copying the reference fork's older item-only integration wholesale; the legacy editor integration remains covered for the legacy surface.

## 8. Sale-completion receipt truthfulness

- **Architecture grade: B** - the changes are small, well-placed corrections inside upstream-owned receipt files: the completion screen renders the sale that actually completed, and both print engines derive a truthful payment status. The underlying upstream architecture (two parallel receipt renderers plus a designer) is unchanged and remains the larger maintenance cost.
- **Purpose:** the customer receipt - previewed or printed, thermal or A4 - must tell the truth about payment, must carry the sale's line items, and must never leak internal sentinel values or internal-report phrasing.
- **Files owned:**
  - specification: [specs/receipt-print.md](specs/receipt-print.md) (`RCP-###`)
  - fork parts of `frontend/static/script/js/core/tender-receipt.js`, `frontend/static/script/js/core/receipt-designer.js`, `frontend/static/script/js/modules/js/sales_view.js`, `frontend/static/script/js/modules/js/sales.js`, `frontend/modules/sales_write.html`
- **Data written and sync classification:** none. The module reads sale and branch records that already synchronize through existing lanes; it writes nothing, so `api/src/sync/collections.json` needs no receipt entry.
- **Settings introduced:** none. Operator customization of header/footer text and designer layout is upstream behavior this module preserves.
- **Permissions and routes:** no new routes; the sale-completion screen and print paths keep their existing sale permissions.
- **External dependencies:** none beyond the browser/jQuery stack the upstream print path already uses.
- **Upstream files touched:** `tender-receipt.js`, `receipt-designer.js`, `sales_view.js`, `sales.js`, `sales_write.html` - all upstream-owned; the edits are deliberately minimal for rebase hygiene and are upstreamable as small behavioral fixes.
- **Test coverage pointers:** `tests/receipt-completion.test.js` (RCP-001/002/004 regression coverage), `tests/receipt-print-actions.test.js` (RCP-005), plus the unchanged upstream `tests/tender-receipt-preview.test.js`, `tests/receipt-designer.test.js`, `tests/escpos-receipt.test.js` suites.
- **Known limitations / maintenance notes:**
  - The legacy templates and the receipt designer are parallel renderers; a payment-status fix must always be applied in both. `renderSaleDocument` in `sales_view.js` mutates its template clone, so completion rendering depends on a fresh template copy per render.
  - Upstream stores the misspelled status `Partialy Paid` in sale records; both renderers canonicalize it to the language-pack spelling at print time. Do not "fix" the stored value - historical sales carry it.
  - The live-cart (pre-payment) preview intentionally shows no payment rows; only a completed sale (one with a `sales_id`) may print a payment status.

## 9. Sale business-date invariant

- **Architecture grade: A** - one small parsing helper owns the timezone boundary; the upstream sale orchestrator receives only a surgical call-site change that upstream could accept as a bugfix.
- **Purpose:** store every sale business date as the intended branch-local sale moment exactly once, independent of server and browser timezone. Ported resolution of upstream issue #19 (tracked here as issue #38).
- **Files owned:**
  - specification: [specs/sale-business-date.md](specs/sale-business-date.md) (`SBD-###`)
  - `api/src/helpers/sale-business-date.js`
  - fork parts of `api/src/services/sale.service.js`
- **Data written and sync classification:** existing `sales` (`branch`) document fields only: `date`, `created_date`, `updated_date`, `settled_at` and `order_date`. No new collection, field or sync lane; `api/src/sync/collections.json` needs no change.
- **Settings introduced:** none; the existing branch `time_zone` is authoritative.
- **Permissions and routes:** no new route. Existing sale create/update/return permissions and restaurant settlement semantics are unchanged.
- **External dependencies:** existing `moment-timezone` package, already a runtime dependency.
- **Upstream files touched:** `api/src/services/sale.service.js` (one require block and the single date-parsing call site) and its unit test file.
- **Test coverage pointers:** `api/tests/unit/helpers/sale-business-date.test.js`, targeted cases in `api/tests/unit/services/sale.service.test.js`, return-date assertion in `api/tests/business-return.integration.cjs`; browser verification recorded in the spec.
- **Known limitations / maintenance notes:**
  - Historical misdated rows are operator-assisted repair only; do not add a migration that infers direction solely from the branch offset.
  - Sale-history filtering/report boundary redesign is outside this write-path fix.
