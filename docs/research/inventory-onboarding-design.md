# Purchase-driven inventory onboarding design

Design date: 13 December 2026. This contract is derived from
`inventory-onboarding-benchmark.md` and the current upstream `main` implementation.
It is deliberately narrower than a full inventory suite: the goal is to move a
supplier invoice or packing list into reviewed, sellable, labelled stock without
retyping the same lines in catalog, purchasing and labels.

## Governing decisions

1. **Commercial plan and physical stock remain separate.** A purchase order is
   a plan and must never write stock. Only the receiving path writes stock and
   cost/quantity history. Intake code may create the item and the order in one
   reviewed operation, but it must not create an item-level opening-stock side
   effect for the same quantity.
2. **Review before write.** Paste/import never writes row-by-row directly. The
   server validates every row and returns a row-level review. Commit revalidates
   the same canonical payload and rejects a payload that differs from the review.
3. **Exact identifiers beat names.** Match by exact barcode first, exact SKU /
   item code second, and normalized exact name only as a reviewable candidate.
   A barcode or SKU that matches more than one branch item is a blocking
   conflict; a blank barcode is valid input.
4. **Manufacturer barcodes are preserved.** Normal generation fills blanks only.
   Replacement is out of scope for this delivery. If a reviewed barcode belongs
   on an existing item, it is added as an alternate barcode, not written over
   the primary barcode.
5. **Generation is opt-in.** Missing internal barcode/SKU generation is disabled
   until the shop enables it in inventory/purchasing settings. Generated
   barcodes use non-sequential eight-digit numeric values beginning with `2`,
   encoded as Code 128. Generated SKUs use non-sequential eight-digit numeric
   values beginning with `9`; SKU identity and barcode identity remain separate.
6. **Offline honesty.** Uniqueness is enforced in the authoritative local API
   process before write and serialized with the existing item barcode write
   lock. Independent offline tills cannot have a distributed uniqueness
   guarantee before synchronization; this limitation must be documented and the
   existing duplicate health scan remains the reconciliation mechanism.
7. **Physical print jobs are local.** Product data synchronizes through item
   lanes. Printer selections, label quantities and print jobs are installation
   local and are never replayed on another till.

## Permissions

Use the existing permission model rather than introducing parallel flags:

- Catalog preview/commit rows that create or update items require the same item
  write permission used by `itemsImport` (`access.item.write === false` denies).
- Purchase intake preview/commit requires receiving write permission using the
  same rule as purchase orders (`access.receiving.write !== false` unless the
  newer `pos.purchase_order_write` override is present).
- Receiving stock requires the existing `pos.purchase_receive` enforcement in
  `receivings.routes.js`.
- Cost price fields are input to purchasing/receiving and must not be exposed in
  a separate public or read-only endpoint.
- Identifier generation is not a separate permission; it is controlled by the
  inventory setting plus the write permissions above.

## Internal identifier generation contract

Implement a small service in `api/src/services/internal-identifiers.js`; keep
pure candidate formatting testable without a database.

```js
generateValues({
  collection, // items collection
  branchId,
  licenseId,
  requests: [
    { rowKey: "r1", kind: "barcode" }, // or 'sku'
  ],
});
```

Result:

```js
{
  values: {
    r1: {
      kind: 'barcode',
      value: '21234567',
      symbology: 'CODE128',
      generated: true,
      scope: 'branch',
    },
  },
  errors: {},
}
```

Rules:

- `rowKey` and `kind` are required; maximum 100 requests per call.
- `barcode` candidates are eight digits beginning with `2`; `sku` candidates are
  eight digits beginning with `9`.
- Use `crypto.randomInt`, not sequential allocation and not unbounded random
  retries. Try at most 25 collisions per value and then return a row error.
- Barcode collision checks call `utils/item-barcodes.findConflict` so primary
  and alternate barcodes share one namespace in the license/branch scope.
- SKU collision checks query `itemid` in the same branch/license scope. A
  generated SKU never silently replaces a supplied SKU.
- Candidate generation and item writes must happen inside
  `itemBarcodes.withWriteLock` when the values are being committed. A preview
  may display values but does not reserve them; commit always regenerates or
  rechecks under the lock.
- Do not add a counter collection. Stateless random candidates plus collision
  checks are the correct offline-first behavior. Document that independent
  offline tills can collide before sync with low probability; write-time
  rechecks and duplicate health scanning are the mitigation.
