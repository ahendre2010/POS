# Fork module registry

Standing registry for the inventory-onboarding fork. Update the module section in the same commit that changes the module; do not let this file become a separate history lesson. Requirement tracking and spec-first workflow rules live in [SPEC_WORKFLOW.md](SPEC_WORKFLOW.md) and [specs/](specs/).

Scope reviewed here is the fork delta from upstream `upstream/main` at `389484f708b94d9c12a6596f2253f0ab97808e7b` to the review branch. The delta contains 222 changed files: 52 added files and 170 modified files. 115 of the modified files are translation catalogs, so there are 55 modified non-language files. `docs/FORK_DIVERGENCE.md` remains the file-level manifest.

## How to read the grades

- **A** - narrow responsibility, explicit inputs, easy to test, consistent with upstream conventions.
- **B** - mostly cohesive; limited hidden coupling or size is justified by the surrounding codebase.
- **C** - useful boundaries but too many responsibilities, important hidden coupling, or awkward test seams.
- **D** - god-object or unsafe coupling that should be split before further feature growth.

Grades are architecture grades, not a judgment of product value. A module can be well tested and still earn C because it owns too much.

**Sync classification legend.** `branch` and `global` refer to lanes in `api/src/sync/collections.json`; `local` means explicitly installation-local; `static` means shipped reference data; `existing lane` means the fork writes new fields into a collection that already synchronized. The public checkout does not contain the private Gateway or sync-agent sources, so POS-side classification is verified locally but end-to-end delivery through those components is not proven here.

## 1. Purchase intake and supplier-line review

- **Architecture grade: C** - `api/src/services/purchase-intake.js` enforces the right product invariants but is a 958-line orchestration module mixing canonicalization, validation, matching, review-token calculation, reference resolution, item creation and order recovery; `frontend/static/script/js/modules/js/purchase_intake.js` mirrors that breadth in the browser.
- **Purpose:** paste or scan supplier rows, preview what is new/existing/conflicting, require operator decisions, then commit catalog rows and exactly one purchase order without writing stock.
- **Files owned:**
  - `api/src/services/purchase-intake.js`
  - `frontend/static/script/js/modules/js/purchase_intake.js`
  - fork parts of `api/src/controllers/purchase-orders.controller.js`, `api/src/repositories/purchase-order.repository.js`, `api/src/routes/purchase-orders.routes.js`, `frontend/modules/purchaseOrders.html`, and `frontend/static/script/js/modules/js/receiving_add.js`
  - specification: [specs/purchase-intake.md](specs/purchase-intake.md) (`PI-###`); legacy contract note: `docs/PURCHASE_INTAKE.md`
- **Data written and sync classification:**
  - `items` (`existing branch lane`): rows with `create-item` decisions, intake identity and identifier provenance through the catalog batch service.
  - `purchase_orders` (`branch`): `intake_batch_id`, line `intake_row_key`, item/barcode/cost snapshots, totals and lifecycle fields.
  - `price_history` (`existing branch lane`) only if normal item writes log price changes; intake itself does not write physical stock.
  - No stock ledger or receiving document is written by intake.
- **Settings introduced:** none directly. It consumes internal identifier policy, SKU schemes, receiving margin defaults and catalog item types.
- **Permissions and routes:** `POST /api/purchaseOrders/intake/preview` and `/commit`; both require receiving write (including the granular `pos.purchase_receive` gate) **and** item write. Frontend destination `#/purchaseorders/new` is registered in universal search.
- **External dependencies:** MongoDB and Node `crypto` server-side; browser/jQuery and the shelf-label module client-side. No external network dependency.
- **Upstream files touched:** purchase-order controller/repository/routes/page; item repository/model/routes/controller indirectly for batch writes; receiving page/script for labels and quick-create; command palette and translation catalogs.
- **Test coverage pointers:** `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`, `tests/purchase-intake-sku.test.js`, `tests/intake-ux-integration.test.js`, `tests/generation-chain.test.js`, `tests/purchase-item-quick-create.test.js`, `api/tests/unit/repositories/purchase-order.repository.test.js`.
- **Known limitations / maintenance notes:**
  - Idempotency is strong inside one Node process but depends on the process-local barcode write lock; there are no database uniqueness backstops for item `(batch,row)` or order `batch` identity.
  - Commit is intentionally non-transactional and can return a named partial failure. Preserve the honest partial-failure contract when refactoring.
  - `receive_now` opens the normal receiving flow; it never receives stock itself.
  - Review tokens bind branch/license, canonical payload and item-match fingerprint, but not resolved supplier/reference identity; final target revalidation also needs strengthening inside the write lock. Any change to canonicalization is a breaking API-schema change.
  - Blank numeric cost/MRP currently differs by client shape (`null`, empty string, omitted or zero) and does not consistently honor the documented defaults; see findings.
  - Row/reference lookup is sequential and can become N+1-heavy near the 500-row cap.

