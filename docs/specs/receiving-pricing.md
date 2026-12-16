# Receiving pricing overlay specification

- **Requirement prefix:** `RP-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/services/receiving-pricing.js`
  - `api/src/helpers/margin-pricing.js`
  - `api/src/models/receiving.model.js`
  - `api/src/controllers/receivings.controller.js`
  - `api/src/repositories/item.repository.js`
  - `frontend/static/script/js/modules/js/receiving_add.js`
  - Pricing panel markup in `frontend/modules/receivings_write.html`; purchase-order receive pricing rows in `frontend/modules/purchaseOrders.html`
  - `frontend/pages_css_js_map.json` — ships `../api/src/helpers/margin-pricing.js` verbatim into the browser bundle
  - Settings controls in `frontend/modules/settings_write.html` and `frontend/static/script/js/modules/js/settings.js`

## 1. Purpose and problem statement

Supplier invoices often reveal a new cost at the moment stock is counted at the door. The receiving pricing overlay lets an operator review cost, current selling price, MRP, and a margin/markup-based suggestion while receiving goods, decide row by row, and write reviewed price changes after the receiving write succeeds.

The central invariant is **silence is not consent**: a collapsed or untouched pricing panel writes nothing, and undecided rows are never sent in `price_updates`.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                                   | Status        | Verification                                                                                    |
| -------- | --------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------- |
| `RP-001` | Explicit operator consent (`dirty` rows only) — untouched panel writes nothing                | `verified`    | `tests/receiving-pricing.test.js`                                                               |
| `RP-002` | Single shared margin/markup arithmetic between server and browser                             | `verified`    | `api/tests/receiving-pricing.integration.cjs`, `tests/receiving-pricing.test.js`                |
| `RP-003` | Blank MRP means "not decided" and never overwrites existing MRP with zero                     | `verified`    | `tests/receiving-pricing.test.js`, `api/tests/receiving-pricing.integration.cjs`                |
| `RP-004` | Before-write MRP cap validation (`selling_price <= mrp_price`) and detached PO-line guard     | `verified`    | `api/tests/receiving-pricing.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`     |
| `RP-005` | After-write per-row price apply with honest `price_results` reporting and `Receiving` history | `verified`    | `api/tests/receiving-pricing.integration.cjs`                                                   |
| `RP-006` | Permission gate (receiving write + item write for prices) and branch isolation                | `implemented` | `api/tests/receiving-pricing.integration.cjs` (legacy empty `branch_access` gap open; see §5.5) |
| `RP-007` | Receiving quantity realism and purchase-order over-receive guards                             | `verified`    | `api/tests/qa-round5-guards.integration.cjs`                                                    |
| `RP-008` | Non-blocking HSN/GST price-threshold warning and Inventory Settings margin defaults           | `verified`    | `tests/receiving-pricing-threshold.test.js`, `tests/receiving-pricing.test.js`                      |

---

### `RP-001`: Explicit operator consent (`dirty` rows only) — untouched panel writes nothing

- **Status:** `verified`
- **Requirement:** Opening or ignoring the pricing panel writes no prices; only rows explicitly edited or accepted by the operator enter `price_updates`.
- **Acceptance criteria:**
  - A row becomes `dirty` only on manual edit, clicking its suggestion link, or clicking the panel-level apply-suggestions action.
  - Dirty rows survive line rebuilds keyed by item id so quantity edits do not discard decisions.
- **Verification:** `tests/receiving-pricing.test.js`; browser verification on the port build (§5.7) captured an untouched PO receiving payload with `price_updates: []`.

### `RP-002`: Single shared margin/markup arithmetic between server and browser

- **Status:** `verified`
- **Requirement:** Client and server execute the exact same `api/src/helpers/margin-pricing.js` file verbatim so suggestions never drift.
- **Acceptance criteria:**
  - Margin mode uses `cost / (1 - margin/100)` (invalid for `margin >= 100`); markup mode uses `cost * (1 + margin/100)`; results round to 2 decimals.
  - Zero or negative cost returns `null` (no suggestion, never zero).
- **Verification:** `api/tests/receiving-pricing.integration.cjs`, `tests/receiving-pricing.test.js`

### `RP-003`: Blank MRP means "not decided" and never overwrites existing MRP with zero

