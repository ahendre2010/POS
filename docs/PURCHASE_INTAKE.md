# Purchase-driven inventory onboarding (purchase intake)

Implementation note for the purchase-intake contract. The current authoritative
requirements and as-built behavior are in [specs/purchase-intake.md](specs/purchase-intake.md);
the earlier design and benchmark research documents remain in the accumulated
integration branch rather than this ported documentation set.

## What it is

The fast door for a supplier invoice or packing list. From a **new** purchase
order, the operator opens **Paste or scan supplier lines**, drops in
spreadsheet rows (barcode, SKU, product name, quantity, cost, selling price,
MRP, category, unit and tax), reviews what is new versus existing, and commits
one batch that writes catalog items plus exactly one purchase order.

Scanner input is ordinary keyboard-wedge text: the barcode column is a text
input and Enter advances to the next row, growing the grid. The panel is not
available while editing an existing purchase order, and it is hidden for users
without item write permission.

## Endpoints

Sibling routes under the purchase-order mount (`/api/purchaseOrders`):

- `POST /intake/preview` validates and matches without writing anything.
  Match order is exact barcode (primary or alternate), exact SKU/itemid, then
  normalized exact name only as a reviewable candidate. It returns per-row
  status (`create-item`, `use-existing`, `attach-existing`, `needs-review` or
  `error`), reference-resolution states, match details and a `review_token`.
- `POST /intake/commit` re-runs validation and matching, rejects a payload
  whose `review_token` does not match what was reviewed, and writes inside the
  shared barcode write lock.

Both routes require purchase/receiving write permission **and** item write
permission. The purchase side follows the same `receiving.write` /
`pos.purchase_order_write` rule as purchase orders; the item side uses the
standard item permission matrix. All queries are scoped to the operator's
license and branch.

## Rules that are enforced, not advised

- **Review before write.** Paste never writes row by row. Commit revalidates
  everything server-side; client-computed item ids are honored only for the
  explicit `use-existing` / `attach-existing` resolutions, and even those are
  re-verified in the current branch.
- **No silent merges.** Duplicate pasted barcodes, SKUs or normalized product
  names are blocking errors. A barcode matching one item while the SKU matches
  another is a named cross-identifier conflict. Ambiguous item or reference
  matches need a decision; the server never picks the first row.
- **Optional references stay fast.** Blank category, unit, tax or SKU is valid
  for a new catalog row. A supplied category/unit/tax that resolves to nothing,
  or resolves ambiguously, makes the row `needs-review`.
- **Supplier is required.** Blank supplier stops commit before anything is
  written because a Posnic purchase order cannot exist without one. Supplier
  lookup follows the branch's configured supplier-sharing scope.
- **New items need a selling price.** Rows creating an item require a
  nonnegative selling price, matching the ordinary item form. Cost defaults to
  zero and blank MRP falls back to the selling price in the catalog batch.
  Rows using an existing item keep that item's price.
- **Manufacturer barcodes are never overwritten.** Attaching a reviewed scanned
  code writes an alternate barcode (`barcodes` array) only, after the shared
  conflict check proves no other item owns it.
- **Generation is explicit.** Internal barcode/SKU generation is off by
  default, controlled on the branch by `inventory_internal_identifiers`, shown
  only when enabled, and fills only blank values. Generated values are stored
  on the item and copied into the purchase-order line snapshot so label output
  uses the same scannable value.
- **Idempotency.** `batch_id` plus per-row `row_key` are the reuse keys. Items
  carrying the batch's `intake_batch_id`/`intake_row_key` are reused on retry;
  exactly one purchase order is created per batch and a retried commit returns
  it. Items the batch itself created are excluded from matching so retry
  reproduces the same review fingerprint.
- **Partial failure is named.** If a write fails after rows committed, the
  response is `partial-failure` with `completed_row_keys`, never generic
  success or generic failure. Retrying is safe because completed rows are
  reused.
- **Intake never writes stock.** Item creation has no stock side effect and no
  `available_quantity` is touched anywhere in this flow. Deleting a draft
  purchase order uses the recycle-bin path rather than hard deletion.

## Scheme-driven SKU generation

Implementation of section 3 of
`retail-onboarding-design.md`: a business-level SKU template rendered
server-side with an atomic sequence, with explicit exceptions only where a
subcategory or item type genuinely needs one.

- **Storage**: the branch-scoped `sku_schemes` collection —
  `{ branch_id, license, item_type, subcategory_id, template, active }` plus
  the legacy embedded `next_seq`. One business default (`item_type` and
  `subcategory_id` both null) applies to every type. Resolution is
  item-type override, then subcategory override, then business default.
  Migration 006 collapses redundant per-type copies into the default,
  consolidates uniform legacy catalog hints into one subcategory override,
  preserves sequence high-water marks in the local lanes, removes obsolete
  `item_types.sku_scheme` hints, and creates partial unique indexes for one
  default and one override per target. The write lock remains the primary
  ordering; the indexes catch what a second cloud process or a future bug
  would otherwise write.