## 2. Bulk item intake grid and internal identifiers

- **Architecture grade: C** - `item-intake-batches.js` is a recognizable batch boundary with validation-before-write and row identity, but still reaches into `BaseModel`, repositories and the global write lock; `quick_items.js` remains a large legacy DOM/state module carrying quick-add, bulk paste, references, generation and fallback modes together.
- **Purpose:** turn spreadsheet-like rows into catalog items with duplicate checks, optional generated barcodes/SKUs, stable retry identity and no opening-stock write.
- **Files owned:**
  - `api/src/services/item-intake-batches.js`
  - `api/src/services/internal-identifiers.js`
  - `api/src/services/internal-identifier-settings.js`
  - `api/src/services/intake-references.js`
  - `frontend/static/script/js/core/identifier-settings.js`
  - specification: [specs/bulk-item-add.md](specs/bulk-item-add.md) (`BA-###`)
  - fork parts of `frontend/static/script/js/modules/js/quick_items.js`, `frontend/modules/quick_items.html`, `api/src/controllers/items.controller.js`, `api/src/routes/items.routes.js`, `api/src/repositories/item.repository.js`, `api/src/models/item.model.js`
- **Data written and sync classification:**
  - `items` (`existing branch lane`): new catalog rows plus `intake_batch_id`, `intake_row_key`, `identifier_provenance`, and optional scanned/operator/generated barcode or SKU fields.
  - `branches` (`existing global lane`): `inventory_internal_identifiers` object.
  - No quantity is written by the reviewed bulk grid.
- **Settings introduced:** Inventory Settings -> Internal identifiers: `enabled`, `generate_barcode`, `generate_sku`. Defaults are off and writes are presence-gated so partial settings saves do not erase them.
- **Permissions and routes:** `POST /api/items/intake-batches` requires item write. `GET /api/items/internalIdentifierSettings` requires item read; `PUT` currently checks the nonstandard `setting.write` key. `GET` is intentionally readable by item operators because grids need to know whether generation controls exist.
- **External dependencies:** MongoDB object IDs/random digits server-side; no runtime package added. The frontend uses jQuery plus browser local storage through `PosnicPro.local`.
- **Upstream files touched:** item controller/routes/model/repository, settings model/page/script, quick items page/script, command palette, item barcode utility, translation catalogs.
- **Test coverage pointers:** `api/tests/item-intake-batches.integration.cjs`, `api/tests/item-intake-route.cjs`, `tests/bulk-item-intake.test.js`, `tests/quick-items.test.js`, `tests/intake-ux-integration.test.js`, and `tests/generation-chain.test.js`.
- **Known limitations / maintenance notes:**
  - Legacy fallback row-at-a-time behavior is only for servers without the batch endpoint; it cannot provide batch idempotency and must stay visibly a fallback.
  - In-grid duplicate detection is a UX precheck, not the authority; server validation must remain the authority.
  - Internal identifiers are random non-sequential values in reserved leading-digit ranges. They are not a continuous sequence and must not be exposed as one.
  - The settings write permission is inconsistent with the rest of the fork's branch-write pattern; see the findings report before copying this pattern.

## 3. SKU schemes and template generation