- If provenance is persisted, use item fields `identifier_provenance` shaped as
  `{ sku: 'generated-internal' | 'operator' | 'imported' | null, barcode: ... }`.
  Add it to `item.model.js` if implemented. Because `items` already sync as a
  branch collection, this provenance is shared catalog metadata and needs no
  new lane. If implementation does not persist provenance, the limitation must
  be explicit in `docs/ITEM_BARCODES.md`.

The setting is `inventory_internal_identifiers` in the owning inventory /
purchasing settings surface:

```js
{
  enabled: false,                 // default, explicit opt-in required
  generate_barcode: false,
  generate_sku: false,
}
```

Do not put this in a Features card. Server-side generation must check the saved
setting, not merely trust a client checkbox.

## Catalog batch item creation contract

Add a narrowly scoped endpoint before any `/:id` item routes:

`POST /api/items/intake-batches`

Request:

```js
{
  batch_id: 'client-generated-uuid',
  rows: [
    {
      row_key: 'r1',
      name: 'Tata Salt 1kg',
      sku: '91123456',
      barcode: '21234567',
      alternate_barcodes: [],
      selling_price: 28,
      cost_price: 24,
      mrp_price: 30,
      category: 'Grocery',       // exact existing id or exact name
      unit: 'piece',
      tax: 'GST 5%',
      supplier: 'ABC Traders',
      generate: { sku: false, barcode: false },
    },
  ],
}
```

Response:

```js
{
  batch_id,
  status: 'validated' | 'created' | 'rejected' | 'partial-failure',
  rows: [
    {
      row_key: 'r1',
      status: 'created' | 'existing' | 'rejected',
      item_id: '...',
      itemid: '91123456',
      barcode_id: '21234567',
      errors: [],
      warnings: [],
    },
  ],
}
```

Service boundary for server-side consumers (especially purchase intake):

```js
const itemIntake = require("../services/item-intake-batches");
const result = await itemIntake.createBatch(
  rows, // canonical row array above
  context, // { branchId, branchName, licenseId, user, userName, userId }
  options, // { batchId, allowGeneration: false }
);
```

`createBatch` returns the response object described here and never throws for
ordinary row validation failures. It is the only supported way for purchase
intake to create missing catalog rows; purchase code must not duplicate barcode
validation, SKU generation or item construction. `item-intake-batches` may
compose existing item repository methods, but it owns intake validation,
batch/row idempotency and generation orchestration.

Semantics:

- Maximum 500 rows, matching the purchase-order line ceiling.
- `batch_id` is 8-100 characters of URL-safe text. `row_key` is 1-80 characters
  and unique within the batch.
- Validate schema, numeric fields, references, in-batch duplicate barcode/SKU
  values and database conflicts for every row before the first write. A
  validation failure writes nothing and returns row/column-specific errors.
- References resolve by valid ObjectId first, then exact active name in the
  current tenant/branch. Blank category, unit, tax or supplier values remain
  valid because the existing item form does not require them; a supplied value
  that cannot be resolved is a blocking row error rather than a guess.
- Blank barcode remains valid. Generation fills only blank values and only when
  both the setting and row/options opt in. Blank SKU/item code also remains
  valid for backwards-compatible catalog intake: the existing repository assigns
  its branch-unique numeric item code exactly as the ordinary item form does.
  The new `9`-prefixed internal SKU generation is an opt-in enhancement for
  operators who want recognizably internal, non-sequential values; it is not a
  reason to make the fast bulk path heavier.
- Persist `intake_batch_id` and `intake_row_key` on created items. They are
  catalog provenance fields, covered by the existing `items` branch sync lane.
  They are the idempotency key: a retry first reuses an item with the same
  batch/row key rather than creating another copy.
- Writes run sequentially inside `itemBarcodes.withWriteLock`. The pre-write
  validation means ordinary bad input is all-or-nothing. A process/database
  crash after validation can leave a partial batch; the response must say so
  honestly and the batch/row keys make retry safe. Do not claim Mongo
  transactions unless tests prove the deployment topology supports them.
- Item creation in this path must not write stock quantity. Cost is catalog
  cost/reference data only; stock arrives only through receiving.

## Purchase intake contract

Implement preview and commit as sibling endpoints under purchase orders. The
exact service boundary may live in `api/src/services/purchase-intake.js`, with
thin controllers.

### Preview

`POST /api/purchase-orders/intake/preview`

