# Purchase intake specification

**Audience:** owner/maintainer of this fork. This is the authoritative description of the typed/paste supplier-line intake currently implemented.

Primary files:

- `api/src/services/purchase-intake.js`
- `api/src/services/item-intake-batches.js`
- `api/src/services/intake-references.js`
- `api/src/controllers/purchase-orders.controller.js`
- `api/src/routes/purchase-orders.routes.js`
- `api/src/repositories/purchase-order.repository.js`
- `frontend/modules/purchaseOrders.html`
- `frontend/static/script/js/modules/js/purchase_intake.js`
- `frontend/static/script/js/modules/js/intake_type_engine.js`

## Purpose

Purchase intake is the fast door for a supplier invoice or packing list. It turns typed, pasted or keyboard-wedge-scanned rows into:

1. catalog items where needed; and
2. exactly one purchase order;

but **never into stock**. Stock is written only by the ordinary receiving flow after a person confirms physical quantities.

The central product rule is review-before-write: preview validates and matches without writing; commit re-runs the same server-side validation/matching and refuses a stale or edited review token.

## User stories

- As a receiving operator, I can paste spreadsheet rows from a supplier invoice rather than keying each catalog item manually.
- As a scanning operator, I can scan a crate row by row with a keyboard-wedge scanner and use Enter to advance.
- As the owner, I can see whether each row is new, an existing item, an attach-barcode decision, a conflict or an error before anything is written.
- As the owner, duplicate barcodes/SKUs/names are not silently merged.
- As the owner, retrying after a network drop cannot duplicate the items or purchase order from the same batch.
- As the owner, partial failure is named honestly and completed rows are reused on retry.

## UX flow

Entry point: `#/purchaseorders/new`, inside `frontend/modules/purchaseOrders.html`. The panel is not available when editing an existing order and is hidden for users without item write permission.

### Typed and paste modes

The grid's logical column order is:

```text
barcode, sku, name, quantity, cost_price, selling_price, mrp_price,
category, unit, tax, item_type
```

`item_type` is last only to preserve positional paste compatibility; it is not pasted. It is chosen per row. Quick typed mode visually moves the type/attribute cell near the row number and hides optional columns. Paste mode keeps spreadsheet order.

Paste format is the normal spreadsheet clipboard shape:

- rows separated by newlines;
- cells separated by tabs;
- commas are not delimiters;
- a one-column paste of barcodes creates one barcode row per line.

The cap is **500 rows**. The client mirrors the server cap. Rows over the cap are not hidden in the grid; they are refused at paste time with a message naming pasted, maximum and dropped counts and instructing the operator to split the invoice.

### Keyboard/scanner behavior

- Enter in a barcode cell moves to the next row's barcode cell and creates a row when needed.
- In typed mode, Enter walks visible inputs/selects/attribute inputs and sprouts the next row at the end.
- Physical row numbers are identities. Removing a row does not renumber survivors, because labels/physical pieces may already have been hand-numbered.

### Type and SKU assistance

Each row can choose a seeded item type. The shared `intakeTypeEngine` renders the attribute inputs required by the effective SKU scheme and/or variant metadata. Attributes are free text with datalist suggestions; they are not forced selects.

When SKU generation consent is on and required scheme attributes exist, the browser debounce-calls `POST /api/items/generate-sku`. The answer lands in the SKU input marked generated and remains editable. A typed or edited value is never overwritten. Failure is a row warning/nonblocking state.

### Review and commit UX

1. Operator clicks review.
2. Browser posts the payload to preview.
3. Server returns row statuses, references, errors/warnings, counts and `review_token`.
4. Browser renders the rows and decision buttons. Commit is disabled while any row is `error` or `needs-review`, supplier is not resolved, or no token exists.
5. Choosing a decision stores `resolution`/`existing_item_id` for that stable row key and immediately re-reviews.
6. Commit posts the same canonical payload plus `review_token`.
7. After successful commit the grid becomes read-only evidence. **Start a new batch** rotates the batch id and consent state.
8. The success panel offers purchase-order link, **Receive stock** and **Print labels**.

Any edit invalidates decisions/token and disables commit. A refused commit does not clear the grid; row-keyed server errors are pinned onto the matching numbered rows.

`beforeunload` is armed while uncommitted rows contain input. It cannot save data but prevents silent loss on refresh/navigation. A committed batch no longer warns.

## API contracts

Routes are deliberately registered before `/:id` in `api/src/routes/purchase-orders.routes.js`.

Both routes require purchase/receiving write permission and item write permission. Queries are scoped to license and current branch.