- **Architecture grade: C** - template rendering and installation-local sequence persistence are separate focused modules, but the scheme service still orchestrates seeding, tenant reads, generation, permission checks and route handlers; lazy singleton catalog access and hidden database state make isolated testing harder.
- **Purpose:** one branch/business-default SKU template such as `{type}-{brand}-{colour}-{size}-{seq:3}` with explicit item-type or subcategory overrides, installation-local sequence lanes, collision burn-and-retry, blank-attribute segment collapse with a settings preview, adaptive generation-time compression toward the 16-character scanning guidance (never rewriting generated SKUs), and explicit operator consent before a generated SKU fills a blank field.
- **Files owned:**
  - specification: [specs/sku-schemes.md](specs/sku-schemes.md) (`SKU-###`)
  - `api/src/services/sku-schemes.js`
  - `api/src/services/sku-template.js`
  - `api/src/services/sku-sequence-lanes.js`
  - `api/src/services/sku-scheme-identity.js`
  - `api/src/services/identifier-repair.js`
  - `api/src/routes/sku-schemes.routes.js`
  - `api/src/db/migrations/sku-scheme-backstops.js` (`005`)
  - `api/src/db/migrations/sku-scheme-business-default.js` (`006`)
  - `api/src/db/migrations/identifier-generation-repair.js` (`007`)
  - fork registration in `api/src/routes/index.js` and `api/src/db/migrations/index.js`
  - SKU UI portions of `frontend/static/script/js/modules/js/item-settings-report.js`, `purchase_intake.js`, `quick_items.js`, and `settings_write.html`
- **Data written and sync classification:**
  - `sku_schemes` (`branch`): one nullable-target business default plus explicit item-type/subcategory override templates. New rows use deterministic logical-target ids so independent offline creations converge as one document.
  - `sku_scheme_counters` (`local`): per-installation sequence lanes keyed by scheme and installation/license lane. Never replay or last-write-merge these counters.
  - `item_types` (`branch`) are read for type/subcategory resolution; migration 006 removes their obsolete embedded scheme hints.
  - `items` (`existing branch lane`) receive generated SKU values only through normal item/batch writes.
- **Settings introduced:** Inventory Settings -> SKU schemes; prominent business-default editing plus optional subcategory/item-type override creation and activation. Schemes are business configuration, not a Features-card switch.
- **Permissions and routes:** `GET /api/items/skuSchemes` requires item read; `POST /api/items/skuSchemes`, `PUT /api/items/skuSchemes/:id`, and `DELETE /api/items/skuSchemes/:id` require branch write; `POST /api/items/generate-sku`, `POST /api/items/generate-barcodes`, and `POST /api/items/repair-legacy-skus` require item write. The isolated router is deliberately mounted before the legacy parameterised `/items/:id` route.
- **External dependencies:** MongoDB only. No external package or service.
- **Upstream files touched:** routes index/migration index, item settings UI, intake UIs, sync collection manifest and translation catalogs.
- **Test coverage pointers:** `api/tests/sku-schemes.integration.cjs` (including the round-7 blank-collapse, compression and sale-search-field tests), `api/tests/sku-schemes-route.cjs`, `api/tests/sku-scheme-migration.integration.cjs`, `api/tests/sku-scheme-business-default-migration.integration.cjs`, `tests/generation-chain.test.js`, `tests/setup-item-types-attributes.test.js`, `tests/catalog-seeding-settings.test.js`, `tests/purchase-intake-sku.test.js`.
- **Known limitations / maintenance notes:**
  - Migration 005 creates best-effort unique indexes and collapses legacy duplicates; inspect production/index build failures before assuming the backstop exists.
  - Concurrent seeding can still hit duplicate-key errors because insert conflicts are not converted to re-reads.
  - Offline installations can independently hand out colliding SKUs before convergence; the documented answer is burn-and-retry locally plus health-scan visibility, not a global counter.
  - Unknown template tokens are rejected at save time; custom attributes beyond `brand`, `colour`, and `size` are not supported.

## 4. Business catalog, item types and catalog seeding