- **Status:** `verified`
- **Requirement:** Omitting or leaving MRP blank in a pricing row preserves the item's existing MRP rather than writing `0`.
- **Acceptance criteria:**
  - Blank MRP is omitted from `price_updates` and untouched by `applyReceivingPrice`.
- **Verification:** `tests/receiving-pricing.test.js`, `api/tests/receiving-pricing.integration.cjs`

### `RP-004`: Before-write MRP cap validation (`selling_price <= mrp_price`) and detached PO-line guard

- **Status:** `verified`
- **Requirement:** Server validates `price_updates` against live catalog records before writing stock: selling above MRP blocks the whole save, and PO receivings refuse price updates for zero-quantity/deferred lines.
- **Acceptance criteria:**
  - Merged `selling_price > mrp_price` rejects the save before any receiving or item write.
  - When `source_po_id` is set, every `price_updates` item must have `quantity > 0` on the submitted receiving or the save is refused.
- **Verification:** `api/tests/receiving-pricing.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`

### `RP-005`: After-write per-row price apply with honest `price_results` reporting and `Receiving` history

- **Status:** `verified`
- **Requirement:** Validated price updates apply per row after the receiving write via `item.repository.applyReceivingPrice`, logging `Receiving` price history and returning per-row `price_results` including any race/hold refusals.
- **Acceptance criteria:**
  - Each row in `price_results` reports `{ item_id, item_name, applied, held, message }`.
  - A late price hold or race is reported honestly without silently dropping it.
- **Verification:** `api/tests/receiving-pricing.integration.cjs`

### `RP-006`: Permission gate (receiving write + item write for prices) and branch isolation

- **Status:** `implemented`
- **Requirement:** Bare receiving requires receiving write; a non-empty `price_updates` array additionally requires item write (HTTP 403 otherwise) and must only update items accessible to the active branch.
- **Acceptance criteria:**
  - Non-empty `price_updates` without item write returns 403 (`Updating item prices requires item write permission`).
  - Foreign-branch items cannot be updated even when `branch_access` is empty/missing. _(Not yet met: legacy items with empty `branch_access` bypass the current check; see §5.5.)_
- **Verification:** `api/tests/receiving-pricing.integration.cjs` (branch-isolation hardening for legacy items open)

### `RP-007`: Receiving quantity realism and purchase-order over-receive guards

- **Status:** `verified`
- **Requirement:** Receiving creation rejects malformed/negative quantities and refuses positive PO receiving quantities exceeding the PO's remaining outstanding quantity.
- **Acceptance criteria:**
  - Blank, nonfinite, or negative quantity fails before write (`Enter a valid non-negative quantity.`).
  - Over-receiving a PO line fails before write naming the attempted quantity, item name, and allowed outstanding quantity.
- **Verification:** `api/tests/qa-round5-guards.integration.cjs`

### `RP-008`: Non-blocking HSN/GST price-threshold warning and Inventory Settings margin defaults

- **Status:** `verified`
- **Requirement:** Crossing a curated HSN price threshold shows a non-blocking tax-review warning (never changing tax), and default margin/mode live in Inventory Settings (not a Features card).
- **Acceptance criteria:**
  - Crossing a curated threshold displays a warning without mutating tax fields.
  - Staying on the same side of the threshold, or pricing an item without an HSN, produces no warning or lookup noise.
  - `receiving_default_margin` (0-999 or blank) and `receiving_margin_mode` (`margin` | `markup`) persist on `branches` with presence-gated writes.
- **Verification:** `tests/receiving-pricing-threshold.test.js` (threshold crossing, same-side quiet, no-HSN quiet, non-blocking collect) and `tests/receiving-pricing.test.js` (margin/mode persistence).

## 3. Non-goals

- Stock receiving and price updates are **not** wrapped in a single multi-collection database transaction; validation runs before write and apply runs after write with explicit `price_results`.
- Receiving pricing does **not** clear an existing MRP when MRP is left blank.
- Receiving pricing does **not** automatically alter item tax rates when an HSN threshold is crossed.
- The margin helper does **not** implement tax-inclusive price cascades, psychological rounding, or supplier-specific pricing rules.

## 4. Open questions

1. **Legacy branch-scoping hole (`RP-006`):** Add a branch predicate to `applyReceivingPrice` and tighten `receiving-pricing.validate()` for items with empty `branch_access`.
2. **Large-receipt lookup batching:** The browser currently issues per-line item lookups plus variant-family lookups; should this batch into a single bulk lookup endpoint?

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch._

