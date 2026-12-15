# SKU scheme engine specification

**Audience:** owner/maintainer of this fork. This documents the implemented scheme system, including where it intentionally differs from a simple global counter.

Primary files:

- `api/src/services/sku-schemes.js`
- `api/src/services/sku-template.js`
- `api/src/services/sku-sequence-lanes.js`
- `api/src/services/sku-scheme-identity.js`
- `api/src/routes/sku-schemes.routes.js`
- `api/src/db/migrations/sku-scheme-backstops.js` (`005`)
- `api/src/db/migrations/sku-scheme-business-default.js` (`006`)
- SKU UI portions of `frontend/static/script/js/modules/js/item-settings-report.js`, `purchase_intake.js`, `quick_items.js` and `frontend/modules/settings_write.html`
- Shared browser engine: `frontend/static/script/js/modules/js/intake_type_engine.js`

## Purpose

The fork generates useful retail SKUs from a business-controlled template instead of relying only on Posnic's legacy numeric `itemid` fallback. A template can encode item type, brand, colour, size and a local sequence.

Generation is always a suggestion for a blank field. It never overwrites a typed or scanned SKU and never writes an item by itself.

## User stories

- As the owner, I can set one item-code pattern for the whole business.
- As the owner, I can add an exception for a subcategory or item type only when that line genuinely needs one.
- As an intake operator, I can choose an item type, fill its attributes, and receive an editable SKU suggestion without opening settings.
- As the owner, I know generated values are unique in the current local branch view; collisions burn sequence numbers instead of reusing an SKU.
- As the maintainer, I can upgrade older per-type scheme rows without losing sequence high-water marks.

## Resolution order

For a requested item type, `resolveScheme` in `api/src/services/sku-schemes.js` uses exactly this order:

1. active scheme whose `item_type` equals the requested type id;
2. active scheme whose `subcategory_id` equals the requested type's `subcategory_id` and whose `item_type` is null;
3. active business default, defined by both `item_type` and `subcategory_id` being null.

The item type's own `code` is still used for `{type}` even when a wider subcategory/default scheme supplies the template. Example: a Rice type with no override still renders with its own `RIC` type fragment under the business default.

If no persistent default exists, first generation/settings list lazily creates it under the shared write lock with the catalog fallback `{type}-{seq:4}`. `GET /api/setup/item-types` can present that fallback virtually without writing it.

## Template language

Implemented by `api/src/services/sku-template.js`.

Supported segments:

| Segment | Meaning | Fragment rule |
| --- | --- | --- |
| `{type}` | item type code | ambiguity-stripped alphanumeric code |
| `{brand}` | `attributes.brand` | uppercase alphanumeric, max 4 chars |
| `{colour}` | `attributes.colour` | seeded colour-master code when recognized, otherwise uppercase alphanumeric max 4 |
| `{size}` | `attributes.size` | uppercase alphanumeric, max 5 chars |
| `{seq:n}` | installation-local sequence | zero-padded to width `n`, width 1-8 |

Constant text may contain only letters, digits and dashes. Templates must contain exactly one `{seq:n}` segment.

Current validation rejects unknown well-formed tokens. `{type}-{nonsense}-{seq:2}` is not accepted. This was tightened after review because unknown tokens previously parsed as arbitrary attributes while the error text promised rejection.

Attribute normalization:

- whitespace and non-alphanumerics are removed;
- letters `O` and `I` are dropped wherever stripping leaves something, because printed tags cannot reliably distinguish O/0 and I/1;
- if stripping would empty the fragment, the original letters are retained;
- repeated separators caused by blank attributes collapse (`--` becomes `-`, edge dashes are removed);
- rendered output over 16 characters produces a warning, not an error.

Example:

```text
template:   {type}-{brand}-{colour}-{size}-{seq:3}
type code:  SHT
attributes: { brand: 'Nike', colour: 'Navy', size: 'M' }
sequence:   7
SKU:        SHT-NKE-NV-M-007
```

`Nike` becomes `NKE` because `I` is dropped. `Navy` becomes `NV` because the seeded colour master has that hand-chosen code.

## Data model

### `sku_schemes` — synchronized branch configuration

Representative business default:

```js
{
  _id: ObjectId('<deterministic 24-hex id>'),
  license: ObjectId('<license>'),
  branch_id: ObjectId('<branch>'),
  item_type: null,
  item_type_name: '',
  item_type_code: '',
  subcategory_id: null,
  subcategory_label: '',
  template: '{type}-{seq:4}',
  next_seq: 1,
  active: true,
  seeded_by: 'sku-scheme-default',
  created_date: Date
}
```

Representative subcategory override:

```js
{
  item_type: null,
  subcategory_id: 'readymade-store',
  subcategory_label: 'Readymade Store',
  template: '{type}-{brand}-{colour}-{size}-{seq:3}',
  active: true,
  seeded_by: 'manual-override'
}
```

