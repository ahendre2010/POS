# Purchase intake specification

- **Requirement prefix:** `PI-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/services/purchase-intake.js`
  - `api/src/services/item-intake-batches.js`
  - `api/src/services/intake-references.js`
  - `api/src/controllers/purchase-orders.controller.js`
  - `api/src/routes/purchase-orders.routes.js`
  - `api/src/repositories/purchase-order.repository.js`
  - `frontend/modules/purchaseOrders.html`
  - `frontend/static/script/js/modules/js/purchase_intake.js`
  - `frontend/static/script/js/modules/js/intake_type_engine.js`

## 1. Purpose and problem statement

Purchase intake is the fast door for a supplier invoice or packing list. Operators receive dozens to hundreds of supplier lines and need to turn typed, pasted, or keyboard-wedge-scanned rows into:

1. catalog items where needed; and
2. exactly one purchase order;

without writing stock. Stock is written only by the ordinary receiving flow after a person confirms physical quantities.

The central invariant is **review-before-write**: preview validates and matches without writing, and commit re-runs the same server-side validation and matching while refusing a stale or edited review token.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                                       | Status     | Verification                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------------- |
| `PI-001` | Typed, spreadsheet-paste, and scanner intake grid with 500-row cap                                | `verified` | `tests/purchase-intake.test.js`, `tests/intake-ux-integration.test.js`                       |
| `PI-002` | Stable physical row numbers and keyboard/scanner navigation                                       | `verified` | `tests/purchase-intake.test.js`                                                              |
| `PI-003` | Item type, attribute, and editable live SKU assistance                                            | `verified` | `tests/purchase-intake-sku.test.js`, `tests/generation-chain.test.js`                        |
| `PI-004` | Review-before-write preview with non-writing validation and review token                          | `verified` | `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`                 |
| `PI-005` | Deterministic catalog matching and non-silent conflict detection                                  | `verified` | `api/tests/purchase-intake.integration.cjs`                                                  |
| `PI-006` | Explicit operator resolutions and alternate-only barcode attachment                               | `verified` | `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`                 |
| `PI-007` | Exact reference resolution and mandatory supplier gate                                            | `verified` | `api/tests/purchase-intake.integration.cjs`                                                  |
| `PI-008` | Idempotent commit creating catalog items and one PO without writing stock                         | `verified` | `api/tests/purchase-intake.integration.cjs`, `api/tests/item-intake-batches.integration.cjs` |
| `PI-009` | Honest partial failure reporting and batch-ID retention on retry                                  | `verified` | `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`                 |
| `PI-010` | Post-commit label printing (ordered basis) and manual receiving handoff                           | `verified` | `tests/purchase-intake.test.js`, `tests/intake-ux-integration.test.js`                       |
| `PI-011` | Branch isolation, dual write permissions, and quantity realism guards                             | `verified` | `api/tests/purchase-intake.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`    |
| `PI-012` | Branch-policy-driven identifier generation consent defaults                                       | `verified` | `tests/generation-chain.test.js`, `tests/purchase-intake-sku.test.js`                        |
| `PI-013` | Browser-generated SKU provenance accuracy                                                         | `verified` | `api/tests/item-intake-batches.integration.cjs`, `tests/purchase-intake-sku.test.js`         |
| `PI-014` | Brand and size typeahead/filtering suggestions from existing items and masters                    | `verified` | `tests/purchase-intake-sku.test.js`; real-browser intake verification                        |
| `PI-015` | Carry forward cost, selling, and MRP prices to the next row as editable prefill                   | `verified` | `tests/purchase-intake.test.js`; real-browser intake verification                            |
| `PI-016` | Multi-colour rapid entry with per-colour quantities                                               | `verified` | `tests/purchase-intake-sku.test.js`; real-browser intake verification                        |
| `PI-017` | Brand/size suggestions harvest only committed item values and masters, never transient keystrokes | `verified` | `tests/purchase-intake-sku.test.js`; real-browser verification on port 3107                  |
| `PI-018` | MRP is visible and editable in typed intake so cost/selling/MRP carry-forward is fully reachable  | `verified` | `tests/purchase-intake.test.js`; real-browser verification on port 3107                      |
| `PI-019` | A committed batch is unmistakable when returning to New Purchase Order                            | `verified` | `tests/purchase-intake.test.js`; real-browser verification on port 3107                      |

---

### `PI-001`: Typed, spreadsheet-paste, and scanner intake grid with 500-row cap

- **Status:** `verified`
- **Requirement:** Operators can enter supplier lines by typing in compact mode, pasting tab-separated spreadsheet rows, or scanning barcodes with a keyboard-wedge scanner, up to a 500-row cap per batch.
- **Acceptance criteria:**
  - Pasting tab-separated rows maps onto the fixed logical column order without treating commas as delimiters; a single-column barcode paste creates one row per line.
  - Pastes exceeding 500 rows are refused/dropped at paste time with a message naming pasted, maximum, and dropped counts rather than silently hiding rows.
  - Rows carrying only a type or generated name/SKU with no supplier line identity are not turned into nameless items.
