# Receiving pricing overlay specification

**Audience:** owner/maintainer of this fork. This describes the implemented receiving-time pricing feature and its exact write semantics.

Primary files:

- `api/src/services/receiving-pricing.js`
- `api/src/helpers/margin-pricing.js`
- `api/src/models/receiving.model.js`
- `api/src/controllers/receivings.controller.js`
- `api/src/repositories/item.repository.js`
- `frontend/static/script/js/modules/js/receiving_add.js`
- Receiving panel markup in `frontend/modules/purchaseOrders.html` / receiving page composition
- `frontend/pages_css_js_map.json` — ships `../api/src/helpers/margin-pricing.js` verbatim into the browser bundle
- Settings controls in `frontend/modules/settings_write.html` and `frontend/static/script/js/modules/js/settings.js`

## Purpose

Supplier invoices often reveal a new cost at the moment stock is counted at the door. The receiving screen can suggest a selling price from a margin/markup percentage, let the operator decide row by row, and write reviewed price changes after the receiving write succeeds.

The central rule is **silence is not consent**. A collapsed or untouched pricing panel writes nothing. Rows the operator never decided are absent from `price_updates`, and absent rows are never written. Receiving stock does not automatically change prices.

## User stories

- As a receiving operator, I can see cost, current selling price, MRP and a margin-based suggestion while receiving goods.
- As the owner, I can edit one row, click one suggestion, or explicitly apply suggestions to all rows.
- As the owner, blank MRP means “not decided here”, not “write zero over the existing MRP”.
- As the owner, selling price may not exceed MRP; a violation blocks the receiving save before anything is written.
- As the owner, if a price write is refused after the stock write because something raced in between, the response names it in `price_results` rather than hiding it.

## UX flow

The pricing panel lives inside the receiving flow implemented by `frontend/static/script/js/modules/js/receiving_add.js`.

1. Operator adds receiving lines.
2. Operator opens the pricing panel. Merely opening it writes nothing.
3. The panel loads current item data. Items in a variant family are expanded to family rows where applicable; the row actually being received carries quantity/cost and sibling rows start with their own catalog values.
4. Default margin/mode come from general settings:
   - `receiving_default_margin` — blank means no automatic margin percentage;
   - `receiving_margin_mode` — `margin` or `markup`.
5. Suggestions are links, not writes.
6. A row becomes `dirty` only through explicit operator action:
   - editing its selling/MRP input;
   - clicking that row's suggestion;
   - clicking the panel-level apply-suggestions action.
7. On save, only dirty rows enter `price_updates`. The live inputs are read one final time before constructing the payload.
8. The ordinary receiving payload is submitted with `price_updates` attached.

The panel also has a nonblocking GST threshold hint: when an HSN-carrying item's edited selling price crosses a curated price threshold, it warns that the item's tax rate may need review. It never changes tax.

## Shared pricing arithmetic

`api/src/helpers/margin-pricing.js` is the single implementation. The frontend ships the same file verbatim through the asset map rather than reimplementing the formulas.

Exact formulas:

```text
margin mode  selling = cost / (1 - margin/100)   margin is percent OF selling
markup mode  selling = cost * (1 + margin/100)   margin is percent ON cost
```

Behavior:

- zero/negative cost returns `null` — no basis for a suggestion;
- margin percentage must be finite and nonnegative;
- margin mode at or above 100% is invalid;
- results are rounded to two decimals;
- no positive cost means no suggestion, not a zero price.

The helper also knows both price-rule violations (`exceeds_mrp`, `below_cost`), but the receiving validation/apply path specifically blocks `exceeds_mrp`. Do not infer that every helper rule is automatically a receiving blocker; read the caller.

## Request shape

`price_updates` is an optional array on the ordinary receiving create/update payload:

```json
{
  "supplier_name": "ABC Traders",
  "source_po_id": "665f…",
  "items": [
    {
      "item_id": "665f0d…",
      "item_name": "Shirt 42 Navy",
      "item_quantity": "12",
      "purchase_unit_cost": 20
    }
  ],
  "price_updates": [
    {
      "item_id": "665f0d…",
      "selling_price": 32.5,
      "mrp_price": 35
    }
  ]
}
```

Important exact details:

- fields are `selling_price` and `mrp_price`, not `new_*`;
- there is no barcode key in the pricing row contract;
- `mrp_price` may be omitted. Blank MRP is never written;
- rows are capped at 500;
- unrelated keys are discarded by `cleanRows`.

## Server validation semantics

`api/src/services/receiving-pricing.js` exposes two phases.

### `validate()`

Runs before the receiving or item write. It:

1. verifies `price_updates`, when present, is an array;
2. validates each `item_id` as an ObjectId;
3. loads the live item in the current license;
4. checks branch availability when branch data exists: if the item has non-empty `branch_access`, the active branch must be in it or match `branch_id`;
5. parses present `selling_price`/`mrp_price` as finite nonnegative numbers and rounds to two decimals;
6. ignores a row that carries no decided fields;
7. evaluates the merged item + update for the MRP cap. Selling above MRP is a blocking error for the whole save.

This validation deliberately uses live catalog data; the browser is not authoritative.

### Purchase-order detached-line guard

Before validation is used, `receiving.model.js` applies a PO-specific guard: when `source_po_id` exists, every `price_updates` row must name an item whose receiving line has quantity greater than zero. A zero-quantity/deferred line is not being received now and cannot carry a price decision in this write. The whole save is refused with:

```text
Price updates can only be saved for purchase-order lines being received now.
```

This is a binding to positive-quantity lines in the submitted receiving. It is not a full independent proof that every item belongs to the original purchase-order document; do not overstate it.

### `apply()`

Runs after the receiving write. Each validated row goes through `item.repository.applyReceivingPrice`, which:

- re-fetches the item in the license;
- revalidates finite nonnegative values;
- re-checks merged MRP cap;
- enforces the selling-price hold/write guard;
- writes only the decided fields;
- writes price history/change log entries with process `Receiving`;
- nudges sync.

Apply is best-effort per row **after** validation passed. Individual refusals are collected and returned, not silently dropped. They do not roll back the receiving write.

Success data therefore includes:

```json
{
  "receiving_id": "665f…",
  "receiving_status": "Open",
  "price_results": [
    {
      "item_id": "665f0d…",
      "item_name": "Shirt 42 Navy",
      "applied": true,
      "held": false,
      "message": "Price updated"
    }
  ]
}
```

or, for an update, `{ modified, price_results }`.

## Quantity and over-receive guards

Round-5 QA added guards in the same receiving write path:

- malformed, blank, nonfinite or negative line quantity → refusal before write with `Enter a valid non-negative quantity.`;
- positive quantity on a purchase-order receiving may not exceed outstanding quantity on that PO;
- exact over-receive error shape:

```text
Cannot receive <qty> of <name> - only <allowed> is outstanding on this purchase order. Correct the quantity or cancel the remainder.
```

Existing partial receivings reduce what remains outstanding. Editing an existing receiving keeps its own update rules; the over-receive guard shown here is for the create path.

## Permission model

Create/update first require normal receiving write permission. If the request has a non-empty `price_updates` array, `api/src/controllers/receivings.controller.js` additionally requires item write and returns 403 otherwise:

```text
Updating item prices requires item write permission
```

A bare receiving remains available to receiving-only staff. Client visibility is convenience only; server permission is authoritative.

## Error behavior

- malformed `price_updates` → refusal before receiving write;
- invalid/nonnegative price violation → refusal before receiving write;
- selling above MRP → refusal before receiving write;
- detached/zero-quantity PO price row → refusal before receiving write;
- negative/nonfinite quantity → refusal before receiving write;
- over-receive → refusal before receiving write;
- item write permission missing → 403 before write;
- a price hold or race discovered during `apply()` → receiving remains written and the row is reported in `price_results` with `held`/`message`.

Do not describe the whole stock+price operation as transactionally atomic. Validation is before-write, but apply happens after the receiving write by design.

## Data model impact

No new collection exists.

- `price_updates` is request-only operational input.
- Resulting item prices are ordinary fields on `items` and sync through the existing `items` branch lane.
- Price/history records use existing history lanes (`price_history` / item change logging behavior).
- Receiving documents remain ordinary `receivings` branch-lane records.

## Settings

The receiving settings tab in Inventory/Settings carries:

- `receiving_default_margin` — blank means operator chooses;
- `receiving_margin_mode` — `margin` or `markup`.

These are module settings, not Features-card controls. Server-side setting normalization caps margin input to 0-999 and normalizes mode.

## Edge cases pinned by QA loops

- Blank MRP is omitted rather than written as zero.
- Clicking/apply-all is explicit consent; merely displaying a suggestion is not.
- Dirty rows survive line rebuilds keyed by item so quantity edits do not erase decisions.
- Variant-family rows may be shown even when only one family member is being received; zero-quantity family members still require deliberate operator decisions and are subject to PO-line rules.
- GST threshold crossing is a warning only.
- The client/server margin arithmetic must not drift; this is why the helper file is shared verbatim.
- Validation-before-write prevents an over-MRP price and its receiving from disagreeing about which happened.
- Apply-after-write is honest about races through `price_results`.

## Known limitations

- Not transactionally atomic across receivings and items.
- Branch enforcement is incomplete for malformed/legacy items. Validation checks branch access only inside a non-empty `branch_access` guard, and `applyReceivingPrice` loads by `_id` + license without a branch predicate. A foreign-branch item with missing/empty `branch_access` can therefore slip through in current code. This is unresolved round-4 debt.
- Price rows bind to positive-quantity submitted receiving lines, but the implementation does not independently verify every updated item against the original purchase-order line snapshot beyond that check.
- The pricing engine handles simple margin/markup only. It does not implement tax-inclusive price cascades, psychological price points, supplier-specific rules or automatic tax changes.
- `below_cost` exists in the shared rule helper but receiving validation blocks only the MRP violation; below-cost behavior may instead interact with selling-price hold/bulk tooling depending on the path. Document actual caller behavior when changing it.

## Tests

- `api/tests/receiving-pricing.integration.cjs` — validation-before-write, MRP cap, permissions, apply-after-write and result reporting.
- `api/tests/qa-round5-guards.integration.cjs` — negative quantities, realistic quantities, over-receive and detached price-update guards.
- `tests/receiving-pricing.test.js` — shipped DOM behavior: collapsed/untouched writes nothing, suggestions, dirty rows, blank MRP omission and settings.
- `tests/receiving-pricing-threshold.test.js` — HSN threshold warning behavior.
