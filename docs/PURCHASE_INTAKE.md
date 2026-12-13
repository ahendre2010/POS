# Purchase-driven inventory onboarding (purchase intake)

Implementation of the contract in
[docs/research/inventory-onboarding-design.md](research/inventory-onboarding-design.md),
derived from the benchmark in
[docs/research/inventory-onboarding-benchmark.md](research/inventory-onboarding-benchmark.md).

## What it is

The fast door for a supplier invoice or packing list. From the purchase-order
form, the operator opens **Paste or scan supplier lines**, drops in
spreadsheet rows (barcode, SKU, product name, quantity, cost, selling price,
MRP, category, unit, tax), reviews what is new versus existing, and commits
one batch that writes catalog items plus exactly one purchase order.

Scanner input is ordinary keyboard-wedge text: the barcode column is a text
input and Enter advances to the next row, growing the grid.

## Endpoints

Sibling routes under the purchase-order mount (`/api/purchaseOrders`):

- `POST /intake/preview` — validates and matches without writing anything.
  Match order: exact barcode (primary or alternate) first, exact SKU/itemid
  second, normalized exact name only as a reviewable candidate. Returns
  per-row status (`create-item`, `use-existing`, `attach-existing`,
  `needs-review`, `error`), reference-resolution states, and a
  `review_token`.
- `POST /intake/commit` — re-runs validation and matching, rejects a payload
  whose `review_token` does not match what was reviewed (409), and writes
  inside the shared barcode write lock.

Both require the receiving write permission (`access.receiving.write`, or the
`pos.purchase_order_write` override), identical to purchase orders. All
queries are scoped to the operator's license and branch.

## Rules that are enforced, not advised

- **Review before write.** Paste never writes row by row. Commit revalidates
  everything server-side; client-computed item ids are only honored for the
  explicit `use-existing` / `attach-existing` resolutions, and even those are
  re-verified against the tenant scope.
- **No silent merges.** Duplicate pasted barcodes/SKUs are blocking errors.
  Ambiguous matches need a decision. Blank category, unit, tax or SKU stay
  valid — only supplied values that resolve to nothing need review. Blank
  supplier is a commit-time stop with a named error because a Posnic purchase
  order cannot exist without a supplier.
- **Manufacturer barcodes are never overwritten.** Attaching a reviewed
  scanned code writes an alternate barcode (`barcodes` array) only, and only
  after the shared conflict check proves no other item owns it.
- **Idempotency.** `batch_id` plus per-row `row_key` are the reuse keys.
  Items carrying the batch's `intake_batch_id`/`intake_row_key` are reused on
  retry; exactly one purchase order is created per batch and a retried commit
  returns it. Items the batch itself created are excluded from matching so a
  retry reproduces the same review fingerprint instead of failing its own
  token check.
- **Partial failure is named.** If a write fails after rows committed, the
  response is `partial-failure` with `completed_row_keys` — never a generic
  success or generic failure. Retrying is safe because completed rows are
  reused.
- **Intake never writes stock.** Item creation has no stock side effect and
  no `available_quantity` is touched anywhere in this flow.

## receive_now: the honest limitation

`receive_now` defaults to false. When set, commit currently returns the
purchase order with `receive_now_status: 'manual-receiving-required'` and no
receiving, and the UI routes the operator into the normal receiving flow.

This is deliberate, not missing work: the existing receiving write path has
no batch-level idempotency key, so creating a receiving inside commit could
double-count stock on a retried request — the exact failure the batch/row
keys exist to prevent. Adding `intake_batch_id` reuse to the receiving schema
is the follow-up that would make automatic receiving safe; until then the
design contract says do not fake it.

## Labels

After commit the panel offers **Print labels**, using the shelf-label
injected-entry contract:

```js
PosnicShelfLabels.open(null, {
  entries: [{ item, copies }],
  quantityBasis: 'ordered',
  source: { type: 'purchase-intake', batch_id },
});
```

The basis is `ordered` because nothing has been received yet in this flow.
Entries missing barcodes are excluded by the label wizard with their names
shown; the weaker legacy purchase-label renderer is not used. When the
sibling shelf-label entry point is not yet integrated, the button reports
that the label designer is unavailable rather than failing silently.

## Sync decision

- Items (including `intake_batch_id` / `intake_row_key` provenance) ride the
  existing `items` branch sync lane — no new collection lane.
- `purchase_orders` is currently **undecided** in
  `api/src/sync/collections.json`. This implementation does not silently
  solve that lane: intake-written orders are ordinary purchase orders and
  remain exactly as local-or-shared as hand-keyed ones already are. Intake
  does not worsen the existing gap; classifying the lane is a separate
  decision documented in the design.
- Intake preview state, the review token, label selections and print jobs
  are installation-local by design and are never replicated. Uniqueness of
  barcodes is enforced in the authoritative local API process; independently
  offline tills can collide before synchronization, and the existing
  duplicate health scan remains the reconciliation mechanism (see
  `docs/ITEM_BARCODES.md`).

## Tests

- `api/tests/purchase-intake.integration.cjs` — 20 tests against a real
  MongoDB (in-memory): match order, review-token mismatch, idempotent retry,
  attach-as-alternate, tenant isolation, partial failure, blank-reference
  rules. The catalog batch boundary (`services/item-intake-batches`) is
  mocked at the documented contract because it is implemented in a sibling
  branch; integration with the real service is required verification when
  the branches merge.
- `tests/purchase-intake.test.js` — 9 DOM tests driving the shipped panel:
  paste parsing, scanner Enter flow, review/commit payloads, decision
  locking, label contract, partial-failure honesty.
