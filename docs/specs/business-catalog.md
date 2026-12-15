# Business catalog specification

**Audience:** owner/maintainer of this fork. This document describes the seeded retailware taxonomy exactly as implemented.

Primary files:

- `api/src/data/business-catalog.json`
- `api/src/services/business-catalog.js`
- `api/src/controllers/setup.controller.js`
- `api/src/routes/setup.routes.js`
- `frontend/static/script/js/modules/js/item-settings-report.js`
- Inventory settings markup in `frontend/modules/settings_write.html`
- First-run consumption in `frontend/static/script/js/setup-wizard.js` and `api/src/services/install-wizard.service.js`

## Purpose

A retail shop should not have to invent its own basic taxonomy before it can enter stock. The catalog ships a data-only taxonomy of retail verticals, subcategories, item types, variant hints and India HSN/GST hints. The first-run wizard and Inventory Settings both use the same write path, so there is one way to seed.

The taxonomy is retailware-oriented and is deliberately broader than garment-only onboarding. It is reference data for operator selection, not a claim that every shop needs every type.

## User stories

- As a new shopkeeper, I can pick “Readymade Store” and receive the categories, item types and size/colour masters that make purchase intake useful immediately.
- As an existing shopkeeper adding a second line of business, I can reseed only newly selected subcategories without losing names or records I already edited.
- As the owner, I can see which subcategories are fully seeded and which have newly added types in a newer catalog version.
- As the fork maintainer, I can evolve the committed taxonomy by data version without rewriting operator-owned records.

## Shipped taxonomy shape

`api/src/data/business-catalog.json` currently has:

- `version: 3`
- `defaultSkuScheme: '{type}-{seq:4}'`
- `apparelSkuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}'`
- 7 verticals
- 72 subcategories
- 272 item-type entries (250 unique type names; some names recur across verticals)
- an 18-value hand-coded colour master with ambiguity-resistant codes such as Black/BK, White/WH, Navy/NV

Vertical summary at the time of writing:

| Vertical id | Subcategories | Item-type entries |
| --- | ---: | ---: |
| `garment-apparel` | 21 | 181 |
| `supermarket-daily-needs` | 15 | 29 |
| `mobile-machines-tools` | 13 | 24 |
| `sweetmarts-fnb` | 12 | 17 |
| `devotional-ngo` | 4 | 7 |
| `jewellery-lifestyle` | 6 | 13 |
| `custom-solutions` | 1 | 1 |

Representative item type in the JSON:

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

Meaning of the fields:

- `name` — operator-facing item type;
- `code` — short type fragment available to `{type}` in SKU templates;
- `variantFields` — attributes the type normally needs;
- `sizes` — values merged into the shared Size master when the type uses `size`;
- `hsn` — a hint only; it is not automatically written onto every item;
- `gstRule` — symbolic key into the curated GST guidance vocabulary, also a hint rather than a tax write.

## API contracts

### `GET /api/setup/catalog`

Authenticated. Returns `businessCatalog.listVerticals()` and then annotates each subcategory for the current branch when possible:

```json
{
  "type": "success",
  "message": "OK",
  "data": {
    "version": 3,
    "defaultSkuScheme": "{type}-{seq:4}",
    "schemaNotes": { "brand": "Brand is a universal free-text item attribute, not a separate multibrand-store data model. Every garment, apparel and footwear SKU scheme carries {brand}; a single-brand shop simply enters the same brand on every item, while a multibrand shop enters the brand of each line. Brand stays free text rather than a controlled variant master because shops cannot know every supplier brand in advance." },
    "verticals": [
      {
        "id": "garment-apparel",
        "label": "Garment & Apparel Stores",
        "suggestedSkuScheme": "{type}-{brand}-{colour}-{size}-{seq:3}",
        "subcategories": [
          {
            "id": "readymade-store",
            "label": "Readymade Store",
            "itemTypeCount": 10,
            "categories": ["Men's Wear", "Women's Wear", "Kids Wear"],
            "itemTypes": [
              {
                "name": "Shirt",
                "code": "SHT",
                "variantFields": ["brand", "size", "colour"],
                "hsn": "6205",
                "gstRule": "apparel-threshold"
              }
            ],
            "seeded": true,
            "newTypeCount": 2,
            "newTypesAvailable": true
          }
        ]
      }
    ]
  }
}
```

