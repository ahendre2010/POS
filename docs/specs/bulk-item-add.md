# Bulk item add and internal identifier specification

**Audience:** owner/maintainer of this fork. This documents the Quick Items/Bulk Item Add wiring and the shared item batch contract it uses.

Primary files:

- `frontend/modules/quick_items.html`
- `frontend/static/script/js/modules/js/quick_items.js`
- `frontend/static/script/js/modules/js/intake_type_engine.js`
- `api/src/services/item-intake-batches.js`
- `api/src/services/internal-identifiers.js`
- `api/src/services/internal-identifier-settings.js`
- `api/src/controllers/items.controller.js`
- Item write paths in `api/src/repositories/item.repository.js`

## Purpose

The upstream quick-item grid could add rows one at a time, but it did not know the fork's item types, SKU schemes or internal identifier policy. This feature wires the existing grid into the same server-side batch boundary used by purchase intake, so a list of fast-entered items either succeeds as a batch or reports row failures honestly.

It is catalog onboarding, not purchase intake: it writes items only. It does not create purchase orders, receivings or stock.

## User stories

- As a catalog operator, I can add several items in a spreadsheet-like grid without opening the full item form for each one.
- As the owner, generated SKUs/barcodes are visible before the write, not surprises afterward.
- As the owner, enabling generation is an explicit per-batch consent, not a server capability silently taking over.
- As the owner, retrying after a connection failure reuses the same batch identity rather than duplicating rows.
- As the maintainer, the same engine serves purchase intake and bulk add, so behavior stays aligned.

## UX surfaces

There are two related surfaces in `quick_items.js`:

1. **Bulk Item Add grid** — the fork-extended multi-row intake grid.
2. **Legacy quick add** — older row-at-a-time fallback retained for compatibility with older APIs.

The grid's fixed paste/visible column order is `name`, `selling_price`, `company_price`, `barcode`, `category`, `sku`, `unit`, `tax`, `mrp_price`, `supplier`. Name and selling price lead; the intake columns sit behind “More columns”. There is deliberately no quantity column because this path creates catalog rows only. Item type selection and scheme attributes are powered by `intake_type_engine`.

### SKU/barcode consent and mirror behavior

Branch policy is loaded from `inventory_internal_identifiers`:

```js
{
  enabled: true,
  generate_barcode: false,
  generate_sku: true
}
```

The checkboxes in the batch header are per-batch operator consent. They reset when a new batch starts. The server independently enforces the branch policy; a forged browser consent cannot generate a kind of identifier the branch disallows.

For SKU generation:

- blank SKU fields can be filled by `POST /api/items/generate-sku`;
- values are editable;
- operator edits remove the “generated” marker and are never overwritten;
- if the visible SKU column is hidden, the status column mirrors the generated suggestion until the row is saved or the operator edits the cell.

That mirror is deliberate: the generated identifier must be visible **before** the write even in compact layouts.

For barcode generation, the server can generate only during the batch write because the internal barcode is random rather than template-derived. The UI still records consent and displays authoritative returned barcode values after commit.

## Shared `intake_type_engine`

`frontend/static/script/js/modules/js/intake_type_engine.js` is intentionally host-neutral. It is “one engine, two doors”:

- purchase intake;
- bulk item add.

It owns:

- loading and caching `GET /api/setup/item-types`;
- invalidating that cache after catalog reseed;
- rendering type selects and free-text attribute inputs with datalists;
- deciding which attributes the effective SKU template asks for;
- suggesting display names from type/attributes where configured;
- calling `items/generate-sku` for blank SKU fields;
- reporting nonblocking generation failure state.

It does **not** own:

- grid rows or paste parsing;
- item writes;
- batch identity;
- generation consent;
- stock, purchase orders or receivings.

## Server batch endpoint

`POST /api/items/intake-batches` accepts a batch shaped like the browser payload below. The browser uses snake_case row keys (`row_key`) and top-level `batch_id`; the controller passes the batch id into the service as `batchId` internally:

```json
{
  "batch_id": "bulk-7e956d7f-…",
  "rows": [
    {
      "row_key": "r1",
      "name": "Notebook A4",
      "sku": "",
      "barcode": "",
      "selling_price": 45,
      "cost_price": 30,
      "mrp_price": 50,
      "category": "Stationery",
      "unit": "piece",
      "tax": "GST 12%",
      "item_type": "665f…",
      "attributes": { "brand": "Classmate" },
      "generate": { "sku": false, "barcode": true }
    }
  ]
}
```

Maximum rows: **500**.

The response body is the batch contract itself, not the normal legacy wrapper:

```json
{
  "batch_id": "bulk-7e956d7f-…",
  "status": "created",
  "rows": [
    {
      "row_key": "r1",
      "status": "created",
      "item_id": "665f0d…",
      "itemid": "SHT-0001",
      "barcode_id": "21234567",
      "errors": [],
      "warnings": []
    }
  ]
}
```

Rejected rows use `status: "rejected"` and carry fielded `errors`. A validation rejection therefore has HTTP 400 but still has machine-readable row detail.

Controller behavior in `items.controller.js` is intentionally raw-contract oriented:

- validation/refusal → HTTP 400;
- success → HTTP 200;
- unexpected write failure → HTTP 500 with failure details where available.

The route requires item write. SKU generation additionally uses the same server generation permissions/policy as `/items/generate-sku` because generation is embedded in the write.

## `item-intake-batches.createBatch` semantics

The service validates ordinary input before the first write. It canonicalizes rows, resolves category/unit/tax/supplier references, applies generation policy, checks in-batch duplicates, checks catalog uniqueness and creates rows through the item write path.

Important exact service-input defaults:

```js
cost_price: blank/null/undefined -> 0
mrp_price:  blank/null/undefined -> selling_price
```

These defaults apply to the actual write, not merely preview text. This was fixed after round-4 QA exposed the null/blank mismatch. One important browser nuance: the current bulk grid builds numeric fields with `parseFloat(...) || 0`, so a blank optional numeric cell is sent as literal `0` rather than omitted. The fallback above is the server contract for absent/null/empty values; do not confuse the two layers.

For intake-created items the service passes:

- `inventory: true` — ordinary inventory tracking behavior;
- `available_quantity: 0` — no stock is created;
- `suppressItemCreationStockLog: true` — item creation must not become a stock movement;
- `intakeBatchId` and `intakeRowKey` — idempotency identity;
- `identifier_provenance` — operator/generated-internal origin as the batch service understands it. Caveat: a SKU generated live in the browser and then placed into the input is currently persisted as `operator`, because the final payload has a nonblank SKU and no trusted generated marker. Server-side random generation is marked generated; browser-assisted scheme generation provenance is a known unresolved round-4 defect.

Generated values:

- internal barcode: `2` plus 7 random digits;
- internal SKU: `9` plus 7 random digits;
- uniqueness is checked against existing catalog identifiers;
- blank SKU remains valid and the legacy item repository may assign its numeric `itemid` fallback.

## Batch id and retry semantics

The browser generates a batch id once per logical batch. It rotates after a definite completed/cleared answer. It does **not** rotate after:

- lost connection;
- partial failure;
- row-level rejection the operator intends to correct and retry.

That retention is required for idempotency. Rotating would make a retry look like a new batch and duplicate successfully written rows.

Rows already carrying the same `(license, branch, intakeBatchId, intakeRowKey)` are reused. The grid uses returned row outcomes to mark saved rows read-only and keep rejected rows editable.

## Legacy fallback

If an older API does not implement `/items/intake-batches`, the module falls back to the upstream row-at-a-time write. The UI says this is weaker: a failure halfway through the list leaves earlier rows written and there is no cross-row batch idempotency. The fallback exists for rolling upgrades, not as the preferred path.

## Validation and matching rules

The batch service shares the intake reference resolver and identifier uniqueness rules:

- row keys unique;
- names required for actual item rows;
- duplicate in-batch barcode/SKU/normalized-name are blocking;
- barcode and SKU uniqueness are branch scoped;
- exact references are resolved; blank references are valid; ambiguous/missing references are row errors rather than guesses;
- negative/nonfinite prices are invalid;
- generated values cannot overwrite typed/scanned values.

Unlike purchase intake, there is no supplier, quantity, purchase-order matching or review token. Rows are direct catalog creates; no `use-existing`/`attach-existing` decision flow exists here.

## Error behavior

Failures are row keyed and displayed on their physical rows. A refused batch does not clear typed input.

Partial failure is explicit. Rows already written are identified so retry can reuse them; rows rejected carry field-level errors. Do not describe the batch as an all-or-nothing transaction. Validation is before-write, but runtime write failures can still be partial.

## Settings and permissions

Settings live in the inventory module, not the Features switch grid. The branch policy endpoints are fixed item subroutes:

- `GET /api/items/internalIdentifierSettings` — item read permission; returns `{ values, canManage }`;
- `PUT /api/items/internalIdentifierSettings` — setting write permission; saves and returns the normalized values.

Branch setting shape is exactly:

```js
{
  enabled: input.enabled === true,
  generate_barcode: input.generate_barcode === true,
  generate_sku: input.generate_sku === true
}
```

Permissions:

- item write to use the grid and endpoint;
- item write/generation policy to request generated identifiers;
- setting write to change internal identifier settings; branch write to manage SKU schemes.

## Data written

Only `items` and existing reference collections are involved. No purchase order, receiving, stock movement or inventory adjustment is written by this feature.

Relevant item fields include ordinary upstream item fields plus fork metadata:

- `intake_batch_id`/`intakeBatchId` depending on repository normalization layer;
- intake row key;
- `identifier_provenance`;
- generated barcode/SKU values.

## Edge cases pinned by QA loops

- Hidden SKU column must still expose generated value through the status mirror.
- Per-batch generation consent must reset; reusing consent across batches silently would violate the opt-in model.
- Server policy beats client consent.
- Blank/null MRP falls back to selling price; blank/null cost becomes zero.
- The same engine must not write items itself, or purchase intake and bulk add would diverge.
- Older API fallback is weaker and must say so.
- Batch id survives network failure/partial failure but rotates after definite success.
- Operator-typed identifiers are never overwritten by generated suggestions.
- Bulk rows are item creates only; there is no implied stock count.

## Sync classification

- `items`: existing branch lane.
- `branches`: existing global lane carrying internal identifier settings.
- `item_types`, `sku_schemes`: branch lanes used for metadata/generation.
- No bulk-grid client state syncs; batch identity is stored on resulting items only.

Gateway and private sync-agent configuration is outside this checkout. POS-side collection classification alone does not prove end-to-end delivery.

## Known limitations

- Batch idempotency is protected by application reads inside a process-local write lock, not by complete database uniqueness indexes. Multi-process same-database installations can race.
- The random 2/9 identifier spaces are compact (8 digits). Collision retry handles ordinary use, but very large catalogs should be monitored.
- Numeric legacy `itemid` fallback can visually resemble a generated 9-prefix internal SKU even though collision checks prevent equal identifiers. Provenance fields help for server-generated values, but browser-generated SKU provenance is currently wrong as described above.
- The bulk grid does not review existing-item matches the way purchase intake does; it is a creation tool.
- Internal identifier settings currently require `setting.write`, but the standard role matrix has no first-class `setting` module. Owners/legacy store managers can pass through their bypass; delegated matrix-only administrators may be unable to save this control unless nonstandard access data exists. This is a known unresolved permission inconsistency from round-4 review.

## Tests

- `tests/bulk-item-intake.test.js` — shipped grid DOM, batch payloads, consent, mirror behavior, failure retention and fallback.
- `tests/quick-items.test.js` — legacy quick-item behavior and compatibility.
- `api/tests/item-intake-batches.integration.cjs` — server batch validation, generation, idempotency and provenance.
- `api/tests/sku-schemes.integration.cjs` — generation behavior consumed by the grid.