### `POST /api/purchaseOrders/intake/preview`

Representative request:

```json
{
  "batch_id": "pi-7e956d7f-5c56-4f68-9b6c-a4d0f18c2e21",
  "supplier": { "id": "665f…", "name": "ABC Traders" },
  "expected_date": "2026-12-20",
  "notes": "Invoice 114",
  "receive_now": false,
  "rows": [
    {
      "row_key": "r1",
      "name": "Tata Salt 1kg",
      "sku": "",
      "barcode": "8901234567890",
      "quantity": 24,
      "cost_price": 24,
      "selling_price": 28,
      "mrp_price": 30,
      "category": "Grocery",
      "unit": "piece",
      "tax": "GST 5%",
      "item_type": "665f…",
      "attributes": { "brand": "Tata" },
      "resolution": "auto",
      "existing_item_id": "",
      "generate": { "sku": false, "barcode": false }
    }
  ]
}
```

Canonicalization matters. The server trims strings, caps lengths, converts blank numerics to null, accepts only known resolutions, limits attributes to 20 entries and slices rows only for canonical inspection before enforcing the 500 cap. Anything that does not survive canonicalization is not part of the review token.

Success response wrapper is the normal `{ type: 'success', message, data }`; `data` is:

```json
{
  "ok": true,
  "batch_id": "pi-…",
  "review_token": "<sha256 hex>",
  "supplier": { "status": "existing", "id": "665f…", "name": "ABC Traders" },
  "rows": [
    {
      "row_key": "r1",
      "status": "create-item",
      "match": {
        "strategy": null,
        "item_id": null,
        "item_name": "",
        "ambiguous": false
      },
      "normalized": { "row_key": "r1", "name": "Tata Salt 1kg" },
      "references": {
        "category": { "status": "resolved", "id": "…", "name": "Grocery" },
        "unit": { "status": "resolved", "id": "…", "name": "piece" },
        "tax": { "status": "blank", "id": null, "name": "" }
      },
      "errors": [],
      "warnings": []
    }
  ],
  "counts": { "create": 1, "existing": 0, "errors": 0, "warnings": 0 }
}
```

Preview writes nothing.

### `POST /api/purchaseOrders/intake/commit`

Request is the preview payload plus:

```json
{ "review_token": "<token returned by preview>" }
```

Commit first re-runs preview. If the supplied token differs, it returns HTTP 409:

```json
{
  "type": "error",
  "message": "The review is stale or the rows changed - review again before committing.",
  "data": { "ok": false, "code": "review-mismatch" }
}
```

Other 400 codes include `rows-unresolved`, `supplier-required`, `supplier-missing` and `partial-failure`.

Success response data:

```json
{
  "ok": true,
  "batch_id": "pi-…",
  "purchase_order": { "id": "665f…", "po_id": "PO-000042" },
  "receiving": null,
  "receive_now": false,
  "receive_now_status": "not-requested",
  "rows": [
    {
      "row_key": "r1",
      "status": "created",
      "item_id": "665f…",
      "itemid": "SHT-0001",
      "barcode_id": "8901234567890"
    }
  ]
}
```

When `receive_now: true`, `receive_now_status` is `manual-receiving-required`, still with `receiving: null`. The browser opens the ordinary receiving overlay. Intake does not write a receiving because receiving currently has no batch-level idempotency key.

## Matching and validation rules

### Batch shape

- `batch_id`: 8-100 chars, letters/digits/dash/underscore only.
- row keys: unique, 1-80 chars.
- 1-500 rows.
- quantity must be finite and greater than zero.
- quantity above **10,000,000** is rejected as unrealistic. This upper guard was added after QA showed `1e+21` could pass a simple positive-number test.
- supplied cost/selling/MRP must be finite and nonnegative.
- blank cost defaults to zero in the item batch.
- blank MRP defaults to selling price in the item batch.
- rows creating an item require a valid nonnegative selling price. Existing-item rows keep the item's price.

### In-batch duplicates

Blocking errors, never merges:

- repeated barcode;
- repeated SKU;
- repeated normalized product name (trimmed, whitespace-collapsed, case-insensitive).

### Catalog matching order

For rows not explicitly resolved by the operator:

1. exact barcode in primary `barcode_id` or alternate `barcodes`;
2. exact SKU in `itemid`;
3. exact normalized name as a reviewable candidate only.

Items already created by the same batch are excluded from matching so retry does not change its own fingerprint.

Cross-identifier conflict: if barcode matches one item and SKU matches a different item, neither wins. The row is `needs-review` with a conflict object naming both items.