### 5.1 UX flow

Implemented in `frontend/static/script/js/modules/js/receiving_add.js` (also refined in round 6 `51f7cbfd` for receive layout). Opening the pricing panel loads live item data (expanding variant families where applicable), reads `receiving_default_margin` and `receiving_margin_mode`, and tracks `dirty` rows explicitly. Rows carry the item's current selling price as baseline and its HSN when present. Editing a price asks `/api/hsn/rate-suggestion` once; if the edit crosses the rule's threshold, a warning icon names the threshold and both rates without blocking or changing tax. On save, only `dirty` rows enter `price_updates` on the ordinary receiving payload.

### 5.2 Request and response contract

Optional `price_updates` array (max 500 rows) on receiving create/update:

```json
"price_updates": [
  { "item_id": "665f0d…", "selling_price": 32.5, "mrp_price": 35 }
]
```

Fields are `selling_price` and optional `mrp_price` (rounded to 2 decimals; unrelated keys stripped by `cleanRows`). Response adds `price_results: [{ item_id, item_name, applied, held, message }]`.

### 5.3 Validation, guards, and apply phases

- `receiving.model.js` enforces quantity validation (`Enter a valid non-negative quantity.`), PO over-receive guard (`Cannot receive <qty> of <name> - only <allowed> is outstanding on this purchase order...`), and detached PO-line guard (`Price updates can only be saved for purchase-order lines being received now.`).
- `receiving-pricing.validate()` checks array shape, ObjectIds, live license items, branch availability (when `branch_access` non-empty), finite nonnegative numbers, and merged `selling_price <= mrp_price`.
- `receiving-pricing.apply()` runs post-write through `item.repository.applyReceivingPrice`, re-checking MRP cap and price-hold guards, writing decided fields, logging `Receiving` price history, and nudging sync.

### 5.4 Permissions, settings, and sync classification

- Bare receiving: receiving write. Non-empty `price_updates`: also requires item write (403 otherwise).
- Settings on `branches` (`global` lane): `receiving_default_margin`, `receiving_margin_mode`.
- No new collection: `items`, `price_history`, and `receivings` use their existing `branch` lanes.

### 5.5 Known limitations

- Non-transactional across `receivings` and `items`.
- Legacy items with missing/empty `branch_access` bypass branch checking in `validate()` and `applyReceivingPrice` (`RP-006`).
- PO-line guard binds to positive-quantity submitted receiving lines rather than re-verifying against the original PO snapshot independently.
- `below_cost` exists in `margin-pricing.js`, but receiving validation blocks only `exceeds_mrp`.

### 5.6 Tests

- `api/tests/receiving-pricing.integration.cjs` — validation-before-write, MRP cap, permissions, apply-after-write, result reporting.
- `api/tests/qa-round5-guards.integration.cjs` — negative/realistic quantities, over-receive, detached price-update guards.
- `tests/receiving-pricing.test.js` — DOM behavior: untouched writes nothing, suggestions, dirty rows, blank MRP omission, settings.
- `tests/receiving-pricing-threshold.test.js` — HSN/GST threshold hint crossing, quiet same-side edits, no-HSN quiet behavior and non-blocking collect (`RP-008`).
- `tests/intake-ux-integration.test.js` — round-6 receive layout checks.

### 5.7 Browser verification on the issue branch

Verified in headless Chrome against the isolated port build (`http://127.0.0.1:3114`, database `PosnicPro_port_receiving`) using purchase order `PO-000044` with two lines whose order costs (`80`, `150`) differed from their catalog costs (`60`, `120`):

- the purchase-order receive surface appeared with both pricing rows and editable cost, selling-price and MRP inputs (`100/120` and `200/240`);
- a first partial receiving with no price edits sent exactly `price_updates: []`; both catalog prices stayed `100/120` and `200/240` while stock increased;
- a second receiving edited only the first row's selling price to `110` and sent exactly one update, `{ item_id: "6b21e226bb9fdbef250ce993", selling_price: 110 }`;
- after the successful receiving the dirty item was `110` with unchanged MRP `120`, the untouched item remained `200/240`, final stock was `2` and `3`, and a `Receiving` price-history row was written.