- **Verification:** `tests/purchase-intake.test.js`, `tests/intake-ux-integration.test.js`

### `PI-002`: Stable physical row numbers and keyboard/scanner navigation

- **Status:** `verified`
- **Requirement:** Keyboard/scanner Enter advances smoothly without accidentally submitting the surrounding purchase-order form, and physical row numbers remain stable when rows are deleted.
- **Acceptance criteria:**
  - Enter inside the intake grid navigates cells/rows and sprouts a new row at the end without submitting the parent form.
  - Deleting a row invalidates review state but never renumbers surviving rows.
  - `beforeunload` warns while uncommitted rows have input and disarms after commit.
- **Verification:** `tests/purchase-intake.test.js`

### `PI-003`: Item type, attribute, and editable live SKU assistance

- **Status:** `verified`
- **Requirement:** Each intake row can pick a branch item type, display its effective scheme/variant attributes, and request an editable SKU suggestion for blank SKU fields.
- **Acceptance criteria:**
  - Selecting an item type renders the attributes required by its effective SKU scheme and variant metadata via the shared `intake_type_engine`.
  - Live SKU generation fills only blank SKU inputs and never overwrites a typed or edited SKU.
  - Generation failure is nonblocking and never discards operator input.
- **Verification:** `tests/purchase-intake-sku.test.js`, `tests/generation-chain.test.js`

### `PI-004`: Review-before-write preview with non-writing validation and review token

- **Status:** `verified`
- **Requirement:** Preview validates and matches every row without mutating the database and returns a review token that commit must verify.
- **Acceptance criteria:**
  - `POST /api/purchaseOrders/intake/preview` performs zero writes and returns per-row status, matches, reference resolution, errors, warnings, counts, and `review_token`.
  - Any edit in the grid invalidates decisions and `review_token` and disables commit.
  - `POST /api/purchaseOrders/intake/commit` re-runs preview and returns HTTP 409 (`review-mismatch`) if the token differs, leaving typed rows intact in the browser.
- **Verification:** `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`

### `PI-005`: Deterministic catalog matching and non-silent conflict detection

- **Status:** `verified`
- **Requirement:** Duplicate identifiers in a batch and ambiguous/conflicting catalog matches must never be silently merged.
- **Acceptance criteria:**
  - Repeated barcode, SKU, or normalized name within a batch produces blocking row errors.
  - Catalog matching runs in strict order: exact barcode (primary or alternate) -> exact SKU -> exact normalized name (always `needs-review`).
  - Barcode matching one item while SKU matches another produces `needs-review` naming both items; SKU match with an unknown barcode produces `needs-review`.
- **Verification:** `api/tests/purchase-intake.integration.cjs`

### `PI-006`: Explicit operator resolutions and alternate-only barcode attachment

- **Status:** `verified`
- **Requirement:** Operators resolve `needs-review` rows explicitly (`create-item`, `use-existing`, `attach-existing`), and attaching a barcode never overwrites an existing primary barcode.
- **Acceptance criteria:**
  - Explicit existing-item decisions re-fetch the target server-side in the active license/branch and reject deleted or foreign-branch targets.
  - `attach-existing` requires a barcode, blocks if another item owns that barcode, and appends only to alternate `barcodes` via `$addToSet`.
- **Verification:** `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`

### `PI-007`: Exact reference resolution and mandatory supplier gate

- **Status:** `verified`
- **Requirement:** Category, unit, tax, and supplier references resolve by exact active match; missing or ambiguous values are never guessed.
- **Acceptance criteria:**
  - Blank category, unit, or tax is valid; supplied but missing or ambiguous values put a create row into `needs-review`.
  - Blank supplier fails commit with `supplier-required` before writes; unresolved supplier fails with `supplier-missing` before writes. A supplied id/name pair resolving to different visible parties fails with `supplier-mismatch`; the hidden id never outranks supplier text the operator can see.
- **Verification:** `api/tests/purchase-intake.integration.cjs`

### `PI-008`: Idempotent commit creating catalog items and one PO without writing stock

- **Status:** `verified`
- **Requirement:** Commit creates needed catalog items (with `available_quantity: 0` and no stock log) and exactly one ordered purchase order, reusing prior rows/order on retry of the same `batch_id`.
- **Acceptance criteria:**
  - Retrying the exact same reviewed commit with the same `batch_id` reuses items keyed by `(license, branch, intake_batch_id, intake_row_key)` and the PO keyed by `(license, branch, intake_batch_id)`.
  - A changed or expanded payload that reuses an already committed `batch_id` is refused before writes with `batch-already-committed`; the operator starts a new batch.
  - Generated barcode values from authoritative items are copied into PO line snapshots.
  - Zero stock or receiving records are written by intake commit, even when `receive_now: true`.
  - Blank/null numeric cost defaults to `0`; blank/null MRP defaults to `selling_price`.
- **Verification:** `api/tests/purchase-intake.integration.cjs`, `api/tests/item-intake-batches.integration.cjs`