- **Sync shape — template syncs, the counter never does**: `sku_schemes`
  syncs branch-scoped because two installations must render the same
  template, but the sequence lives in the installation-local
  `sku_scheme_counters` collection, one lane per scheme keyed
  `(license, branch_id, scheme_id)`, explicitly excluded from sync in
  `api/src/sync/collections.json`. A synced counter is a last-writer-wins
  integer: two installations allocating offline each win locally, one
  increment is lost on convergence, and the loser re-hands numbers it
  already used — a _systematic_ re-collision on every sync. The lane split
  cannot eliminate cross-installation duplication outright (two tills
  offline at once can still render the same number, each unable to see the
  other's items); correctness there is exactly what it always was — the
  burn-and-retry uniqueness check inside generation covers everything the
  local database can see, and the startup health scan catches what only
  becomes visible after catalogues converge. What the split removes is the
  certain re-collision a shared counter guaranteed. Migration 005 seeds
  each existing scheme's lane once from its embedded `next_seq`, and
  allocation self-seeds on first use otherwise, so an upgraded installation
  continues its sequence instead of restarting at 1. New scheme rows use a
  deterministic id derived from license, branch and logical target, so two
  installations creating the same default or override offline converge as
  one document rather than duplicate configuration rows. Subcategory overrides
  are a schema-7 row shape: versions before the business-default migration
  cannot distinguish them from the nullable-item-type default, so rollout of
  cloud/Gateway/agent and tills must be coordinated before operators create
  overrides in a mixed-version fleet.
- **Template**: `{type}` item-type code, `{brand}`, `{colour}`, `{size}`,
  `{seq:n}` zero-padded atomic sequence, constant text. Validation refuses
  templates without exactly one sequence segment and constant characters
  outside letters/digits/dashes. Letters O and I are dropped from
  attribute-derived fragments so a printed tag is never confused with
  digits 0 and 1; a rendered SKU beyond 16 characters earns a warning, not
  an error. A colour matching the seeded colour master uses the master's
  hand-chosen code.
- **`POST /api/items/generate-sku`** `{ item_type, attributes }` renders
  the scheme, allocates the sequence inside the shared license-scoped write
  lock (`utils/item-barcodes.js`), and checks branch-scoped SKU uniqueness
  exactly like intake matching before answering. Collisions burn the
  sequence and retry — gaps cost nothing, a duplicated SKU costs a
  miscounted shelf. The endpoint writes no item and refuses any call that
  already carries a SKU: generation fills blank fields only. Item write
  permission is required.
- **Settings**: `GET /api/items/skuSchemes` lists the branch's schemes with
  their next sequence (item read); `PUT /api/items/skuSchemes/:id` updates
  template and active flag behind settings write, validating the template
  before saving. The editing UI lives on the inventory settings page as the
  **SKU schemes** tab, never a Features card.
- **Intake UI**: the grid gains an item-type column backed by
  `GET /api/setup/item-types`, appended after the pasted columns so existing
  spreadsheet layouts are undisturbed. Selecting a type reveals the
  attribute inputs its variant fields require, with size/colour typeaheads
  from the seeded masters and free entry throughout. Once the required
  attributes are filled and the batch carries generation consent, the
  generator is asked live (debounced); the suggestion lands in the row's
  SKU field editable, marked as generated until the operator edits it, and
  never overwritten afterwards. A generation failure is a row warning and
  never blocks a typed SKU.

## Seeding the catalog after signup

`POST /api/setup/seed-catalog` was wizard-only in practice because nothing in
the app called it after first run. The inventory settings page now carries a
**Business catalog** tab (never a Features card — settings live on their
own module's page) listing every vertical and subcategory from
`GET /api/setup/catalog` as a checkbox tree. The endpoint annotates each
subcategory with `seeded` when the branch already carries its item types;
seeded boxes render checked and disabled. The section states the contract in
the operator's words: seeding is additive, never renames or replaces anything,
and sizes merge into the existing variant masters. Applying posts the
unseeded selection to the same endpoint the wizard uses — there is one way to
seed. The concurrent-seeding race (find-then-insert) is serialized through
the shared license-scoped write lock rather than a case-insensitive unique
index, because a collation-unique index would apply collection-wide and
legacy hand-typed case-variant duplicates or soft-deleted rows would block
its build or force destructive merging.

## receive_now: the honest limitation

`receive_now` defaults to false. When set, commit returns the purchase order
with `receive_now_status: 'manual-receiving-required'` and no receiving, and
the UI routes the operator into the normal receiving flow.

This is deliberate, not missing work: the existing receiving write path has no
batch-level idempotency key, so creating a receiving inside commit could
double-count stock on a retried request. Adding `intake_batch_id` reuse to the
receiving schema is the follow-up that would make automatic receiving safe;
until then the workflow does not fake a stock write.

## Labels

After commit the panel offers **Print labels**. The UI loads authoritative
label-priced item records through the Items API in chunks of at most 100 ids,
then opens the shared shelf-label designer:

```js
PosnicShelfLabels.open(null, {
  entries: [{ item, copies }],
  quantityBasis: "ordered",
  source: { type: "purchase-intake", batch_id },
});
```

The intake basis is `ordered` because nothing has been received yet in this
flow. The ordinary purchase-order **Print labels** action now uses the same
shelf-label designer instead of the older bespoke sheet: a line with a
positive received quantity starts at `received`, otherwise `ordered`; editing
copies marks that row `custom`. Items without usable barcodes are visibly
excluded, never silently skipped. Product name, barcode and label price are
loaded from live catalog data rather than trusting a stale order-line snapshot.

Label selections, quantity choices, print layout, printer selection and print
jobs remain installation-local operational data.

## Known limitations

- A blank SKU stays blank in the intake row, but the legacy item repository
  still assigns its branch-unique numeric `itemid` on creation, exactly as the
  ordinary item form does. That numeric value can visually resemble a
  generated 9-prefixed internal SKU; the two are never the same value because
  generation collision-checks against existing items, but operators cannot
  tell them apart by prefix alone.
- Items created through intake follow the same inventory-tracking defaults as
  the ordinary item form. If the shop's items are untracked, receiving them
  does not produce quantity stock until tracking is enabled on the item - this
  is existing catalog behavior, not intake-specific.
- Generation consent is per batch: the barcode/SKU generation boxes reset
  whenever a batch finishes, is cleared, or a new batch starts, even when the
  branch setting is enabled.

## Sync decision

- Items, including `intake_batch_id`, `intake_row_key` and barcode/SKU
  provenance, ride the existing branch-scoped `items` sync lane.
- `purchase_orders` is now classified as branch-scoped shared business data in
  `api/src/sync/collections.json`, consistent with `receivings` and the
  recycle-bin entries created for deleted drafts. **This repository alone does
  not deploy that lane:** the private Gateway and bundled sync-agent need the
  matching `purchase_orders` branch lane before a cloud-enabled installer can
  honestly claim end-to-end synchronization. The public open-source build uses
  the signed-agent-after-activation path and is not blocked by the private lane.
- `sku_schemes` and the `item_types` they seed from are classified as
  branch-scoped shared business data in `api/src/sync/collections.json`,
  joining the same lane decision as `purchase_orders`. **This repository
  alone does not deploy that lane either:** the private Gateway and bundled
  sync-agent need the matching `sku_schemes` and `item_types` branch lanes
  before a cloud-enabled installer can honestly claim end-to-end
  synchronization of schemes and types. Until they land, two independently
  offline tills can allocate the same scheme sequence; the write-time
  branch uniqueness check and the duplicate health scan remain the
  reconciliation mechanism, exactly as documented above for barcodes. The
  public open-source build uses the signed-agent-after-activation path and
  is not blocked by the private lane.
- Internal identifier settings live on the synchronized branch document. Read
  access is ordinary item read access because intake operators need to know
  whether the generation boxes exist; write access remains settings write
  access.
- Intake preview state, review tokens, label selections and print jobs are
  installation-local by design and are never replicated. Barcode uniqueness is
  enforced in the authoritative local API process. Independently offline tills
  can still create the same generated value before synchronization; the
  non-sequential internal ranges make that unlikely, and the duplicate health
  scan remains the reconciliation mechanism (see `docs/ITEM_BARCODES.md`).

## Tests

- `api/tests/sku-schemes.integration.cjs` — 18 tests against a real in-memory
  MongoDB: template validation, ambiguity stripping, lazy seeding that never
  overwrites, atomic sequence allocation under twelve-way concurrency,
  branch-scoped collision skipping, the sibling-branch boundary, the length
  warning, route permissions and the never-overwrite refusal.
- `tests/purchase-intake-sku.test.js` — 12 DOM tests driving the shipped
  panel: the item-type column and its paste-order stability, attribute
  inputs per variant field, size typeahead, debounced live generation with
  and without batch consent, typed-SKU and edited-suggestion protection,
  failure-as-warning and the empty-row rule.
- `api/tests/purchase-intake.integration.cjs` — 27 tests against a real
  in-memory MongoDB: authoritative matching, cross-identifier conflicts,
  duplicate pasted names/codes, ambiguous references, generated-barcode order
  snapshots, review-token mismatch, idempotent retry, attach-as-alternate,
  tenant isolation, partial failure, blank-reference rules and the stock
  boundary.
- `tests/purchase-intake.test.js` — 11 DOM tests driving the shipped panel:
  paste parsing, scanner Enter flow, review/commit payloads, decision locking,
  label contract and partial-failure honesty.
- `tests/bulk-item-intake.test.js` — 19 DOM tests for the sibling catalog
  intake grid and generation opt-in behavior.
- `api/tests/item-intake-batches.integration.cjs` plus
  `api/tests/item-intake-route.cjs` — 18 tests for the real catalog batch
  service, including retry convergence and its no-stock-write boundary.

Physical printer and physical scanner behavior is not claimed by these tests.