Representative item-type override uses `item_type` as a **string** item-type id, plus denormalized `item_type_name` and `item_type_code`; `subcategory_id` is null.

`next_seq` remains on the document for mixed-version compatibility and as the one-time lane seed, but current allocation does not increment this embedded value after the lane exists. Treat it as inert legacy data once migration/allocation has run.

### `sku_scheme_counters` — installation-local sequence lanes

```js
{
  license: ObjectId('<license>'),
  branch_id: ObjectId('<branch>'),
  scheme_id: ObjectId('<scheme id>'),
  next_seq: 8,
  seeded_from: 'scheme-next-seq',
  created_date: Date,
  updated_date: Date
}
```

A lane is keyed `(license, branch_id, scheme_id)` and is explicitly local-only in `api/src/sync/collections.json`.

Why local: synchronizing one counter would be last-writer-wins. Two offline installations could allocate the same next value, lose one increment on convergence, and then re-hand already-used numbers systematically. Local lanes cannot prevent independent offline collisions, but they avoid guaranteeing re-collision. Collision handling remains burn-and-retry plus post-convergence health scanning.

## Deterministic scheme ids

`api/src/services/sku-scheme-identity.js` derives an ObjectId from SHA-256 of a logical key containing:

```text
sku-scheme
license
branch_id
business-default | item-type | subcategory
item_type (when present)
subcategory_id (when present)
```

The first 24 hex chars become the ObjectId. Therefore two installations independently creating the same logical default/override converge as the same document rather than duplicate configuration rows. This is convergence identity, not a security boundary.

## API contracts

The isolated router `api/src/routes/sku-schemes.routes.js` is mounted at `/items` before the legacy item router so fixed paths win over `/:id`. Authentication is per-endpoint, not router-wide, because the `/items` mount also carries public storefront/kiosk traffic to the legacy router.

### `GET /api/items/skuSchemes`

Requires item read. Response data:

```json
{
  "schemes": [
    {
      "id": "9f…",
      "scope": "default",
      "item_type": null,
      "item_type_name": "",
      "item_type_code": "",
      "subcategory_id": null,
      "subcategory_label": "",
      "template": "{type}-{seq:4}",
      "next_seq": 8,
      "active": true
    }
  ],
  "itemTypes": [
    {
      "id": "665f…",
      "name": "Shirt",
      "code": "SHT",
      "subcategory_id": "readymade-store",
      "subcategory_label": "Readymade Store"
    }
  ],
  "defaultScheme": { "scope": "default" },
  "canManage": true
}
```

`next_seq` is read from this installation's lane when present, otherwise falls back to the embedded legacy seed.

### `POST /api/items/skuSchemes`

Requires branch write. Creates exactly one explicit item-type or subcategory override; it is not for creating the default.

Request examples:

```json
{
  "item_type": "665f0d…",
  "template": "{type}-{brand}-{seq:4}",
  "active": true
}
```

or:

```json
{
  "subcategory_id": "readymade-store",
  "template": "{type}-{brand}-{colour}-{size}-{seq:3}",
  "active": true
}
```

Rules enforced:

- exactly one of `item_type` or `subcategory_id`;
- template must validate;
- target must exist in this branch;
- duplicate target override → 409;
- template identical to business default → 409 because no exception is needed;
- duplicate-key race → 409.

Response data: `{ scheme, warnings }`.

### `PUT /api/items/skuSchemes/:id`

Requires branch write. Body may update:

```json
{ "template": "{type}-{seq:4}", "active": true }
```

The target must exist in this license/branch. A non-default override cannot be changed to the exact business-default template; the API tells the operator to deactivate the override instead. Response is `{ scheme, warnings }`.

### `POST /api/items/generate-sku`

Requires item write. Request:

```json
{
  "item_type": "665f0d…",
  "attributes": {
    "brand": "Nike",
    "colour": "Navy",
    "size": "42"
  }
}
```

If the request carries a nonblank `sku`, the endpoint refuses: generation fills blank fields only.

Success response data:

```json
{
  "sku": "SHT-NKE-NV-M-007",
  "scheme_id": "9f…",
  "template": "{type}-{brand}-{colour}-{size}-{seq:3}",
  "sequence": 7,
  "warnings": []
}
```

Failure cases include:

- no item write permission → 403;
- no active governing scheme → error code `no-scheme`;
- repeated collision exhaustion after 25 attempts → `collision-exhausted`.

Generation allocates the sequence and checks item uniqueness inside the shared license-scoped write lock. Branch SKU uniqueness uses the same scope logic as intake matching. A collision burns that sequence value and retries; gaps are accepted.

## Browser generation and consent

The server never decides that the operator wanted generation. The host surface does.