### `PI-009`: Honest partial failure reporting and batch-ID retention on retry

- **Status:** `verified`
- **Requirement:** If a runtime write failure occurs after some rows succeed, the server reports `partial-failure` with `completed_row_keys` and per-row outcomes, and the browser retains the same `batch_id` until definite completion.
- **Acceptance criteria:**
  - `partial-failure` names every completed row key and every rejected row's field errors. Deferred barcode attachments count complete only after their attachment write succeeds, and a generic item-write failure is re-read by batch/row key so an inserted row is reported `existing` rather than rejected.
  - Server row errors pin onto the matching physical row in the grid without clearing input.
  - Browser rotates `batch_id` only when the operator starts a new batch after a completed commit, and locks completed rows after `partial-failure` so catalog-written values cannot be silently revised in place.
- **Verification:** `api/tests/purchase-intake.integration.cjs`, `tests/purchase-intake.test.js`

### `PI-010`: Post-commit label printing (ordered basis) and manual receiving handoff

- **Status:** `verified`
- **Requirement:** After commit, the operator can open the shelf-label wizard with ordered quantities or hand off to the ordinary manual receiving flow.
- **Acceptance criteria:**
  - Label printing injects authoritative items with `quantityBasis: 'ordered'` and visibly flags rows without usable barcodes.
  - **Receive stock** / `receive_now` opens the normal receiving overlay (`receive_now_status: 'manual-receiving-required'`, `receiving: null`).
- **Verification:** `tests/purchase-intake.test.js`, `tests/intake-ux-integration.test.js`

### `PI-011`: Branch isolation, dual write permissions, and quantity realism guards

- **Status:** `verified`
- **Requirement:** Intake routes enforce license/branch isolation, require both purchase/receiving write and item write, and reject unrealistic or non-positive quantities.
- **Acceptance criteria:**
  - Preview and commit return 403 unless the caller holds both purchase/receiving write and item write.
  - Quantities `<= 0`, non-finite, or `> 10,000,000` are rejected before writes.
- **Verification:** `api/tests/purchase-intake.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`

### `PI-012`: Branch-policy-driven identifier generation consent defaults

- **Status:** `verified`
- **Requirement:** Per-batch SKU/barcode generation checkboxes start ticked when enabled by branch policy, respect manual unticking for the active batch, and reset to policy defaults on a fresh batch.
- **Acceptance criteria:**
  - When branch `inventory_internal_identifiers` enables SKU and/or barcode generation, the corresponding batch consent checkboxes default checked.
  - Manually unticking a box suppresses that generation for the current batch; starting a new batch re-applies branch policy defaults.
  - Server enforces branch policy independently of client flags.
- **Verification:** `tests/generation-chain.test.js`, `tests/purchase-intake-sku.test.js`

### `PI-013`: Browser-generated SKU provenance accuracy

- **Status:** `verified`
- **Requirement:** A SKU generated via `POST /api/items/generate-sku` in the browser and left unedited by the operator must persist with generated-internal provenance rather than `operator` provenance.
- **Acceptance criteria:**
  - Unedited browser-generated SKUs record generated provenance on the created item.
  - Operator-edited SKUs record `operator` provenance.
- **Verification:** `api/tests/item-intake-batches.integration.cjs` covers valid, edited, and forged/mismatched receipt outcomes; `tests/purchase-intake-sku.test.js` covers collection and invalidation in the shipped grid.

### `PI-014`: Brand and size typeahead/filtering suggestions from existing items and masters

- **Status:** `verified`
- **Requirement:** In the purchase intake table, once a brand or size has been added on any existing item in the branch (or exists in the branch Size variant master), it must appear as a selectable, filterable typeahead suggestion in subsequent rows (for example, typing `32-C` filters matching size suggestions immediately), while keeping free-text entry fully allowed.
- **Acceptance criteria:**
  - Brand suggestions include distinct non-blank brand values already saved on active items in the current branch (plus values entered earlier in the same intake session where helpful), deduplicated case-insensitively.
  - Size suggestions combine the branch Size variant master (and item-type seeded sizes) with distinct size values already used on existing branch items / attributes, deduplicated case-insensitively.
  - Typing a partial value (such as `32-C` or `Nik`) filters the dropdown/suggestion list in real time and allows keyboard or click selection.
  - Free-text entry of a brand or size not yet in the suggestions remains completely valid and unblocked.
  - Suggestions are loaded through the shared `intake_type_engine.js` and respect license/branch isolation.
- **Verification:** `tests/purchase-intake-sku.test.js`; real-browser verification on port 3101 / `PosnicPro_r7_intake` confirmed catalog/master datalist options, keyboard selection of `Jockey`, free-text `34Z`, and committed rows.

### `PI-015`: Carry forward cost, selling, and MRP prices to the next row as editable prefill

