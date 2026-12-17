# Business catalog specification

- **Requirement prefix:** `BC-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/data/business-catalog.json`
  - `api/src/services/business-catalog.js`
  - `api/src/controllers/setup.controller.js`
  - `api/src/routes/setup.routes.js`
  - `frontend/static/script/js/modules/js/item-settings-report.js`
  - Inventory settings markup in `frontend/modules/settings_write.html`
  - First-run wizard consumption arrives with the later startup-wizard port (`SW-###`); the seeding endpoints here are the single shared path it will use.

## 1. Purpose and problem statement

A retail shop should not have to invent its basic taxonomy before entering stock. The business catalog ships a data-only taxonomy of retail verticals, subcategories, item types, variant hints, and India HSN/GST hints. Inventory Settings uses the additive seeding path so shops can start quickly and expand later without losing operator-owned edits; the first-run wizard (a later port) will consume the same path rather than growing its own.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                       | Status     | Verification                                                               |
| -------- | --------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------- |
| `BC-001` | Data-only versioned retail taxonomy served to inventory settings                        | `verified` | `api/tests/business-catalog.integration.cjs`                                  |
| `BC-002` | Additive, never-overwrite seeding for categories, variant masters, and item types | `verified` | `api/tests/business-catalog.integration.cjs`                               |
| `BC-003` | Branch-wide seeded and new-types-available status annotation on catalog menu      | `verified` | `tests/catalog-seeding-settings.test.js`, commit `7dc743e3`                |
| `BC-004` | Read-only item-types endpoint with catalog-default scheme/attribute presentation | `verified` | `tests/setup-item-types-attributes.test.js`                                |
| `BC-005` | Controlled Size/Colour variant masters while keeping Brand free-text              | `verified` | `api/tests/business-catalog.integration.cjs`                               |
| `BC-006` | Inventory Settings catalog tree                                             | `verified`  | `tests/catalog-seeding-settings.test.js`                                   |
| `BC-007` | Branch-write authorization and serialized seeding writes                          | `verified` | `api/tests/business-catalog.integration.cjs`                               |
| `BC-008` | Delete unused item types (and catalog-seeded rows) with usage-count guard         | `verified` | `tests/item-type-delete.test.js`, round-7 browser QA                       |

---

### `BC-001`: Data-only versioned retail taxonomy shared by wizard and settings

- **Status:** `verified`
- **Requirement:** The taxonomy lives in committed static JSON (`api/src/data/business-catalog.json`) with a catalog version, verticals, subcategories, item types, colour master, and HSN/GST hints, served through one service to Inventory Settings (and, once ported, the setup wizard).
- **Acceptance criteria:**
  - `GET /api/setup/catalog` (authenticated) reads the static taxonomy. The pre-setup `GET /api/install/catalog` copy arrives with the startup-wizard port.
  - HSN and GST rule fields remain reference hints and are never automatically written onto items.
- **Verification:** `api/tests/business-catalog.integration.cjs`

### `BC-002`: Additive, never-overwrite seeding for categories, variant masters, and item types

- **Status:** `verified`
- **Requirement:** Seeding inserts only missing categories and item types (case-insensitive exact name match per branch) and appends only missing values to Size/Colour variant masters without modifying existing operator records.
- **Acceptance criteria:**
  - Re-running the same seed creates zero duplicates.
  - Operator-renamed or edited categories, item types, and variant values are never overwritten.
  - Seeding never copies SKU templates onto `item_types` documents.
- **Verification:** `api/tests/business-catalog.integration.cjs`

### `BC-003`: Branch-wide seeded and new-types-available status annotation on catalog menu

- **Status:** `verified`
- **Requirement:** `GET /api/setup/catalog` annotates each subcategory with `seeded`, `newTypeCount`, and `newTypesAvailable` by checking item-type presence across the whole branch (not only under the subcategory that first seeded a shared type name).
- **Acceptance criteria:**
  - Shared type names (e.g. `Kurta` across `mens-clothing` and `mens-ethnic-wear`) are recognized as already present branch-wide so fully seeded shops do not show phantom "new types available" badges.
  - A subcategory whose catalog types were all already present branch-wide is complete even when those rows predate seeding and carry no `subcategory_id`; the tree never invites an endless zero-row retry.
  - Genuine catalog-version additions report `newTypesAvailable: true` with accurate `newTypeCount`.
- **Verification:** `tests/catalog-seeding-settings.test.js`, commit `7dc743e3`

### `BC-004`: Read-only item-types endpoint with catalog scheme/attribute presentation

