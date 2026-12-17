# Fork module registry

Standing registry for the posnic-customization fork. Update the module section in the same commit that changes the module; do not let this file become a separate history lesson. Requirement tracking and spec-first workflow rules live in [SPEC_WORKFLOW.md](SPEC_WORKFLOW.md) and [specs/](specs/).

Modules land one per port pull request. This registry currently covers the business-catalog slice; later port PRs (startup wizard, SKU schemes, purchase intake, bulk item add, receiving pricing, HSN/GST) append their own sections in the same format.

## How to read the grades

- **A** - narrow responsibility, explicit inputs, easy to test, consistent with upstream conventions.
- **B** - mostly cohesive; limited hidden coupling or size is justified by the surrounding codebase.
- **C** - useful boundaries but too many responsibilities, important hidden coupling, or awkward test seams.
- **D** - god-object or unsafe coupling that should be split before further feature growth.

Grades are architecture grades, not a judgment of product value. A module can be well tested and still earn C because it owns too much.

**Sync classification legend.** `branch` and `global` refer to lanes in `api/src/sync/collections.json`; `local` means explicitly installation-local; `static` means shipped reference data; `existing lane` means the fork writes new fields into a collection that already synchronized. The public checkout does not contain the private Gateway or sync-agent sources, so POS-side classification is verified locally but end-to-end delivery through those components is not proven here.

## 1. Business catalog, item types and catalog seeding

- **Architecture grade: C** - the service has one clear job and accepts an injectable database in key paths, but it bypasses repository/domain write paths for three collections, keeps static data in a hidden module cache, seeds non-transactionally, and its name-based idempotency does not survive multi-installation convergence.
- **Purpose:** provide retail verticals, subcategories, variant axes, item types, default HSN/tax hints and at most one vertical-level SKU override suggestion for later inventory setup.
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
  - `sku_schemes` (`branch`): classified with this slice because the item-type delete path deactivates type-specific overrides; the scheme engine that owns the collection arrives with the later sku-schemes port.
- **Settings introduced:** Inventory Settings -> Business catalog seeding tree and branch item-type list. No independent feature switch; applying a selected subcategory is the operator action.
- **Permissions and routes:** authenticated `GET /api/setup/catalog` and `GET /api/setup/item-types`; `POST /api/setup/seed-catalog` and `DELETE /api/setup/item-types/:id` require branch write.
- **External dependencies:** static committed JSON and MongoDB. The taxonomy itself has no live external dependency.
- **Upstream files touched:** `api/src/routes/index.js` (router mount), `api/src/sync/collections.json` (two lane decisions), inventory settings markup/script, `frontend/pages_css_js_map.json` (stylesheet registration), wording catalog and language packs.
- **Test coverage pointers:** `api/tests/business-catalog.integration.cjs`, `tests/catalog-seeding-settings.test.js`, `tests/setup-item-types-attributes.test.js`, `tests/item-type-delete.test.js`.
- **Known limitations / maintenance notes:**
  - Seeding is additive and case-insensitive by name; renamed operator records are deliberately respected.
  - Seeding is not transactional, though `GET /api/setup/catalog` checks branch-wide type presence and reports `newTypesAvailable`/`newTypeCount` so partial or version-expanded seeds remain selectable for additive completion.
  - Name-based idempotency is local to one database view. Two independently offline installations can seed the same catalog rows and synchronize duplicates; the authority/convergence model must be fixed before treating offline reseeding as complete.
  - Shared type names across subcategories rely on exact-name reuse; each type code names exactly one type catalog-wide (locked by the integration test), so keep that invariant when editing the taxonomy.
  - The JSON taxonomy is large reference data. Keep it data-only and review upstream translation/search implications whenever it changes.
  - Until the sku-schemes port lands, `GET /api/setup/item-types` presents the catalog default template virtually for every type; the resolution seam is documented in the spec's open questions.