- **Status:** `verified`
- **Requirement:** When an operator adds or advances to the next row in typed purchase intake (for example, entering colour-only variants of the same garment), cost price, selling price, and MRP from the previous row carry forward as editable prefills so changing only the colour requires zero price retyping.
- **Acceptance criteria:**
  - Creating or advancing into a new blank row in typed mode prefills `cost_price`, `selling_price`, and `mrp_price` from the immediately preceding populated row when those cells on the new row are empty.
  - Prefilled prices remain freely editable; editing any price on the new row updates the value carried to the subsequent row.
  - Spreadsheet paste never gets clobbered by carry-forward prefills, and a row that only received carried-forward prices (with no item identity/name/barcode/SKU) is still treated as empty rather than becoming a nameless supplier line.
- **Verification:** `tests/purchase-intake.test.js`; real-browser verification confirmed Enter-advance prefilled cost/selling/MRP `100/150/180` as editable carried values without copying identifiers.

### `PI-016`: Multi-colour rapid entry with per-colour quantities

- **Status:** `verified`
- **Requirement:** Operators can enter one piece type (shared item type, brand, size, and prices) across multiple colours with per-colour quantities in one rapid flow (for example, 10 total pieces split across Black 4, White 3, Navy 3), expanding cleanly into normal reviewable intake rows.
- **Acceptance criteria:**
  - From the purchase intake surface, an operator can trigger a multi-colour entry flow for a base item (item type, optional brand, optional size, cost/selling/MRP, optional category/unit/tax) and enter multiple `(colour, quantity)` pairs with a visible running total quantity.
  - Submitting the multi-colour flow appends one normal intake row per colour with quantity > 0, each receiving its own stable `row_key`, suggested name, shared prices/attributes, and (when SKU consent is on) distinct SKU suggestion.
  - Zero-quantity or blank-colour entries are skipped or rejected cleanly before row expansion; negative/unrealistic quantities are refused under the same validation rules as `PI-011`.
  - Expanded rows behave identically to manually entered rows through preview, conflict detection, review token, commit, and label printing — no separate write endpoint or stock shortcut is introduced.
- **Verification:** `tests/purchase-intake-sku.test.js`; real-browser verification expanded Red 4 + Green 6 (running total 10) into ordinary rows `r2`/`r3`, generated distinct SKUs, reviewed and committed them into PO-000001 with quantities 4/6 and zero stock movement.

### `PI-017`: Brand/size suggestions harvest only committed item values and masters, never transient input