- **Architecture grade: C** - the service has one clear job and accepts an injectable database in key paths, but it bypasses repository/domain write paths for three collections, keeps static data in a hidden module cache, seeds non-transactionally, and its name-based idempotency does not survive multi-installation convergence.
- **Purpose:** provide retail verticals, subcategories, variant axes, item types, default HSN/tax hints and at most one vertical-level SKU override suggestion for first-run and later inventory setup.
- **Files owned:**
  - specification: [specs/business-catalog.md](specs/business-catalog.md) (`BC-###`)
  - `api/src/services/business-catalog.js`
  - `api/src/data/business-catalog.json`
  - `api/src/controllers/setup.controller.js`
  - `api/src/routes/setup.routes.js`
  - seeding UI in `frontend/static/script/js/modules/js/item-settings-report.js` and `frontend/modules/settings_write.html`
  - first-run consumption in `frontend/static/script/js/setup-wizard.js` and `api/src/services/install-wizard.service.js`
- **Data written and sync classification:**
  - `categories` (`existing branch lane`): exact-name additive seed rows and variant-axis metadata.
  - `variants` (`existing branch lane`): shared Colour/Size masters and values.
  - `item_types` (`branch`): type records with variant fields, HSN and GST rule metadata.
  - `sku_schemes` (`branch`) are written separately by the wizard/settings scheme service as one business default plus explicit overrides; catalog seeding never copies templates onto item types.
- **Settings introduced:** Inventory Settings -> Business types/catalog seeding tree. No independent feature switch; applying a selected subcategory is the operator action.
- **Permissions and routes:** authenticated `GET /api/setup/catalog` and `/item-types` (the latter now carrying per-type `usage_count`); `POST /api/setup/seed-catalog` requires branch write; `DELETE /api/setup/item-types/:id` (`BC-008`) requires branch write, soft-deletes only zero-usage types inside the write lock and refuses in-use rows with HTTP 409 naming the count. The unauthenticated install copy is only the static menu (`GET /api/install/catalog`).
- **External dependencies:** static committed JSON and MongoDB. The taxonomy itself has no live external dependency.
- **Upstream files touched:** setup controller/routes are new; item settings UI, settings page, install wizard and translations consume it.
- **Test coverage pointers:** `api/tests/business-catalog.integration.cjs`, `tests/catalog-seeding-settings.test.js`, `tests/setup-item-types-attributes.test.js`, `tests/item-type-delete.test.js`.
- **Known limitations / maintenance notes:**
  - Seeding is additive and case-insensitive by name; renamed operator records are deliberately respected.
  - Seeding is not transactional, though `GET /api/setup/catalog` now checks branch-wide type presence and reports `newTypesAvailable`/`newTypeCount` so partial or version-expanded seeds remain selectable for additive completion.
  - Name-based idempotency is local to one database view. Two independently offline installations can seed the same catalog rows and synchronize duplicates; the authority/convergence model must be fixed before treating offline reseeding as complete.
  - Shared type names/codes across verticals rely on exact-name reuse; audit collisions before editing the taxonomy.
  - The JSON taxonomy is large reference data. Keep it data-only and review upstream translation/search implications whenever it changes.

## 5. First-run install wizard and install lock

- **Architecture grade: C** - the wizard service is cohesive and the browser page is a focused five-step form, but orchestration spans install mapping, legacy install service, catalog seeding, print design, GSTIN tolerance and recovery ledger; credential, lock and refresh-resume invariants are subtle and currently fragile.
- **Purpose:** replace a blank first run with one local setup flow: shop profile, owner account, business categories, optional print design and optional GSTIN; make double-submit/retry safe.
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
  - `categories`, `variants`, `item_types` seeded through business catalog lanes.
  - `setup_submissions` (`local`): completed setup idempotency ledger and original result.
  - `install_state` (`local`): atomic install lease.
  - Wizard browser setup id is session-local and is not business data.