Seeded annotation logic is exact:

- the branch's `item_types` rows are grouped by `subcategory_id`;
- `seeded` means at least one row exists for that subcategory;
- `newTypesAvailable` means one or more item types now present in the catalog JSON are absent by case-insensitive trimmed name;
- a fully seeded subcategory is therefore distinguishable from “seeded before, but this catalog version added something.”

The unauthenticated wizard menu `GET /api/install/catalog` returns the static menu without branch annotation; see `startup-wizard.md`.

### `POST /api/setup/seed-catalog`

Requires authenticated branch write permission. Request:

```json
{ "subcategories": ["readymade-store", "supermarket"] }
```

Success response data is the service result:

```json
{
  "status": true,
  "catalog_version": 3,
  "applied": ["readymade-store"],
  "categories": {
    "created": 2,
    "existing": 1,
    "names": [
      { "name": "Men's Wear", "status": "created" },
      { "name": "Women's Wear", "status": "existing" }
    ]
  },
  "variants": {
    "created": 1,
    "existing": 1,
    "names": [
      { "name": "Size", "status": "created" },
      { "name": "Colour", "status": "extended" }
    ]
  },
  "itemTypes": {
    "created": 12,
    "existing": 3,
    "names": [{ "name": "Shirt", "status": "created" }]
  }
}
```

Validation/authorization errors:

- no branch write permission → 403;
- empty selection → 400 “Choose at least one business subcategory”;
- no matching catalog IDs → 400 “No matching catalog subcategories in the selection”;
- missing tenant database → 503.

### `GET /api/setup/item-types`

Authenticated. Returns up to 500 active branch item types sorted by name. Each row includes its stored fields plus computed scheme presentation:

```json
{
  "_id": "665f…",
  "name": "Shirt",
  "code": "SHT",
  "variant_fields": ["brand", "size", "colour"],
  "sizes": ["38", "40", "42"],
  "hsn": "6205",
  "gst_rule": "apparel-threshold",
  "subcategory_id": "readymade-store",
  "subcategory_label": "Readymade Store",
  "categories": ["Men's Wear"],
  "sku_scheme": "{type}-{brand}-{colour}-{size}-{seq:3}",
  "sku_scheme_scope": "subcategory",
  "attribute_fields": ["brand", "colour", "size"]
}
```

`attribute_fields` is the union of attributes mentioned by the effective SKU template and declared `variant_fields`. The endpoint does not lazily write schemes; if no persistent default exists it presents the catalog fallback virtually.

## What seeding writes

All writes are scoped by `license` and `branch_id`, use `del_status: 0`, carry `seeded_by: 'business-catalog'`, `catalog_version` and creation metadata.

### Categories

Collection: existing `categories`.

```js
{
  name,
  description: '',
  image: 'category.svg',
  branch_id,
  branch_name,
  license,
  del_status: 0,
  seeded_by: 'business-catalog',
  catalog_version,
  created_date,
  created_by
}
```

Only the union of category names in selected subcategories is considered.

### Variant masters

Collection: existing `variants`.

Only `size` and `colour` become controlled variant masters. Brand, model, flavour, pack-size and similar fields remain free attributes; the catalog deliberately does not create a master list of every brand a shop might stock.

- Size values are the union of selected item types' `sizes` arrays.
- Colour values come from the catalog's 18-entry `colourMaster`.
- If a master already exists, only missing values are appended to its `fields` array.
- Existing values are never renamed, reordered or removed.

### Item types

Collection: `item_types`.

```js
{
  name: 'Shirt',
  code: 'SHT',
  variant_fields: ['brand', 'size', 'colour'],
  sizes: ['38', '40', '42', '44', '46'],
  hsn: '6205',
  gst_rule: 'apparel-threshold',
  subcategory_id: 'readymade-store',
  subcategory_label: 'Readymade Store',
  vertical_id: 'garment-apparel',
  categories: ["Men's Wear", "Women's Wear", "Kids Wear"],
  branch_id,
  branch_name,
  license,
  del_status: 0,
  seeded_by: 'business-catalog',
  catalog_version,
  created_date
}
```