- **Status:** `verified`
- **Requirement:** (Defect-driven, GitHub issue #24 item 1.) The brand and size
  datalist suggestions must be built exclusively from committed item values
  (distinct brand/size values on saved catalog items in the branch), the
  branch variant masters, and type-seeded sizes. Transient operator input -
  keystroke fragments such as `e` or `P` captured while a cell is still being
  typed or navigated away from - must never enter the suggestion lists. This
  refines `PI-014`: the earlier "values entered earlier in the same intake
  session" harvesting is narrowed to values that were actually committed,
  because Enter-navigation blurs cells mid-typing and the blur `change` event
  was harvesting fragments into every later row's datalist.
- **Acceptance criteria:**
  - Typing a partial fragment in a brand or size cell and navigating away
    (Enter, Tab, click) never adds that fragment to any row's datalist.
  - Values harvested from catalog items and variant masters continue to appear
    exactly as under `PI-014`.
  - Brand/size values on rows of a batch that successfully commits join the
    suggestion set for subsequent rows of the session, because they are now
    committed item values.
  - Free-text entry remains fully valid and unblocked.
- **Verification:** `node --test tests/purchase-intake-sku.test.js` (PI-017 tests: fragment and uncommitted values never harvested, committed batch values join); real-browser verification on port 3107 / `PosnicPro_r7_defects`: fragment `P` blurred out of a brand cell never appeared in the next row's datalist, the uncommitted value `TransientBrand` never harvested, and `CommittedBrand` joined the session suggestions only after commit.

### `PI-018`: MRP is visible and editable in typed intake so carry-forward is fully reachable

- **Status:** `verified`
- **Requirement:** (Defect-driven, GitHub issue #24 item 2, resolving the price
  carry-forward scope question in §4 conservatively.) Quick typed mode must
  show the MRP column as an editable input so that the `PI-015` cost/selling/
  MRP carry-forward is fully reachable in typed intake. Round-7 quick mode hid
  `mrp_price` among the optional columns while paste mode exposed it but
  deliberately suppresses carry-forward, so no intake path could actually
  carry MRP forward visibly. The documented decision is the cheapest coherent
  one: surface MRP in typed mode (it is a commercial price the operator
  already expects beside cost and selling), keeping paste order and paste
  behavior unchanged.
- **Acceptance criteria:**
  - In quick typed mode the MRP input is visible and editable in every row,
    positioned with the other price columns.
  - Enter-navigation in typed mode walks the MRP cell in the same row pass as
    cost and selling, and advancing to a new row prefills MRP per `PI-015` as
    an editable carried value the operator can see and change.
  - Spreadsheet paste column order, paste suppression of carry-forward, and
    the hidden-state of genuinely optional columns (barcode, SKU, category,
    unit, tax) are unchanged.
- **Verification:** `node --test tests/purchase-intake.test.js` (PI-018 tests: MRP column visible in quick mode, Enter passes through it); real-browser verification: the MRP input renders visible in typed mode, Enter from selling lands in MRP, and advancing sprouted row 2 with the visible carried prefill `100/150/180`.

### `PI-019`: A committed batch is unmistakable when returning to New Purchase Order

- **Status:** `verified`
- **Requirement:** (Defect-driven, GitHub issue #24 item 3.) After a batch
  commits, and especially when the operator navigates away and returns to New
  Purchase Order within the session, the intake grid must be unmistakable as
  a completed, read-only batch rather than looking like a fresh editable one.
  The committed state is presented as a clearly bannered completed batch whose
  rows are collapsed into a summary by default; the operator can expand the
  rows again for review exactly as today, and the batch panel's own actions
  (open the order, receive stock, print labels, start a new batch) remain
  available.
- **Acceptance criteria:**
  - Immediately after commit and on any later return to the page in the same
    session, a prominent completed-batch banner (not just small print) states
    the batch is committed and read-only, naming the purchase order.
  - The committed rows are collapsed into a one-line-per-row or count summary
    by default; expanding them for review is one deliberate click and the
    rows remain read-only.
  - **Start a new batch** still rotates the batch exactly as before, and the
    re-open-for-review expansion never re-enables editing.
  - The form gate (`PI` shadow-save protection) behavior is unchanged.
- **Verification:** `node --test tests/purchase-intake.test.js` (PI-019 test: collapse, banner, toggle, new-batch restore); real-browser verification: after commit the grid collapsed behind the bannered `Completed batch - read-only` summary, the toggle expanded read-only rows, and navigating away and back to New Purchase Order kept the unmistakable bannered state.

---

## 3. Non-goals

- Purchase intake **never writes stock** or creates receiving documents. Physical stock counts belong exclusively to the receiving flow.
- Purchase intake does **not** silently merge duplicate barcodes, SKUs, or names.
- Purchase intake is **not** available when editing an existing purchase order.
- Purchase intake does **not** invent a separate variant-matrix database schema for multi-colour entry (`PI-016` expands into standard catalog/PO rows).
- Purchase intake does **not** guarantee multi-process distributed atomicity while the write lock remains process-local.

## 4. Open questions

1. **Multi-colour UI ergonomics (`PI-016`):** Answered conservatively in round 7: a compact inline drawer triggered from the intake toolbar. It is not an always-visible matrix and has no separate write endpoint.
2. **Price carry-forward scope (`PI-015`):** Answered conservatively in round 7: copy only `cost_price`, `selling_price`, and `mrp_price`. Type, brand, size, references, barcodes and SKUs are deliberately not copied. The round-7 defect that quick typed mode hid the MRP column (making MRP carry-forward unreachable) is resolved by `PI-018`: typed mode surfaces MRP as an editable prefill.
3. **Review-token hardening:** Answered in this port: supplier identity and resolved category/unit/tax IDs are part of the fingerprint, and commit re-runs validation before writing.
4. **Database uniqueness backstops:** Answered in this port: migration `008-intake-idempotency-backstops` installs partial unique indexes for `(license, branch, intake_batch_id, intake_row_key)` on `items` and `(license, branch, intake_batch_id)` on `purchase_orders`; pre-existing duplicate legacy rows are non-destructively flagged out of the partial indexes so the migration can still complete.

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch, including round-7 `PI-014`–`PI-016`._

### 5.1 UX flow

Entry point: `#/purchaseorders/new`, inside `frontend/modules/purchaseOrders.html`. The panel is not available when editing an existing order and is hidden for users without item write permission.

#### Typed and paste modes

The grid's logical column order is:

```text
barcode, sku, name, quantity, cost_price, selling_price, mrp_price,
category, unit, tax, item_type
```

`item_type` is last only to preserve positional paste compatibility; it is not pasted. It is chosen per row. Quick typed mode visually moves the type/attribute cell near the row number and hides the genuinely optional columns (barcode, SKU, category, unit, tax); since `PI-018` the MRP column is visible and editable in typed mode beside cost and selling. Paste mode keeps spreadsheet order.

Paste format is the normal spreadsheet clipboard shape:

- rows separated by newlines;
- cells separated by tabs;
- commas are not delimiters;
- a one-column paste of barcodes creates one barcode row per line.

The cap is **500 rows**. The client mirrors the server cap. Rows over the cap are not hidden in the grid; they are refused at paste time with a message naming pasted, maximum and dropped counts and instructing the operator to split the invoice.

#### Keyboard/scanner behavior

- Enter in a barcode cell moves to the next row's barcode cell and creates a row when needed.
- In typed mode, Enter walks visible inputs/selects/attribute inputs and sprouts the next row at the end.
- Advancing into a blank typed row prefills only `cost_price`, `selling_price`, and `mrp_price` from the immediately preceding populated row. The values are marked as carried, remain editable, do not make an otherwise empty row a supplier line, and paste-created rows do not receive them. Type, brand, size, references, SKU and barcode deliberately do not copy.
- Physical row numbers are identities. Removing a row does not renumber survivors, because labels/physical pieces may already have been hand-numbered.

#### Type and SKU assistance

Each row can choose a seeded item type. The shared `intakeTypeEngine` renders the attribute inputs required by the effective SKU scheme and/or variant metadata. Attributes are free text with native datalist suggestions; they are not forced selects. Brand suggestions combine the branch Brand variant master, distinct nonblank brands on active items in the current branch/license, and brand values of rows committed earlier in the same page session (`PI-017`: committed item values only - transient typed input is never harvested, because Enter-navigation blurs cells mid-typing and the blur change leaked keystroke fragments into every later row's datalist). Size suggestions combine type-seeded sizes, the branch Size variant master, and distinct size/variant values already present on active branch items. Values are deduplicated case-insensitively and partial typing is filtered by the browser's native datalist UI while unseen free text remains valid.

When SKU generation consent is on and required scheme attributes exist, the browser debounce-calls `POST /api/items/generate-sku`. The answer lands in the SKU input marked generated and remains editable. A typed or edited value is never overwritten. Failure is a row warning/nonblocking state.

#### Multi-colour rapid entry

The intake toolbar offers **Multi-colour entry**, implemented as a compact inline drawer rather than a persistent variant matrix or modal. The operator chooses the base type, shared brand/size attributes, prices, and optional category/unit/tax once, then enters colour/quantity rows. The drawer shows a running total. Blank rows are ignored; a colour without a positive realistic quantity, a positive quantity without a colour, duplicate colours, negative/non-finite quantities, and quantities over 10,000,000 are rejected before expansion.

Expansion writes nothing by itself. It fills ordinary intake grid rows - reusing blank rows where possible and appending stable-keyed rows when needed - with one row per positive colour quantity, shared prices/references/attributes, the line colour, a generated editable name suggestion, and the normal debounced SKU suggestion. Preview, review-token validation, commit, labels and receiving follow exactly the ordinary intake path.

#### Review and commit UX

1. Operator clicks review.
2. Browser posts the payload to preview.
3. Server returns row statuses, references, errors/warnings, counts and `review_token`.
4. Browser renders the rows and decision buttons. Commit is disabled while any row is `error` or `needs-review`, supplier is not resolved, or no token exists.
5. Choosing a decision stores `resolution`/`existing_item_id` for that stable row key and immediately re-reviews.
6. Commit posts the same canonical payload plus `review_token`.
7. After successful commit the grid becomes read-only evidence, collapsed behind a prominent `Completed batch - read-only` banner (`PI-019`) with a one-click review expansion that never re-enables editing. **Start a new batch** rotates the batch id and resets consent checkboxes to branch policy defaults.
8. The success panel offers purchase-order link, **Receive stock** and **Print labels**.

Any edit invalidates decisions/token and disables commit. A refused commit does not clear the grid; row-keyed server errors are pinned onto the matching numbered rows.

`beforeunload` is armed while uncommitted rows contain input. It cannot save data but prevents silent loss on refresh/navigation. A committed batch no longer warns.

### 5.2 API contracts

Routes are deliberately registered before `/:id` in `api/src/routes/purchase-orders.routes.js`.

Both routes require purchase/receiving write permission and item write permission. Queries are scoped to license and current branch.

#### `POST /api/purchaseOrders/intake/preview`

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

#### `POST /api/purchaseOrders/intake/commit`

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

### 5.3 Matching and validation rules

#### Batch shape

- `batch_id`: 8-100 chars, letters/digits/dash/underscore only.
- row keys: unique, 1-80 chars.
- 1-500 rows.
- quantity must be finite and greater than zero.
- quantity above **10,000,000** is rejected as unrealistic.
- supplied cost/selling/MRP must be finite and nonnegative.
- product names over 200 characters and barcodes over 64 characters are rejected in preview, matching the catalog batch write contract instead of being truncated into a different item.
- blank cost defaults to zero in the item batch.
- blank MRP defaults to selling price in the item batch.
- rows creating an item require a valid nonnegative selling price. Existing-item rows keep the item's price.

#### In-batch duplicates

Blocking errors, never merges:

- repeated barcode;
- repeated SKU;
- repeated normalized product name (trimmed, whitespace-collapsed, case-insensitive).

#### Catalog matching order

For rows not explicitly resolved by the operator:

1. exact barcode in primary `barcode_id` or alternate `barcodes`;
2. exact SKU in `itemid`;
3. exact normalized name as a reviewable candidate only.

Items already created by the same batch are excluded from matching so retry does not change its own fingerprint.

Cross-identifier conflict: if barcode matches one item and SKU matches a different item, neither wins. The row is `needs-review` with a conflict object naming both items.

Name matches are always `needs-review`; the operator must confirm same product. A SKU match carrying an unknown barcode is also `needs-review`: it may be packaging change (attach alternate) or a genuinely different product.

#### Explicit resolutions

Allowed `resolution` values are `auto`, `create-item`, `attach-existing`, `use-existing`.

`create-item` is an operator override of reviewable name matching: it does not force the row back to `needs-review`, but it does not bypass authoritative uniqueness or exact duplicate validation. An existing owner of the same barcode/SKU, or an exact active item with the same name/barcode/effective prices in the branch, remains a blocking row error. Items already written by the same intake batch are excluded so an exact retry stays reusable.

For explicit existing-item decisions:

- `existing_item_id` must be a valid ObjectId;
- target is re-fetched server-side in current license/branch and not deleted;
- `attach-existing` requires a barcode;
- an already-present barcode is a warning;
- a barcode owned by another item is a blocking error;
- commit attaches only as an alternate entry in `barcodes`; primary manufacturer barcodes are never overwritten.

#### Reference resolution

`category`, `unit` and `tax` use exact active-name resolution shared with the item batch service. Blank is valid. Supplied but missing or ambiguous values make a create row `needs-review`; the server never guesses the first match.

Supplier is stricter because purchase orders require one:

- supplier id is tried first only when the supplied visible name belongs to that same supplier; otherwise the pair is `supplier-mismatch` rather than silently billing the hidden id;
- branch supplier-sharing rules are respected;
- blank supplier -> commit code `supplier-required` before writes;
- supplied but unresolved supplier -> `supplier-missing` before writes;
- `expected_date` must be blank or a valid `YYYY-MM-DD` calendar date before any catalog write.

### 5.4 Review token semantics

The token is SHA-256 over canonical JSON containing:

- canonical payload;
- branch id;
- license id;
- per-row fingerprint (`<row status>:<matched item id or blank>`), resolved supplier identity, and resolved category/unit/tax reference identity.

It is an accidental-mismatch guard, not a credential.

### 5.5 Commit write chain

Inside the shared license/branch-scoped write lock:

1. Look for an existing purchase order with this `intake_batch_id` in the branch/license wall. If found, reuse it.
2. Reuse items already carrying `(intake_batch_id, intake_row_key)` for this batch.
3. Validate explicit `use-existing`/`attach-existing` targets and queue reviewed missing barcodes for attachment; those attachment writes are deferred until after new-item creation so a rejected create row does not leave unrelated catalog mutation behind.
4. Send remaining `create-item` rows in one call to `item-intake-batches.createBatch` with the same `batchId`.
5. If any catalog row is rejected after prior writes, return `partial-failure` with `completed_row_keys` and per-row outcomes. An untagged database/runtime interruption inside the write section is also classified as `partial-failure`; the service re-reads rows carrying the batch key where possible so the response names recoverable completed rows instead of escaping as an opaque server error. The same recovery applies when the item repository reports a post-insert failure through its generic failed result after the row was inserted.
6. After catalog creation succeeds, write queued barcode attachments with `$addToSet` into `barcodes`; an `attach-existing` row counts complete only after that attachment write succeeds (or the barcode was already present).
7. Create exactly one purchase order through the ordinary purchase-order repository. Lines use authoritative item barcode snapshots, quantity, cost and `intake_row_key`.
8. Return rows in the operator's original intake order.

Purchase order line shape sent to the repository:

```js
{
  (item_id, item_name, barcode_id, qty_ordered, unit_cost, intake_row_key);
}
```

The order itself includes `supplier_id`, `supplier_name`, `expected_date`, `notes`, `status: 'ordered'` and `intake_batch_id`.

### 5.6 Item creation semantics delegated to the batch service

The item batch contract is a standalone catalog batch service intake commits through:

- validation of ordinary input happens before first write;
- generated identifiers are optional and server-policy checked;
- internal barcodes are random 8-digit values starting `2`; internal SKUs start `9` (or scheme-rendered when an item type and scheme apply);
- blank SKU remains valid and the legacy repository may assign its numeric `itemid` fallback;
- `inventory: true` is passed so intake-created items track stock under normal item-form behavior;
- `available_quantity: 0` is passed and item-creation stock logging is explicitly suppressed;
- brand from `attributes.brand`/`brand` lands on the item;
- size/colour remain generation inputs until the variant model can represent them truthfully;
- `identifier_provenance` records operator/generated-internal origins as the batch service understands them.

### 5.7 Idempotency model

Identity:

- batch: `batch_id`;
- item row: `(license, branch, intake_batch_id, intake_row_key)`;
- purchase order: `(license, branch, intake_batch_id)`.

The implementation reads those keys inside the process-local write lock and reuses existing rows/orders. Each batch-written item also records a deterministic fingerprint of the reviewed row before server generation fills blanks. An exact retry matches that fingerprint and is reused. A same-batch retry whose row content changed is refused with `written-row-changed`; the browser locks completed rows after `partial-failure` so an operator cannot silently edit data already written to the catalog. The recovery path is to restore the reviewed values and commit again, then correct the catalog item through its normal editing flow after the batch is finished.

### 5.8 Error surfacing

The browser uses `quietStatuses` for 400/409 and parses the response body. Server row errors are keyed by stable `row_key` and pinned on the matching physical row. If rows cannot be mapped, their messages are appended to the toast.

`partial-failure` explicitly means some rows may already be written:

```json
{
  "code": "partial-failure",
  "completed_row_keys": ["r1", "r2"],
  "rows": [
    { "row_key": "r1", "status": "created", "item_id": "…" },
    {
      "row_key": "r3",
      "status": "rejected",
      "errors": [{ "field": "write", "message": "…" }]
    }
  ]
}
```

The client keeps the same batch id after network failure or partial failure. Once a purchase order exists, the stored intake review token distinguishes an exact retry (safe reuse) from a changed payload piggybacking on that batch id (refused before any write).

### 5.9 Labels and receiving follow-through

After commit, label printing calls the shared shelf-label wizard with injected entries:

```js
PosnicShelfLabels.open(null, {
  entries: [{ item, copies }],
  quantityBasis: "ordered",
  source: { type: "purchase-intake", batch_id },
});
```

Authoritative item data is loaded through the Items API in chunks of at most 100 ids. Rows without usable barcodes are visibly flagged and offer an in-place barcode generation escape rather than silently printing without barcodes.

`receive_now` routes to the normal purchase-order receiving overlay; it is not a stock write inside intake.

### 5.10 Settings, permissions, and sync classification

- Purchase/receiving write plus item write is required for preview and commit.
- Internal barcode/SKU generation is controlled by branch `inventory_internal_identifiers` and per-batch consent (which defaults ticked to the branch policy). Migration 007 repairs invalid SKU scheme templates only; scheme rows are never treated as operator consent, and the branch policy remains unset/off until explicitly saved.
- Item type metadata comes from seeded `item_types` and effective SKU schemes.
- No independent feature switch exists.

Sync classification (`api/src/sync/collections.json`):

- `items`: existing branch lane, including intake identity/provenance fields.
- `purchase_orders`: branch lane.
- references (`categories`, `variants`, `item_types`, suppliers/units/taxes): existing lanes.
- preview state and review tokens have no independent sync lane. The exact `intake_review_token` persisted on a committed purchase order is immutable audit metadata inside the existing `purchase_orders` lane; uncommitted preview state is browser/request-local and never synchronized.
- migration 008 duplicate-quarantine markers are repair metadata embedded on existing `items`/`purchase_orders` documents and travel with those existing lanes; no independent collection or replayable command is introduced.

Round-7 ergonomics introduce no new persisted collection or field: typeahead data is read from the already synchronized `items`, `variants` and `item_types` lanes; multi-colour rows persist only as ordinary `items`/`purchase_orders`; carry-forward markers are browser-local DOM state and never sync.

Gateway/sync-agent lane delivery is not proven in this checkout; do not claim end-to-end cloud synchronization until verified there.

### 5.11 Known limitations

- **Process-local ordering with database backstops:** the write lock remains process-local, but migration 008 enforces item `(batch,row)` and order `(batch)` uniqueness. A multi-process race is rejected rather than silently duplicated; atomic multi-write rollback is still not guaranteed.
- **Sequential reference resolution:** lookups can become N+1-heavy near 500 rows.
- **Blank SKU fallback:** can still result in the legacy numeric `itemid`.
- **PO edit lineage:** editing a purchase order re-attaches `intake_row_key` by item queues plus line position; reordered or duplicate lines can misattribute physical-row lineage.
- **Historical size harvesting:** the typeahead reads top-level `size`, size variant axis/value pairs, and persisted size-like attributes when the Items API returns them. Because intake-created catalog rows still do not persist arbitrary colour/size attributes (§5.6), newly entered free-text sizes are available later in the same browser session but cannot reappear after reload until the variant model persists them.

### 5.12 Tests

- `api/tests/purchase-intake.integration.cjs` — matching, conflicts, duplicate rows, references, generation snapshots, token mismatch, retry, attach-as-alternate, tenant isolation, partial failure and no-stock boundary.
- `tests/purchase-intake.test.js` — shipped DOM panel: paste parsing, scanner Enter flow, review/commit payload, decisions, labels, failure honesty, price carry-forward and paste suppression.
- `tests/purchase-intake-sku.test.js` — type columns, attributes, catalog/master datalist suggestions, session suggestions, debounced generation, consent, typed-SKU protection, blank-brand SKU-template collapse, and multi-colour validation/expansion.
- `tests/intake-ux-integration.test.js` — round-6 intake UX, receive layout and PO integration gates.
- `tests/generation-chain.test.js` — round-6 end-to-end SKU/barcode generation chain.
- `api/tests/item-intake-batches.integration.cjs` — catalog batch service contract, including browser-generated SKU receipts/provenance.
- `api/tests/intake-idempotency-backstops.integration.cjs` — database uniqueness backstops for retried batch rows and orders, including safe migration past legacy duplicates.
- `api/tests/identifier-repair-barcodes.integration.cjs` — policy-gated in-place barcode generation for barcodeless labels.
- `api/tests/qa-round5-guards.integration.cjs` — quantity realism, negative quantity and related round-5 regression guards.