- **Settings introduced:** initial branch profile fields, optional GSTIN and print design. No runtime feature toggle.
- **Permissions and routes:** unauthenticated static/status endpoints are deliberately narrow; `POST /api/install/wizard` requires install key/secret. `GET /api/install/bootstrap-credentials` is loopback-only, pre-setup-only and refuses proxied requests.
- **External dependencies:** existing install service/repository, business catalog, country/state/currency reference endpoints, browser session storage. No new package dependency.
- **Upstream files touched:** install controller/service/repository/routes/validation, login page, public routes test, frontend build maps and translations.
- **Test coverage pointers:** `api/tests/install-wizard.integration.cjs`, `api/tests/install-wizard-resume.integration.cjs`, `api/tests/install-lock.integration.cjs`, `tests/setup-wizard.test.js`, `tests/public-routes.test.js`.
- **Known limitations / maintenance notes:**
  - Backend resume after a partial seed failure is implemented and tested, but a refreshed browser can currently be trapped on the generic “already set up” state; see findings.
  - The install lease is atomic but release is not ownership-checked; see findings.
  - Account creation and catalog seeding are intentionally sequenced rather than transactionally atomic because they span legacy install behavior. The completion ledger is the truth marker.
  - Recovery codes are deliberately not replayed in the ledger response.

## 6. HSN/SAC directory and GST rate assistance

- **Architecture grade: B** - `hsn-codes.js` is small and domain-focused with testable pure search/rate functions, though it uses a hidden in-process cache and the exported `lookup` helper is narrower than its longest-prefix comment implies.
- **Purpose:** offline searchable CBIC HSN/SAC master data, conservative GST rate suggestions with effective dates, thresholds, sources and caveats, and optional application into the item form.
- **Files owned:**
  - specification: [specs/hsn-gst.md](specs/hsn-gst.md) (`HSN-###`)
  - `api/src/services/hsn-codes.js`
  - `api/src/controllers/hsn.controller.js`
  - `api/src/routes/hsn.routes.js`
  - `api/src/data/hsn-master.json`, `api/src/data/gst-rate-table.json`
  - `scripts/import-hsn-master.js`
  - item-form integration in `frontend/static/script/js/modules/js/items.js` and `frontend/modules/items_write.html`
  - receiving threshold hints in `frontend/static/script/js/modules/js/receiving_add.js` and `api/src/services/receiving-pricing.js`
- **Data written and sync classification:**
  - `static`: HSN/SAC master and GST rate table are shipped reference data, not synchronized business data.
  - `items` (`existing branch lane`): HSN/tax values are written only through normal item edit/save paths.
  - No standalone HSN user data collection.
- **Settings introduced:** no independent setting. UI activates only for Indian tax context and never auto-applies a rate.
- **Permissions and routes:** authenticated `GET /api/hsn/search` and `/rate-suggestion`. No special write permission because endpoints write nothing; item write remains required to save an item.
- **External dependencies:** optional `xlsx` package only when regenerating the committed JSON with `scripts/import-hsn-master.js`; runtime reads committed JSON and uses no network service.
- **Upstream files touched:** item form script/template, receiving pricing integration, routes index, translations and API docs.
- **Test coverage pointers:** `api/tests/hsn-codes.integration.cjs`, `tests/item-hsn-typeahead.test.js`, `tests/receiving-pricing-threshold.test.js`.
- **Known limitations / maintenance notes:**
  - The rate table is curated retail guidance, not tax advice; preserve source/caveat text verbatim in UI.
  - Rates are effective-dated. Updating the JSON without reviewing notification dates can silently change suggestions.
  - Search is an in-process linear scan over committed rows; acceptable now, but index or precompute if latency appears.
  - `lookup()` is exact-code only; longest-prefix behavior currently lives in rate matching/search rather than that helper.

## 7. Receiving pricing, margin helper and MRP cap

- **Architecture grade: C** - the arithmetic helper itself is a clean shared seam, but receiving pricing validation/application crosses controller, service, huge receiving model and huge item repository, and branch scoping has a legacy-item hole.
- **Purpose:** let the operator review selling price/MRP while receiving stock, suggest prices from a configured margin, enforce the selling-price <= MRP rule at the server write, and record price history as a receiving decision.
- **Files owned:**
  - specification: [specs/receiving-pricing.md](specs/receiving-pricing.md) (`RP-###`)
  - `api/src/helpers/margin-pricing.js`
  - `api/src/services/receiving-pricing.js`
  - fork parts of `api/src/controllers/receivings.controller.js`, `api/src/models/receiving.model.js`, `api/src/repositories/item.repository.js`, `api/src/models/setting.model.js`
  - pricing UI in `frontend/static/script/js/modules/js/receiving_add.js`, `frontend/modules/receivings_write.html`, `frontend/static/style/css/modules/receiving.css`
  - settings controls in `frontend/modules/settings_write.html` and `frontend/static/script/js/modules/js/settings.js`