Name matches are always `needs-review`; the operator must confirm same product. A SKU match carrying an unknown barcode is also `needs-review`: it may be packaging change (attach alternate) or a genuinely different product.

### Explicit resolutions

Allowed `resolution` values are `auto`, `create-item`, `attach-existing`, `use-existing`.

For explicit existing-item decisions:

- `existing_item_id` must be a valid ObjectId;
- target is re-fetched server-side in current license/branch and not deleted;
- `attach-existing` requires a barcode;
- an already-present barcode is a warning;
- a barcode owned by another item is a blocking error;
- commit attaches only as an alternate entry in `barcodes`; primary manufacturer barcodes are never overwritten.

### Reference resolution

`category`, `unit` and `tax` use exact active-name resolution shared with the item batch service. Blank is valid. Supplied but missing or ambiguous values make a create row `needs-review`; the server never guesses the first match.

Supplier is stricter because purchase orders require one:

- supplier id is tried, then supplier name;
- branch supplier-sharing rules are respected;
- blank supplier → commit code `supplier-required` before writes;
- supplied but unresolved supplier → `supplier-missing` before writes.

## Review token semantics

The token is SHA-256 over canonical JSON containing:

- canonical payload;
- branch id;
- license id;
- per-row fingerprint.

Current per-row fingerprint is:

```text
<row status>:<matched item id or blank>
```

It is an accidental-mismatch guard, not a credential.

**Known limitation:** supplier identity and resolved category/unit/tax identity are not currently included in the fingerprint. Preview is also re-run before entering the write lock. A concurrent reference/match change can theoretically slip through in narrow races. See round-4 review P2 token-binding finding. Do not claim the token proves review of reference identity until this is strengthened.

## Commit write chain

Inside the shared license/branch-scoped write lock:

1. Look for an existing purchase order with this `intake_batch_id` in the branch/license wall. If found, reuse it.
2. Reuse items already carrying `(intake_batch_id, intake_row_key)` for this batch.
3. Process explicit `use-existing`/`attach-existing` rows. Attach-reviewed missing barcodes with `$addToSet` into `barcodes` after conflict checks.
4. Send remaining `create-item` rows in one call to `item-intake-batches.createBatch` with the same `batchId`.
5. If any catalog row is rejected after prior writes, return `partial-failure` with `completed_row_keys` and per-row outcomes.
6. Create exactly one purchase order through the ordinary purchase-order repository. Lines use authoritative item barcode snapshots, quantity, cost and `intake_row_key`.
7. Return rows in the operator's original intake order.

Purchase order line shape sent to the repository is approximately:

```js
{
  item_id,
  item_name,
  barcode_id,
  qty_ordered,
  unit_cost,
  intake_row_key
}
```

The order itself includes `supplier_id`, `supplier_name`, `expected_date`, `notes`, `status: 'ordered'` and `intake_batch_id`.

## Item creation semantics delegated to the batch service

The item batch contract is shared with Bulk Item Add. Important behavior:

- validation of ordinary input happens before first write;
- generated identifiers are optional and server-policy checked;
- internal barcodes are random 8-digit values starting `2`; internal SKUs start `9`;
- blank SKU remains valid and the legacy repository may assign its numeric `itemid` fallback;
- `inventory: true` is passed so intake-created items track stock under normal item-form behavior;
- `available_quantity: 0` is passed and item-creation stock logging is explicitly suppressed;
- brand from `attributes.brand`/`brand` lands on the item;
- size/colour remain generation inputs until the variant model can represent them truthfully;
- `identifier_provenance` records operator/generated-internal origins as the batch service understands them. Important caveat: a SKU generated live in the browser and then placed into the SKU input is currently persisted as `operator` because the final payload has a nonblank SKU and no trusted generated marker. Server-side random generation is marked generated; browser-assisted scheme generation provenance is a known unresolved round-4 defect.

## Idempotency model

Identity:

- batch: `batch_id`;
- item row: `(license, branch, intake_batch_id, intake_row_key)`;
- purchase order: `(license, branch, intake_batch_id)`.

The implementation reads those keys inside the process-local write lock and reuses existing rows/orders.

**Known limitation:** there are no partial unique database indexes enforcing those identities, and the write lock is process-local. Two API processes sharing one tenant database can race. A retried standalone batch key with changed content is also not fingerprint-compared by the generic item batch service. Purchase intake's review token protects its own payload but not all process-topology races. See round-4 P1 idempotency finding.

## Error surfacing