```js
{
  batch_id: 'client-generated-uuid',
  supplier: { id: '', name: 'ABC Traders' },
  expected_date: '2026-12-20',
  notes: '',
  receive_now: false,
  rows: [
    {
      row_key: 'r1',
      name: 'Tata Salt 1kg',
      sku: '',
      barcode: '8901234567890',
      quantity: 24,
      cost_price: 24,
      selling_price: 28,
      mrp_price: 30,
      category: 'Grocery',
      unit: 'piece',
      tax: 'GST 5%',
      resolution: 'auto',       // auto | create-item | attach-existing | use-existing
      existing_item_id: '',
      generate: { sku: false, barcode: false },
    },
  ],
}
```

Response:

```js
{
  batch_id,
  review_token: 'sha256-of-canonical-review-input-and-tenant-branch',
  supplier: { id: '...', name: 'ABC Traders', status: 'existing' },
  rows: [
    {
      row_key: 'r1',
      status: 'use-existing' | 'create-item' | 'needs-review' | 'error',
      match: {
        strategy: 'barcode' | 'sku' | 'name' | null,
        item_id: '...',
        item_name: '...',
        ambiguous: false,
      },
      normalized: {},
      errors: [{ field: 'quantity', message: 'Enter a quantity greater than zero.' }],
      warnings: [],
    },
  ],
  counts: { create: 1, existing: 0, errors: 0, warnings: 0 },
}
```

Preview writes nothing. Matching rules:

1. Exact normalized barcode in primary or alternate barcodes is authoritative.
2. Exact SKU/itemid is authoritative only if barcode did not match.
3. Exact normalized name is a candidate and always requires review before use.
4. An unknown barcode defaults to `create-item`; the operator may instead choose
   `attach-existing` with `existing_item_id`. Attaching writes the scanned code
   as an alternate barcode and never overwrites the item's primary barcode.
5. Duplicate pasted rows for the same authoritative item are not merged
   silently. They are errors unless the UI intentionally combines them before
   preview.
6. Category, unit, tax and supplier resolve exactly as in the catalog batch:
   blank is allowed, but a supplied value that matches nothing is
   `needs-review`; the operator chooses an existing reference or creates it
   through the owning module. Review warnings should still make blank reference
   fields visible so the operator can improve incomplete supplier data without
   being forced to fill every optional field.
7. Quantity must be positive. Fractional quantities are allowed only when the
   resolved unit/item already supports fractional sale/receiving; otherwise the
   row is blocking. Do not copy Square's integer-only rule if Posnic units
   already support fractions.

`review_token` is not a security credential; it is an accidental-mismatch
guard. Hash the canonical JSON payload, branch, license and normalized match
outcome. Commit recomputes it and rejects stale or edited payloads with a clear
“review again” error.

### Commit

`POST /api/purchase-orders/intake/commit`

The body is the same canonical payload plus `review_token`.

Commit behavior, all inside the existing barcode write lock:

1. Re-run validation and matching; never trust client-computed item IDs except
   for explicit `attach-existing` / `use-existing` resolutions.
2. Reuse items already carrying this `intake_batch_id` + `intake_row_key`.
   Create missing items through the catalog batch semantics with no stock side
   effect. Attach scanned barcodes as alternates for reviewed existing items.
3. Create exactly one purchase order for the batch. Persist `intake_batch_id`
   on the purchase order and reuse/return an existing order for a retried
   batch. Lines reference stable item ObjectIds and carry ordered quantity,
   unit cost, line total, item name and barcode snapshot as the existing
   purchase-order repository expects.
4. If `receive_now` is false, stop after the purchase order. The UI opens the
   order/receiving flow. This is the safer default.
5. If `receive_now` is true, create one receiving linked by `source_po_id` and
   persist the same `intake_batch_id` on the receiving if the schema permits.
   Reuse an existing receiving for that batch before creating another. Stock
   movement remains exclusively inside the existing receiving logic; never
   increment `available_quantity` in intake code. If the existing receiving
   implementation cannot safely expose idempotent batch reuse, do not fake it:
   return the purchase order and route the operator into the normal receiving
   flow, and document this limitation in the final report.
6. Return per-row item IDs plus purchase order and receiving IDs. If a write
   fails after some rows committed, return `partial-failure` with the completed
   row keys; do not hide it behind a generic success or generic failure.

The purchase order remains the commercial plan. A receiving created with
`receive_now` is the physical event. No path may count quantity twice.

## Label printing contract