- **Data written and sync classification:**
  - `items` (`existing branch lane`): reviewed `selling_price` and `mrp_price` only.
  - `price_history` (`existing branch lane`): changes with process `Receiving`.
  - `receivings` (`existing branch lane`): stock/payment/receiving data uses existing write paths; price updates are a supplemental payload, not persisted as a separate collection.
  - `branches` (`existing global lane`): `receiving_default_margin`, `receiving_margin_mode`.
- **Settings introduced:** Inventory Settings -> Receiving price suggestions: default margin and margin/markup mode. Blank means no suggestion. Presence-gated writes preserve explicit blanks.
- **Permissions and routes:** normal receiving create/update requires receiving write; a non-empty `price_updates` array additionally requires item write.
- **External dependencies:** no new runtime dependency. The same CommonJS helper is served into the frontend bundle through `pages_css_js_map.json`.
- **Upstream files touched:** receiving controller/model/page/script/css, item repository, settings model/page/script, build map, translations.
- **Test coverage pointers:** `api/tests/receiving-pricing.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`, `tests/receiving-pricing.test.js`, `tests/receiving-pricing-threshold.test.js`, `tests/intake-ux-integration.test.js`.
- **Known limitations / maintenance notes:**
  - Validation happens before the receiving write and application after it; a late price failure can leave stock written and pricing partially applied even though validation rejects known violations first.
  - Legacy items with missing/empty `branch_access` bypass the service's branch availability check; the item repository write itself is license-scoped but not branch-scoped.
  - The browser can issue one item lookup per receiving line plus a family lookup for variants; large receipts need batching.
  - Blank MRP is deliberately never written, so the panel cannot clear an existing MRP.

## 8. Shelf-label and product-label workflow integration

- **Architecture grade: C** - the new quantity-basis/injected-entry helpers are explicit and tested, but they extend an already stateful singleton wizard that owns DOM rendering, paging, network loading, print layout, printer selection and browser/desktop print behavior.
- **Purpose:** print shelf/product labels from Items, purchase orders or receiving rows using ordered/received/stock/custom quantities, exclude rows without barcodes honestly, and preserve physical intake row numbers.
- **Files owned:**
  - fork parts of `frontend/static/script/js/core/shelf-labels.js`
  - fork parts of `frontend/modules/items.html`, `frontend/static/script/js/modules/js/items.js`, `frontend/static/script/js/modules/js/receiving_add.js`, `frontend/modules/purchaseOrders.html`
  - existing upstream shelf-label tests extended in `tests/shelf-labels*.test.js`
- **Data written and sync classification:**
  - No new business collection. Printer/label design choices use existing print settings/local persistence behavior.
  - Supplied entries are transient browser state.
  - Reads use `items` and purchase/receiving line data already in their lanes.
- **Settings introduced:** no new synchronized business setting; existing label/print preferences are reused. Some physical-check attestations in the dashboard guide are browser-local, not label settings.
- **Permissions and routes:** no new route. Existing item read/write and purchase/receiving permissions govern entry points; the Items action opens the existing wizard.
- **External dependencies:** browser print APIs, existing desktop printer bridge, JsBarcode/QR dependencies already present in the application bundle.
- **Upstream files touched:** shelf-label core, items page/script, receiving/purchase-order scripts, CSS/build map and translations.
- **Test coverage pointers:** `tests/shelf-labels.test.js`, `tests/shelf-labels-dom.test.js`, `tests/purchase-intake.test.js`, `tests/purchase-item-quick-create.test.js`.
- **Known limitations / maintenance notes:**
  - Quantity-derived copies must be integers. Callers currently round/validate before injection; do not pass fractional units directly without a product decision.
  - Injected mode hides catalog search/pagination by design. Keep it visually explicit so operators know the selection came from the source workflow.
  - Missing-barcode rows are excluded from printing and cannot be selected in the wizard; generating a barcode remains a separate explicit act.