The browser uses `quietStatuses` for 400/409 and parses the response body. Server row errors are keyed by stable `row_key` and pinned on the matching physical row. If rows cannot be mapped, their messages are appended to the toast.

`partial-failure` explicitly means some rows may already be written. It includes:

```json
{
  "code": "partial-failure",
  "completed_row_keys": ["r1", "r2"],
  "rows": [
    { "row_key": "r1", "status": "created", "item_id": "…" },
    { "row_key": "r3", "status": "rejected", "errors": [{ "field": "write", "message": "…" }] }
  ]
}
```

The client keeps the same batch id after network failure or partial failure. Rotating it would be what creates duplicates.

## Labels and receiving follow-through

After commit, label printing calls the shared shelf-label wizard with injected entries:

```js
PosnicShelfLabels.open(null, {
  entries: [{ item, copies }],
  quantityBasis: 'ordered',
  source: { type: 'purchase-intake', batch_id }
});
```

The basis is `ordered` because nothing has been received. Authoritative item data is loaded through the Items API in chunks of at most 100 ids. Rows without usable barcodes are visibly excluded, never silently skipped.

`receive_now` routes to the normal purchase-order receiving overlay; it is not a stock write inside intake.

## Edge cases pinned by QA loops

- Blank numeric cost/MRP in JSON (`null`) must behave like omitted/empty values: cost zero, MRP fallback to selling. This was fixed after round-4 review exposed a preview/commit disagreement.
- Generated barcode values must be copied from authoritative items into purchase-order line snapshots, or labels/scan-back cannot use them.
- Rows with only a type or only generated name/SKU are not supplier lines and must not become nameless items.
- Enter must not submit the surrounding purchase-order form while the intake grid uses it for row navigation.
- A paste over existing rows behaves column-by-column like a spreadsheet.
- Rows over 500 are dropped before review with a named count.
- Deleting a row invalidates review but does not renumber physical rows.
- A commit refusal leaves typed rows intact.
- Successful rows lock completely, including type selects and attribute inputs.
- Quantity has a realistic upper bound.
- Batch's own created items are excluded from matching on retry.

## Settings and permissions

- Purchase/receiving write plus item write is required for preview and commit.
- Internal barcode/SKU generation is controlled by branch `inventory_internal_identifiers` and per-batch consent.
- Item type metadata comes from seeded `item_types` and effective SKU schemes.
- No independent feature switch exists.

## Sync classification

- `items`: existing branch lane, including intake identity/provenance fields.
- `purchase_orders`: branch lane in POS-side `api/src/sync/collections.json`.
- references (`categories`, `variants`, `item_types`, suppliers/units/taxes) use their existing lanes.
- preview state/review tokens are transient and never synchronized.

Gateway/sync-agent lane delivery is not proven in this checkout; do not claim end-to-end cloud synchronization until verified there.

## Known limitations

- Process-local lock/no uniqueness backstop as described above.
- Review-token fingerprint does not include supplier/reference identity.
- Reference resolution is sequential and can be N+1-heavy near 500 rows.
- Purchase-order draft deletion currently writes a nested custom recycle-bin shape (`collection_name`, `document`) rather than the established top-level `BaseModel.deletedDocumentBackup` tombstone shape. This is a sync/deletion risk documented in round-4 review.
- Blank SKU can still result in the legacy numeric `itemid`; it may visually resemble generated 9-prefix internal SKUs even though generation collision-checks prevent equal values.
- Browser-generated SKU provenance is wrong as described above: it records `operator` rather than internal generation.
- Editing a purchase order re-attaches `intake_row_key` by item queues plus line position as a legacy compatibility inference. Reordered or duplicate lines can misattribute physical-row lineage; this is unresolved round-4 debt.
- Intake-created items track inventory by default, but branches/items using non-tracking behavior still follow upstream inventory rules.

## Tests

- `api/tests/purchase-intake.integration.cjs` — matching, conflicts, duplicate rows, references, generation snapshots, token mismatch, retry, attach-as-alternate, tenant isolation, partial failure and no-stock boundary.
- `tests/purchase-intake.test.js` — shipped DOM panel: paste parsing, scanner Enter flow, review/commit payload, decisions, labels and failure honesty.
- `tests/purchase-intake-sku.test.js` — type columns, attributes, debounced generation, consent and typed-SKU protection.
- `api/tests/item-intake-batches.integration.cjs` — catalog batch service contract.
- `api/tests/qa-round5-guards.integration.cjs` — quantity realism, negative quantity and related round-5 regression guards.
