# Item barcodes

A non-empty barcode identifies one sellable item within a shop branch. Each
variant needs its own code. Primary and alternate barcodes share this rule;
the same item may have several codes. Blank barcodes remain valid for products
that are selected by name. Separate branches may use the same code.

Creating or editing an item reports the conflicting barcode and existing item.
An edit excludes its own record while checking other items. Deleted records do
not reserve codes. Branch membership comes from `branch_access`, with the legacy
`branch_id` used when there is no membership array.

Item imports validate all accepted rows before writing any items or related
supplier, category, tax or unit records. Conflicts within the file or with the
branch's catalogue reject the import. The import dialog retains the affected
row numbers, names and explanations so the file can be corrected. A re-import
matched by name and item ID may keep its own barcode and alternate codes.

The API serializes item saves and imports for a license within its process.
Independent offline tills, external database writes or multiple API processes
can still produce conflicts; these checks are not a distributed unique index.
The startup health scan reports existing conflicts without modifying products,
stock or sales. It checks primary and alternate codes, excludes deleted items,
respects branch membership, and names the affected products and variants.

Example warning: `Barcode "6223014652308" is shared by 2 items. Items: "Milk
(Small)", "Milk (Large)". Review this barcode in Items. Each item or variant
needs a different barcode within a branch.`

## Internal identifiers for reviewed intake

Internal barcode/SKU generation is an inventory setting, not a Features switch.
It is off by default and is changed only at **Settings → Inventory → Item
identifiers**. The policy is stored on the synchronized branch document (the
same lane as the branch's stock preference), not in installation-local grouped
preference rows. The server checks that saved branch value again on every
intake request; an API caller cannot bypass the shop's choice merely by asking
a row to generate values.

Generated values are deliberately outside normal manufacturer ranges used by
the catalog form:

- generated barcodes are eight digits beginning `2`, intended for Code 128
  internal-use labels;
- generated SKUs are eight digits beginning `9`;
- digits after the prefix are random (`crypto.randomInt`), not a counter or
  sequential range. There is no shared counter collection.

Generation fills only blank fields on rows that explicitly opt in. A
manufacturer barcode, imported supplier code, or SKU typed by an operator is
never overwritten because generation is enabled. SKU and barcode remain
separate identities: enabling one does not imply the other.

Candidates are collision-checked before use. Barcodes are checked against both
primary `barcode_id` and alternate `barcodes` in the current license/branch
scope. SKUs are checked against `itemid` in that same scope. Generation retries
at most 25 collisions for each requested value and reports a row error instead
of silently reusing or replacing a value. Writes in one API process serialize
through the same item barcode write lock used by normal item saves and imports.
This lock is process-local. It reduces races on one server but is not a
distributed uniqueness primitive.

## Catalogue intake batches

`POST /api/items/intake-batches` accepts a reviewed batch:

```json
{
  "batch_id": "invoice-2026-12-13-a",
  "rows": [
    {
      "row_key": "invoice-row-1",
      "name": "Example product",
      "sku": "",
      "barcode": "",
      "alternate_barcodes": [],
      "selling_price": 28,
      "cost_price": 24,
      "mrp_price": 30,
      "category": "Grocery",
      "unit": "piece",
      "tax": "GST 5%",
      "supplier": "ABC Traders",
      "generate": { "sku": true, "barcode": true }
    }
  ]
}
```

The response uses the same batch id and reports each `row_key` as `created`,
`existing` or `rejected`, including `item_id`, final `itemid` and
`barcode_id`, row errors and warnings. Category, unit, tax and supplier are
optional, matching the ordinary item form. When supplied, references are
resolved by valid id or exact active name in the current tenant/branch; a
nonblank unresolved reference blocks the row. Cost and MRP may be blank; cost
is then the catalog zero/reference value and MRP follows the selling price. A
blank SKU also remains valid: the existing repository assigns its
branch-unique numeric itemid unless the row opted into 9-prefix generation.
Validation happens before the first write, so ordinary invalid input writes
nothing. A crash or write-layer failure can still leave an earlier row
written; the batch is reported honestly as a partial failure rather than
claimed atomic across the whole database.

`batch_id` plus `row_key` is the idempotency identity. The item stores
`intake_batch_id` and `intake_row_key`; a safe retry of the same batch returns
the existing row instead of creating a second item. Items also carry
`identifier_provenance` with `sku` and `barcode` values of
`generated-internal`, `operator`, `imported` or `null`, so later review can
distinguish generated internal labels from manufacturer or operator identity.

This catalogue intake endpoint writes no stock movement and suppresses the
legacy item-creation opening-stock log. `available_quantity` starts at zero;
physical stock arrives only through receiving. It does not replace the older
quick-add or item import paths.

## Offline and distributed limits

Generated identifiers are branch-local random candidates checked against the
catalog visible to the API performing the write. They are not globally unique
UUIDs and cannot mathematically guarantee uniqueness across independently
disconnected installations before synchronization. Two offline copies can
choose the same eight-digit value or an operator can type a manufacturer code
on one copy while another copy receives a conflicting write. Existing item
rows synchronize in the existing `items` lane, including the intake provenance
and idempotency fields. The generation policy synchronizes with its branch in
the existing `branches` lane, so every installation serving that branch reads
the same opt-in after convergence. Neither synchronization channel rewrites
conflicting item identifiers nor proves a distributed lock existed at write
time.

For that reason the generation flow is intentionally constrained to reviewed
server-side intake, collision checks the authoritative database it can see,
and preserves provenance for reconciliation. Reconnected installations still
need normal catalogue conflict review; no automatic overwrite of manufacturer
or operator identifiers is permitted as a repair.