## 9. Dashboard inventory onboarding guide

- **Architecture grade: B** - a small additive dashboard feature with clear browser-local state and server-side live progress queries, though the dashboard controller takes on more aggregation and the browser module remains procedural jQuery.
- **Purpose:** optional setup guidance for a real inventory sequence: catalog, supplier, purchase intake, first receiving, labels and scan-back, with restricted destinations hidden by ACL.
- **Files owned:**
  - fork parts of `api/src/controllers/dashboard.controller.js`
  - fork parts of `frontend/modules/dashboard.html` and `frontend/static/script/js/modules/js/dashboard.js`
- **Data written and sync classification:**
  - No synchronized business data written.
  - Browser-local keys record guide dismissal, physical-step attestations and mid-onboarding state. They are per browser/branch and must never sync.
  - Reads count non-demo `items`, suppliers in sharing scope, real receivings and purchase orders.
- **Settings introduced:** none. Dismissal is browser-local UI state, not a shop setting.
- **Permissions and routes:** existing dashboard checklist endpoint; UI filters links using module ACL and granular receiving gates, while server-side destinations remain authoritative.
- **External dependencies:** browser local storage/jQuery and existing demo-data/data-sharing/branch-scope services.
- **Upstream files touched:** dashboard controller/page/script and translations.
- **Test coverage pointers:** `tests/setup-inventory-onboarding.test.js`, `api/tests/unit/controllers/dashboard.controller.test.js`.
- **Known limitations / maintenance notes:**
  - Physical label printing and scan-back cannot be observed by the server; they are explicit per-browser attestations and must not be represented as shop truth.
  - Progress queries run several counts per checklist load. Cache or cheapen only with freshness evidence, not by turning clicks into truth.

## 10. Cross-cutting schema, sync, routing, build and documentation

- **Architecture grade: B** - the fork mostly uses small manifest/registration edits and documented migration steps, but the breadth of translation/generated-file churn makes upstream maintenance expensive and some manifest counts are already stale.
- **Purpose:** register routes/schema/sync behavior, wire frontend bundles, record divergence, and keep operator-facing documentation/translations aligned.
- **Files owned / upstream files touched:**
  - `api/src/constants/runtime.constants.js` (`API_SCHEMA_VERSION` bumped to `8` across migrations `005`–`007`)
  - `docs/SPEC_WORKFLOW.md` and `docs/specs/*.md`
  - `api/src/sync/collections.json`
  - `api/src/routes/index.js`, `api/src/db/migrations/index.js`
  - `frontend/pages_html_map.json`, `frontend/pages_css_js_map.json`, `frontend/static/script/js/core/command-palette.js`
  - `README.md`, `docs/API.md`, `docs/openapi.json`, `docs/USER_GUIDE.md`, `docs/ITEM_BARCODES.md`, `docs/TRANSLATING.md`, `docs/shelf-label-printing.md`
  - 115 modified files under `languages/` plus server wording catalogs
  - new research/design docs and feature docs listed in `docs/FORK_DIVERGENCE.md`
- **Data written and sync classification:** no runtime data itself; it declares classifications for `purchase_orders`/`sku_schemes`/`item_types` as `branch`, `branches` as existing `global`, and `sku_scheme_counters`/`setup_submissions`/`install_state` as `local`.
- **Settings introduced:** none directly. It is the registration layer for settings and destinations owned by the modules above.
- **Permissions used:** none directly; route modules own enforcement.
- **External dependencies:** none.
- **Test coverage pointers:** `tests/sync-classification.test.js`, `tests/public-routes.test.js`, `tests/module-js-mapped.test.js`, translation coverage tests.
- **Known limitations / maintenance notes:**
  - The private Gateway and sync-agent are not in this checkout. Do not claim end-to-end deployment until their collection lanes and shipped installers are verified together.
  - `docs/FORK_DIVERGENCE.md` says 167 modified files while the reviewed delta has 170 and omits `api/src/constants/runtime.constants.js`, `api/src/db/migrations/index.js`, and `api/tests/unit/repositories/purchase-order.repository.test.js` from the modified list; update it in the same commit as future upstream-touching changes.
  - `frontend/pages_html_map.json` and `frontend/pages_css_js_map.json` currently lack trailing newlines after the fork edits; trivial, but keep generated diffs clean.
  - Universal search aliases are present for major destinations/settings (`Bulk add items`, purchase-order intake and inventory settings). The older `#/quickitems` quick-add destination is still linked but not registered; see findings. Recheck after every route rename.