Extend `frontend/static/script/js/core/shelf-labels.js` backwards-compatibly:

```js
PosnicShelfLabels.open(id, {
  entries: [{ item, copies: 24 }],
  quantityBasis: "ordered" | "received" | "stock" | "custom",
  source: { type: "purchase-intake", batch_id },
});
```

Rules:

- Existing single-item `open(id)` behavior remains unchanged.
- When `entries` is supplied, the shelf-label wizard starts with exactly those
  entries selected; it does not reconstruct the selection from a search.
- `copies` is explicit. Defaults are chosen by caller: `ordered` before
  receipt, `received` after receipt, `stock` only when deliberately selected,
  and `custom` after operator edit. The UI must display the basis.
- Entries missing barcodes are listed as excluded with their names. They are
  not silently skipped. The operator may return to intake/review to generate an
  internal barcode where the setting allows.
- Reuse the existing renderer, layout settings, preview and print path. Remove
  or replace the weaker custom purchase-label sheet rather than maintaining two
  layout engines.
- Label choices and jobs remain local. Do not add a synchronized print queue.
  If a retry queue is added, it is local-only and has the same no-replay rule as
  printer preferences.

## Frontend workflow shape

The purchase flow gets a spreadsheet-like intake panel:

- columns: barcode, SKU/item code, product name, quantity, cost, selling price,
  MRP, category, unit, tax, supplier override (optional), resolution/status;
- paste TSV/CSV-style data and grow rows automatically;
- barcode scanner input is just keyboard-wedge text into the barcode column;
- Validate/review is a distinct step before commit;
- the review groups rows into existing items, new items, rows needing a decision
  and blocking errors;
- generation controls are visible only as opt-in and disabled with explanation
  when the setting is off;
- commit success opens the created purchase order/receiving and offers labels.

Bulk Item Add may reuse the same parsing/validation helpers, but it remains a
catalog onboarding grid and does not create purchase or stock rows.

## Setup guidance contract

Inventory onboarding guidance is optional, dismissible and offline. It links to
owning module destinations rather than duplicating forms:

1. create/import catalog items;
2. create supplier;
3. paste first purchase intake;
4. review and receive;
5. configure product labels;
6. print a test label;
7. scan/decode it in sale/search.

Progress/dismissal is browser/installation-local unless a clear multi-till user
experience is later designed. It is not business data and must not enter an
`undecided` sync collection. Register any route/action in universal search and
use translations for all user-facing strings.

## Sync decision

Existing `api/src/sync/collections.json` already classifies `items`,
`categories`, `suppliers`, `receivings`, `settings`, `grouptax` and `unit`.
New item provenance fields (`intake_batch_id`, `intake_row_key`,
`identifier_provenance`) ride the existing `items` branch lane and require no
new collection lane. Generated identifiers are ordinary item fields after write.

`purchase_orders` is classified as branch-scoped shared business data, matching
`receivings`: an order raised on one authorized installation is commercial
truth the rest of the shop needs to see, and deleting a draft uses the existing
branch-scoped recycle-bin path. The POS manifest therefore contains the lane,
but the private Gateway and sync-agent must add/ship the matching lane before a
cloud-enabled installer can claim end-to-end delivery. That rollout order is an
explicit external deployment requirement, not something this public repository
can satisfy by copying private code into the build.

Intake preview state, label selections, printer settings and print jobs are
installation-local by design. No print/payment/stock command journal may be
replicated for replay. Stock movement remains in `receivings` / stock logs and
uses their existing lanes. The intake implementation intentionally does not
write stock itself: `receive_now` routes the operator into normal receiving
until receiving writes gain batch-level idempotency.

## Implementation ownership boundaries

- Identifiers/backend batch: API service/routes/tests plus item provenance and
  barcode docs. Do not implement the purchase grid.
- Bulk catalog grid: quick/bulk item UI, translations/search and focused DOM
  tests. Use the batch contract but do not change purchase receiving.
- Receiving labels: shelf-label entry-point API, purchase/receiving label
  action, quantity semantics and tests. Do not change item creation semantics.
- Setup guidance: setup surface, translations/search and local dismissal state.
- Purchase intake: purchase order preview/commit service, UI grid and tests.
  This worker coordinates with the contracts above but must not redesign them.
- Integration: merge order is research/design → identifiers/backend → bulk grid
  → labels → setup guidance → purchase intake. Resolve semantic conflicts in
  favor of the contracts above unless a worker documents why the contract was
  impossible.