- **Status:** `verified`
- **Requirement:** `GET /api/setup/item-types` returns active branch item types with the catalog-default `sku_scheme` presentation, `sku_scheme_scope`, and `attribute_fields` without performing lazy database writes or probing a future scheme engine.
- **Acceptance criteria:**
  - `attribute_fields` is the union of attributes in the catalog-default SKU template and declared `variant_fields`.
  - Endpoint returns up to 500 active branch item types sorted by name and writes nothing.
- **Verification:** `tests/setup-item-types-attributes.test.js`

### `BC-005`: Controlled Size/Colour variant masters while keeping Brand free-text

- **Status:** `verified`
- **Requirement:** Only `Size` and `Colour` are seeded as controlled variant masters; `Brand` remains a free-text item attribute rather than a closed master list.
- **Acceptance criteria:**
  - Seeding creates/extends `Size` (union of selected types' `sizes`) and `Colour` (from `colourMaster`) only.
  - No `Brand` variant master is seeded (typeahead suggestions for previously used brands are specified separately in `PI-014` / `BA-010`).
- **Verification:** `api/tests/business-catalog.integration.cjs`

### `BC-006`: Inventory Settings catalog tree

- **Status:** `verified`
- **Requirement:** Inventory Settings exposes the Business Catalog tab (not a Features-card toggle).
- **Acceptance criteria:**
  - Fully seeded subcategories show checked/disabled; partially seeded or newly expandable subcategories remain selectable.
  - Successful seeding refreshes the Business Catalog tab's own tree and result summary.
- **Verification:** `tests/catalog-seeding-settings.test.js`

### `BC-007`: Branch-write authorization and serialized seeding writes

- **Status:** `verified`
- **Requirement:** `POST /api/setup/seed-catalog` requires branch write permission, validates non-empty matching subcategory selections, and serializes writes inside the shared license-scoped write lock.
- **Acceptance criteria:**
  - Missing branch write returns 403; empty or unmatched subcategory selections return 400.
  - Concurrent seeding calls on one Node process serialize cleanly.
- **Verification:** `api/tests/business-catalog.integration.cjs`

### `BC-008`: Delete unused item types (and catalog-seeded rows) with usage-count guard

- **Status:** `verified`
- **Requirement:** Administrators can delete an item type (including catalog-seeded item-type rows) from Inventory Settings when zero active items reference it, with the current referencing item count displayed before and during the action; rows referenced by one or more active items must be refused cleanly.
- **Acceptance criteria:**
  - `GET /api/setup/item-types` (or a dedicated settings listing payload) includes the active referencing item count (`usage_count` / `item_count`) per item type in the current license/branch so the operator sees which rows are unused (`0 items`) vs in use (`N items`).
  - A delete endpoint (e.g. `DELETE /api/setup/item-types/:id`, requiring branch write permission and scoped to license/branch) checks live item references inside the write lock:
    - when `0` active items reference the item type, it soft-deletes the row (`del_status: 1`) using the established tombstone convention so sync propagates deletion cleanly; no SKU-scheme override cleanup is claimed because that engine and collection are outside this slice;
    - when `>= 1` active items reference the item type, it refuses deletion with HTTP 409 and a clear message naming the referencing item count.
  - Inventory Settings displays the usage count beside each item type and enables the Delete action only when usage count is `0` (with clear disabled/explanatory state when `> 0`).
  - Deleting a catalog-seeded item type updates catalog menu annotations honestly (the subcategory may again show that type as seedable if the operator chooses to re-add it later, without automatically re-seeding it).
- **Verification:** `tests/item-type-delete.test.js` (in-memory MongoDB: unused delete tombstones, name-inference refusal with count, explicit-field refusal, `usage_count` presentation, permission denial, no cascade), round-7 browser QA on the Business catalog settings tab: `Bra` showed `1 items` with the Delete button disabled and titled, unused types showed `0 items` with Delete enabled; deleting `Camisole` removed it from the list immediately; `DELETE /api/setup/item-types/<bra>` returned HTTP 409 `"Bra" is used by 1 item in this branch and cannot be deleted.`

## 3. Non-goals

- Catalog seeding does **not** automatically overwrite or migrate existing operator-edited categories, item types, or variant masters when `catalog_version` increments.
- Catalog seeding does **not** create a controlled master list of supplier brands.
- Catalog seeding does **not** write HSN codes or GST tax rates onto items automatically.
- Catalog seeding does **not** integrate with a future intake-engine type cache; no such engine exists in this branch, so cache invalidation is out of scope until that integration exists.
- Deleting an item type (`BC-008`) must **never** cascade-delete or orphan existing active catalog items.

## 4. Open questions

1. **Scope of "catalog-seeded rows" for `BC-008`:** `BC-008` covers `item_types` deletion with usage-count guard. Should unused catalog-seeded `categories` or `variants` also surface a similar unused-delete helper inside the Business Catalog tab, or stay managed on their existing Categories/Variants pages?
2. **Item-type reference matching (`BC-008`):** Resolved in round 7 — items currently carry no persisted type link on legacy rows, so usage counting combines (a) explicit `item_type` / `item_type_id` fields matching the type id or name where present, and (b) the established leading-name-token inference the legacy SKU repair already uses (`<Type> <brand> …` with a `[\s-/]` word boundary). The inference deliberately over-counts rather than under-counts; the residual gap (an operator-renamed item that no longer starts with its type name) is a known limitation — see `## 5.5`.
3. **Offline multi-installation seeding convergence:** Two offline installations seeding the same subcategory independently currently create distinct ObjectIds that sync as duplicates. Should future work introduce deterministic seed IDs or a cloud-authoritative seeding gate?

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch, including round 7 (`BC-008`)._

### 5.1 Shipped taxonomy shape

`api/src/data/business-catalog.json` currently has:

- `version: 3`
- `defaultSkuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}'`
- `apparelSkuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}'`
- 7 verticals, 72 subcategories, 272 item-type entries (250 unique type names)
- 18-value hand-coded `colourMaster` with ambiguity-resistant codes (e.g. Black/BK, White/WH, Navy/NV)

Data-quality decisions baked into the taxonomy:

- **One code, one type.** A type code names exactly one type across the whole catalog (locked by `api/tests/business-catalog.integration.cjs`). Cross-vertical collisions where unrelated types shared a code were corrected: Fish `FIS` (was `FSH`, colliding with Formal Shirt), Fruit `FRU` (was `FRT`, colliding with Fertilizer), Camphor & Wicks `CMW` (was `CMP`, colliding with Computer Part), Milk Product `MLP` (was `MLK`, colliding with Milk). Codes are stable compact taxonomy identifiers and would become SKU prefixes if a scheme engine is introduced later, so the collision is a data defect rather than dead text.
- **Repeated type names across subcategories are intentional sharing, not duplicates.** The same type (e.g. `Kurta` in `mens-clothing` and `mens-ethnic-wear`) appears in each subcategory where a shopkeeper would look for it, with an identical definition; seeding dedupes by name so exactly one branch row results.
- **Twelve generic catch-all types deliberately carry no HSN hint** (`Grocery Item`, `Packaged Food`, `Personal Care`, `Household Item`, `Organic Product`, `Gift Item`, `Packed Food`, `Frozen Food`, `Pet Accessory`, `Decor Item`, `Pooja Article`, `Pooja Kit`): each spans many HSN chapters, so any single hint would be wrong rather than helpful and the operator classifies the actual item. Every specific type carries a hint. The exact list is locked by the integration test so an accidental omission on a specific type fails loudly.

| Vertical id               | Subcategories | Item-type entries |
| ------------------------- | ------------: | ----------------: |
| `garment-apparel`         |            21 |               181 |
| `supermarket-daily-needs` |            15 |                29 |
| `mobile-machines-tools`   |            13 |                24 |
| `sweetmarts-fnb`          |            12 |                17 |
| `devotional-ngo`          |             4 |                 7 |
| `jewellery-lifestyle`     |             6 |                13 |
| `custom-solutions`        |             1 |                 1 |

Representative item type:

```json
{
  "name": "Shirt",
  "code": "SHT",
  "variantFields": ["brand", "size", "colour"],
  "sizes": ["38", "40", "42", "44", "46"],
  "hsn": "6205",
  "gstRule": "apparel-threshold"
}
```

### 5.2 API contracts

- `GET /api/setup/catalog` (authenticated; the static taxonomy is intentionally broad reference data): returns `businessCatalog.listVerticals()`, annotated per subcategory only for users with branch read permission with `seeded`, `newTypeCount`, and `newTypesAvailable`. Presence checks active branch `item_types` by case-insensitive trimmed name across the whole branch (`7dc743e3`).
- `POST /api/setup/seed-catalog` (branch write): accepts `{ "subcategories": ["readymade-store", ...] }` and returns `{ status, catalog_version, applied, categories, variants, itemTypes }` with created/existing/extended counts and names. Errors: 403 no branch write or missing/malformed license+branch context, 400 empty/unmatched selection, 503 missing tenant DB.
- `GET /api/setup/item-types` (authenticated, branch read permission, exactly scoped by valid license and branch): returns up to 500 active branch item types sorted by name with the catalog-default `sku_scheme`, `sku_scheme_scope`, `attribute_fields`, and the live `usage_count` per type (`BC-008`).
- `DELETE /api/setup/item-types/:id` (branch write, `BC-008`): inside the shared license-scoped write lock, re-counts active items referencing the type — explicit `item_type`/`item_type_id` fields plus the leading-name-token inference — and (a) refuses with HTTP 409 naming the live count when any item references it, or (b) soft-deletes the row (`del_status: 1` tombstone so sync propagates). Never cascades to items or writes speculative future scheme rows. A deleted catalog-seeded type no longer counts as present in the catalog menu annotations, so its subcategory offers it as seedable again without reseeding anything automatically.

### 5.3 What seeding writes

Item-type persistence is owned by `api/src/models/item-type.model.js` and `api/src/repositories/item-type.repository.js`; `setup.controller.js` performs no direct collection reads or writes. The model declares tenant+branch name, subcategory, and `updated_date` sync indexes plus schema defaults. All writes are scoped by `license` and `branch_id`, use `del_status: 0`, and carry `seeded_by: 'business-catalog'`, `catalog_version`, and creation metadata:

- `categories`: exact-name union of categories from selected subcategories.
- `variants`: `Size` (union of selected types' `sizes`) and `Colour` (from `colourMaster`); appends only missing values to existing `fields` arrays.
- `item_types`: exact-name type documents without embedded SKU templates.

Idempotency is exact case-insensitive name match inside `(license, branch_id)` with `del_status: { $nin: [1, '1', true] }`.

### 5.4 Concurrency, settings UX, and sync classification

- `applyCatalog` wraps `applyCatalogUnlocked` in the process-local license-scoped write lock (`api/src/utils/item-barcodes.js`). Seeding is non-transactional across collections; additive retry is safe on one installation.
- Inventory Settings owns the **Business catalog** tab; no Features-card switch exists.
- Sync (`api/src/sync/collections.json`): `categories`, `variants`, `item_types` (`branch` lanes); `branches` (`global`); static JSON is not synced. Every catalog write and item-type tombstone stamps `updated_date` so the branch checkpoint walker can observe create/update/delete. This slice itself does not delete categories or variants; their pre-existing module lifecycles remain outside the catalog delete path, while the item-type tombstone introduced here is regression-tested. The private Gateway scope map and signed sync-agent payload are not present in this public checkout and were not modified or execution-verified here; live cloud-to-till/till-to-cloud delivery remains a release handoff verification, not something this PR can claim.

### 5.5 Known limitations

- Local name-based idempotency does not prevent duplicate synced rows if two offline installations seed the same subcategory independently.
- Taxonomy is static committed data requiring a release to update.
- HSN/GST fields are operator hints only, not automatic item tax writes.
- Category and variant seeding remain composer-owned additive writes in `services/business-catalog.js`; item-type shape, indexes, checkpoint fields, reads, usage counts, and tombstones are owned by the item-type model/repository/service rather than the controller.
- The `GET /api/setup/item-types` scheme presentation is intentionally only the virtual catalog default in this slice. No hidden `services/sku-schemes` require seam, override-resolution path, or `sku_schemes` write is kept as dead machinery; a future scheme engine must introduce its own owned behavior and sync classification explicitly.
- `api/src/data/gst-rate-table.json` ships as data-only reference so the taxonomy's `gstRule` hints resolve; the HSN/GST suggestion engine that consumes it is a later port.
- `BC-008` usage counting leans on the intake naming convention (`<Type> …`) for items written before any explicit type link existed: an item the operator renamed so it no longer starts with the type name is invisible to the count. Counting itself is an exact MongoDB `countDocuments` query with no result cap, verified past the former 100,000-row scan boundary; the remaining inference gap is a future schema change persisting `item_type` on items, not a bounded-scan problem.

### 5.6 Tests

- `api/tests/business-catalog.integration.cjs` — in-memory MongoDB seeding, additive repeat behavior, variants and item types.
- `tests/catalog-seeding-settings.test.js` — settings tree rendering, seeded/new-type states and posting behavior.
- `tests/setup-item-types-attributes.test.js` — catalog-default item type/scheme attribute presentation.
- `tests/item-type-delete.test.js` — `BC-008` delete-if-unused guard, sync-checkpoint tombstone deletion, exact usage-count presentation beyond the former scan cap, and permission checks.
- `tests/setup-catalog-scope.test.js` — fail-closed tenant context, cross-license/cross-branch isolation, branch-read authorization, and bounded static-catalog access.
- `tests/item-type-model.test.js` — item-type schema shape, defaults, tenant indexes, and sync timestamp ownership.