## 11. Sale-completion receipt truthfulness

- **Architecture grade: B** - the round-7 changes are small, well-placed corrections inside upstream-owned receipt files: the completion screen renders the sale that actually completed, and both print engines derive a truthful payment status. The underlying upstream architecture (two parallel receipt renderers plus a designer) is unchanged and remains the larger maintenance cost.
- **Purpose:** the customer receipt - previewed or printed, thermal or A4 - must tell the truth about payment, must carry the sale's line items, and must never leak internal sentinel values or internal-report phrasing.
- **Files owned:**
  - specification: [specs/receipt-print.md](specs/receipt-print.md) (`RCP-###`)
  - fork parts of `frontend/static/script/js/core/tender-receipt.js`, `frontend/static/script/js/core/receipt-designer.js`, `frontend/static/script/js/modules/js/sales_view.js`, `frontend/modules/sales_write.html`
- **Data written and sync classification:** none. The module reads sale and branch records that already synchronize through existing lanes; it writes nothing.
- **Settings introduced:** none. Operator customization of header/footer text and designer layout is upstream behavior this module preserves.
- **Permissions and routes:** no new routes; the sale-completion screen and print paths keep their existing sale permissions.
- **External dependencies:** none beyond the browser/jQuery stack the upstream print path already uses.
- **Upstream files touched:** `tender-receipt.js`, `receipt-designer.js`, `sales_view.js`, `sales_write.html` - all upstream-owned; keep the edits minimal for rebase hygiene.
- **Test coverage pointers:** `tests/receipt-completion.test.js` (RCP-001/002/004 regression coverage), plus existing `tests/tender-receipt-preview.test.js`, `tests/receipt-designer.test.js`, `tests/escpos-receipt.test.js`.
- **Known limitations / maintenance notes:**
  - The legacy templates and the receipt designer are parallel renderers; a payment-status fix must always be applied in both. `renderSaleDocument` in `sales_view.js` mutates its template clone, so completion rendering depends on a fresh template copy per render.
  - Upstream stores the misspelled status `Partialy Paid` in sale records; both renderers canonicalize it to the language-pack spelling at print time. Do not "fix" the stored value - historical sales carry it.
  - The live-cart (pre-payment) preview intentionally shows no payment rows; only a completed sale (one with a `sales_id`) may print a payment status.

## 12. Sale business-date invariant

- **Architecture grade: B** - one small parsing helper owns the timezone boundary, while the upstream sale orchestrator remains large but only receives a surgical call-site change.
- **Purpose:** store every sale business date as the intended branch-local sale moment exactly once, independent of server and browser timezone.
- **Files owned:**
  - `api/src/helpers/sale-business-date.js`
  - fork parts of `api/src/services/sale.service.js`
  - specification: [specs/sale-business-date.md](specs/sale-business-date.md) (`SBD-###`)
- **Data written and sync classification:** existing `sales` (`branch`) document fields only: `date`, `created_date`, `updated_date`, `settled_at` and `order_date`. No new collection, field or sync lane.
- **Settings introduced:** none; the existing branch `time_zone` is authoritative.
- **Permissions and routes:** no new route. Existing sale create/update/return permissions and restaurant settlement semantics are unchanged.
- **External dependencies:** existing `moment-timezone` package.
- **Upstream files touched:** sale service and its unit test file.
- **Test coverage pointers:** `api/tests/unit/helpers/sale-business-date.test.js`, targeted cases in `api/tests/unit/services/sale.service.test.js`, return-date assertion in `api/tests/business-return.integration.cjs`.
- **Known limitations / maintenance notes:**
  - Historical misdated rows are operator-assisted repair only; do not add a migration that infers direction solely from the branch offset.
  - Sale-history filtering/report boundary redesign is outside this write-path fix.