- Internal identifier settings must be enabled on the branch.
- Each intake batch has fresh consent checkboxes; they reset after a completed/cleared batch.
- Generation fills only blank SKU/barcode fields.
- An operator edit marks the field as no longer generated and prevents overwriting.
- A generation failure is a row warning or quiet nonblocking state, never a reason to discard a typed SKU.

`frontend/static/script/js/modules/js/intake_type_engine.js` is the shared browser extraction. It loads item types once per page, renders free-text attribute inputs with datalists, computes suggested names, and calls `items/generate-sku`. It never writes items, never owns grid rows and never decides consent. Purchase intake and Bulk Item Add both consume it.

## Settings UX

Inventory Settings owns the **SKU schemes** tab. It is not a Features-card control. The page emphasizes the business default and makes subcategory/item-type exceptions explicit. Operators with item read can list effective schemes; managing them requires branch write.

## Migrations and schema version

`API_SCHEMA_VERSION` is currently **7** in `api/src/constants/runtime.constants.js` because database migrations shipped.

### Migration 005 — `sku-scheme-backstops`

- collapses duplicate scheme rows per license/branch/type, preferring the highest embedded `next_seq` and then the older row;
- creates best-effort unique indexes for schemes and sequence lanes;
- seeds each local counter lane once from embedded `next_seq`.

Index failures are logged and swallowed so a dirty legacy database can still boot; the write lock remains primary ordering.

### Migration 006 — `sku-scheme-business-default`

Implements the ownership model:

- guarantees one default per license/branch pair found in schemes/types;
- normalizes legacy ObjectId `item_type` values to strings;
- drops the obsolete 005 compound index that treated nullable targets incorrectly;
- removes active per-type rows identical to the default after folding their high-water sequence into the default lane;
- promotes uniform legacy embedded `item_types.sku_scheme` hints into one subcategory override when every type in that subcategory agrees;
- leaves non-uniform or inactive explicit rows as item-type overrides;
- preserves high-water marks in local lanes;
- unsets obsolete embedded hints from `item_types`;
- creates partial unique indexes for one default and one override per logical target.

Subcategory override rows are a schema-7 shape. Mixed-version fleets need coordinated rollout because versions before migration 006 cannot reliably distinguish a nullable-item-type subcategory override from the business default.

## Error behavior and edge cases pinned by QA

- Exactly one `{seq:n}` is mandatory; zero or two sequence segments fail validation.
- Unknown tokens now fail validation.
- Constants with spaces/special characters fail validation.
- Over-16-character generated SKUs return warnings but still generate.
- Typed SKUs are never overwritten by generation.
- Concurrent allocation on one installation is ordered by the write lock.
- Collision burns sequence values; gaps are intentional.
- Blank optional attributes collapse dashes instead of leaving malformed double separators.
- A read endpoint must not lazily write configuration; generation/seed paths own persistent creation.
- The route order matters: fixed `/items/skuSchemes` and `/items/generate-sku` must precede legacy `/items/:id`.

## Sync behavior and known limitations

`api/src/sync/collections.json` classifies:

- `sku_schemes`: branch;
- `item_types`: branch;
- `sku_scheme_counters`: local-only with an explicit explanation;
- `items`: existing branch lane for the final SKU value.

The POS-side classification is verified here, but the private Gateway and sync-agent are not present in this checkout. End-to-end multi-installation delivery is not proven until those lanes and the installer/agent rollout are verified together.

Known limitations:

- Two independently offline installations can still generate the same SKU before convergence because neither sees the other's items. Local lanes reduce systematic re-collision but do not provide global uniqueness.
- The write lock is process-local. Migration backstops help for scheme/counter identity, but distributed correctness still depends on database uniqueness and rollout topology.
- Migration index creation is best-effort; inspect production index-build failures before relying on it as a hard backstop.
- Item type rows can exist with same names across verticals; generation keys by type id, but operators may see similar names.
- Custom attributes beyond `brand`, `colour` and `size` are not accepted as template tokens under current validation.

## Tests

- `api/tests/sku-schemes.integration.cjs` — template validation, resolution, seeding, atomic allocation, collisions, branch boundaries, length warnings, route permissions and never-overwrite behavior.
- `api/tests/sku-schemes-route.cjs` — isolated route registration and permission behavior.
- `api/tests/sku-scheme-migration.integration.cjs` — migration 005.
- `api/tests/sku-scheme-business-default-migration.integration.cjs` — migration 006 consolidation and lanes.
- `tests/setup-item-types-attributes.test.js` — effective templates and attribute field presentation.
- `tests/catalog-seeding-settings.test.js` — settings consumption.
- `tests/purchase-intake-sku.test.js` — live generation behavior in purchase intake.
- `tests/bulk-item-intake.test.js` / `tests/quick-items.test.js` — shared-engine behavior in the bulk grid.