Types deliberately do **not** carry SKU templates. Scheme ownership lives in `sku_schemes`; see `sku-schemes.md`. Migration 006 removes obsolete embedded `item_types.sku_scheme` hints after promoting genuinely different ones where appropriate.

## Additive reseed and never-overwrite contract

The idempotency key is an exact, case-insensitive name match inside the license/branch wall:

```js
name: { $regex: '^escaped-name$', $options: 'i' },
del_status: { $nin: [1, '1', true] }
```

Consequences:

- Running the same seed twice creates nothing the second time.
- A shop that renamed a seeded type/category keeps its rename; the original name may be seedable again only if the old name no longer exists under the exact-name test.
- Existing records are not updated to new codes, HSN hints, GST rules, categories or variant lists.
- Existing variant masters may be **extended** with missing values; they are not overwritten.
- Catalog version changes do not trigger automatic mutation. They only make the settings tree show new types as available.
- The same type name in two verticals is one local item type by name. This is intentional reuse but means cross-vertical collisions need review when editing the taxonomy.

## Concurrency and transactional boundaries

`applyCatalog` wraps `applyCatalogUnlocked` in the shared license-scoped write lock (`api/src/utils/item-barcodes.js`). The lock serializes concurrent seeding on one Node process.

A collection-wide case-insensitive unique index was deliberately rejected because legacy databases may contain hand-entered case-variant or soft-deleted duplicates; building such an index could fail or force destructive merges.

Seeding is not transactionally atomic across categories, variants and item types. A crash can leave a partial seed. The additive contract makes retry safe on one installation because existing rows are recognized by name.

## Settings UX

Inventory Settings owns the **Business catalog** tab. It renders the same vertical/subcategory tree shape as the wizard. Fully seeded boxes are checked/disabled; partially or newly expandable seeds remain selectable. Applying the selection posts to `/api/setup/seed-catalog`.

There is no independent Features-card switch. The operator action is applying a subcategory, not toggling a module.

## Edge cases pinned by QA/review

- Reseeding after a catalog-version expansion must not falsely report “nothing to do” merely because one old type exists; `newTypeCount` and `newTypesAvailable` were added for that.
- Vertical-level selection in the wizard is a bulk gesture only; subcategory ids are the real payload.
- Variant seeding must not overwrite a shop's Size/Colour master; it appends only missing values.
- Catalog seeding does not copy SKU templates onto types and does not rewrite SKU policy.
- Typeahead data must refresh after seeding. `intakeTypeEngine.invalidate()` exists because otherwise a sitting page never meets newly seeded types without reload.
- Seeding uses exact names, not fuzzy matching. Similar but non-identical names can coexist.

## Sync behavior and known limitations

Sync classification in `api/src/sync/collections.json`:

- `categories`: existing branch lane;
- `variants`: existing branch lane;
- `item_types`: branch lane;
- `branches`: existing global lane for branch metadata.

The static JSON file itself ships with the application and is not synchronized business data.

Important limitation: local additive idempotency does **not** solve multi-installation convergence. Two offline installations can both seed “Shirt”, receive different ObjectIds, and synchronize duplicate categories/variants/item types. There is currently no stable seed key plus merge/remap protocol and no cloud-authoritative seeding gate. Treat independent offline seeding as an unresolved fork limitation, not as a completed sync-safe workflow.

Other limitations:

- The taxonomy is static committed data. Updating it requires a release/build, not a live download.
- HSN/GST fields are hints for operator understanding and intake UX; they are not tax advice and not automatic item tax writes.
- Duplicate lookup/write protection is process-local plus additive retry, not a database uniqueness guarantee.
- Seeding writes directly to collections rather than going through upstream repository/domain write paths. This is deliberate in current code but important when upstream write behavior changes.

## Tests

- `api/tests/business-catalog.integration.cjs` — real in-memory MongoDB seeding, additive repeat behavior, variants and item types.
- `tests/catalog-seeding-settings.test.js` — settings tree rendering, seeded/new-type states and posting behavior.
- `tests/setup-item-types-attributes.test.js` — effective item type/scheme attribute presentation.
- `tests/setup-wizard.test.js` — wizard catalog tree and vertical cascade behavior.
