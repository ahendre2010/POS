# Inventory onboarding benchmark

Research date: 13 December 2026. Sources are official vendor documentation,
vendor academies, or vendor-published videos. Workflow principles are extracted;
vendor UI copy and proprietary designs are not reproduced.

## Base branch decision

Implementation should branch from upstream `main`, not upstream `develop`, for
this workflow. The contributor documentation still describes feature work as
branching from `develop`, but the files this work depends on are materially
newer on `main`: `frontend/static/script/js/core/shelf-labels.js`,
`frontend/static/script/js/modules/js/receiving_add.js`,
`api/src/controllers/items.controller.js`, and
`api/src/repositories/item.repository.js` differ, and the December 2026 label
and purchase-validation work is present on `main`. Branching from `develop`
would design against an obsolete receiving/label implementation and create
avoidable semantic conflicts.

## What mature products do

### Square for Retail

- Purchase-order import accepts CSV or Excel, offers a downloadable template,
  and also supports a seller-owned spreadsheet through an explicit column
  matching step. [Square import purchase orders](https://squareup.com/help/us/en/article/7656-import-purchase-orders-with-square-for-retail)
- The purchase-order import template distinguishes item/variation identity,
  SKU or GTIN, vendor code, quantity, unit cost, vendor, destination and
  expected date; quantity is numeric and fractional quantities are not
  supported. [Square import purchase orders](https://squareup.com/help/us/en/article/7656-import-purchase-orders-with-square-for-retail)
- During import the operator chooses whether SKU, GTIN, or item name is the
  matching identifier; every identifier must match exactly one catalog item or
  variation for import to succeed. [Square import purchase orders](https://squareup.com/help/us/en/article/7656-import-purchase-orders-with-square-for-retail)
- Purchase orders can also be built by search or barcode scan, with vendor,
  quantity, vendor code and unit cost captured per line. [Square purchase orders](https://squareup.com/help/us/en/article/8258-create-purchase-orders-with-square-for-retail)
- Square permits manual entry of new item details while creating a purchase
  order, rather than requiring every product to exist before the commercial
  order is captured. [Square purchase orders](https://squareup.com/help/us/en/article/8258-create-purchase-orders-with-square-for-retail)
- Square's inventory video demonstrates receiving by scanning or searching,
  adjusting fluctuating unit costs, automatic inventory update after receipt,
  and printing barcode labels for newly received items. [Square inventory video](https://www.youtube.com/watch?v=C18-OXMujCM); [Square University lesson](https://squareup.com/us/en/square-university/inventory/manage-inventory-from-the-pos-with-square-for-retail)
- Label printing is available from a custom item list, while receiving stock,
  and from a completed or partially received purchase order. [Square barcode labels](https://squareup.com/help/us/en/article/6093-create-and-print-bar-code-labels-with-square-for-retail)
- Missing price or SKU details are omitted from a label after warning/preview;
  dashboard printing shows a preview and supports a test print before a batch.
  [Square barcode labels](https://squareup.com/help/us/en/article/6093-create-and-print-bar-code-labels-with-square-for-retail)
- Square exposes a printer queue and lets the operator retry failed print jobs,
  which is important because label printing is a physical side effect rather
  than ordinary business data. [Square barcode labels](https://squareup.com/help/us/en/article/6093-create-and-print-bar-code-labels-with-square-for-retail)

### Loyverse Advanced Inventory

- Loyverse purchase orders capture supplier, store, order date, expected date,
  notes, item, quantity and supply price; items can be found by name, SKU or
  barcode. [Loyverse purchase orders](https://help.loyverse.com/help/how-purchase-orders-and-suppliers)
- Purchase-order lines can be imported from a CSV template whose core fields
  are SKU or item name, optional variant, quantity and purchase cost.
  [Loyverse purchase orders](https://help.loyverse.com/help/how-purchase-orders-and-suppliers)
- The receiving screen accepts per-line received quantities or Mark All
  Received; receiving updates stock levels and average cost. [Loyverse purchase orders](https://help.loyverse.com/help/how-purchase-orders-and-suppliers)
- Loyverse order actions include printing labels for items in the order, so
  label production remains attached to the purchasing workflow instead of
  requiring the operator to reconstruct the same selection elsewhere.
  [Loyverse purchase orders](https://help.loyverse.com/help/how-purchase-orders-and-suppliers)
- Loyverse recommends creating sample items and exporting them before filling
  a large import file, so the exported file demonstrates the exact format and
  existing reference values. [Loyverse item import/export](https://help.loyverse.com/help/importing-and-exporting)
- Item import shows a confirmation count of items/categories to be created or
  edited. Critical errors are blocking and identify row, column and cell;
  warnings are non-blocking but visible. [Loyverse item import/export](https://help.loyverse.com/help/importing-and-exporting)
- Loyverse recommends non-repeating numeric SKUs such as `10001`, `10002` and
  limits SKU length, but uniqueness is the key invariant. [Loyverse item import/export](https://help.loyverse.com/help/importing-and-exporting)
- Loyverse's inventory overview video positions purchase orders, transfer
  orders, stock adjustment, inventory history/counts, valuation and label
  printing as one inventory workflow; labels with barcodes let a scanner add
  items to a sale ticket. [Loyverse inventory video](https://www.youtube.com/watch?v=4TPkIMNusgw)

### Lightspeed Retail X-Series

- Lightspeed product import uses a preformatted spreadsheet and warns not to
  change required column headers; required product data includes name, retail
  price, supply price, barcode/SKU and exact tax names. [Lightspeed product import](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534045864731-Importing-products-in-bulk)
- Every product requires a unique SKU, but a blank SKU can be auto-populated
  by the system during import. [Lightspeed product import](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534045864731-Importing-products-in-bulk)
- Lightspeed expects product names to be unique enough to distinguish sellable
  products, illustrating that barcode/SKU uniqueness alone is not enough for
  a usable receiving and counting workflow. [Lightspeed product import](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534045864731-Importing-products-in-bulk)
- Stock orders can import product lines, including supply price and quantity,
  from CSV. [Lightspeed stock-order CSV import](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534272572827-Import-products-into-a-stock-order-from-a-CSV-file)
- Lightspeed receiving supports full and partial orders while tracking the
  outstanding portions of partially received stock. [Lightspeed receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534168876187-Receiving-purchase-orders)
- When printing labels for a received order, Lightspeed uses the received
  quantity; if the received amount is zero it falls back to the ordered
  quantity. [Lightspeed receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534168876187-Receiving-purchase-orders)
- Partially received purchase orders remain editable for corrections,
  substitutions and added products, with changes synchronized to draft order
  or dispatched delivery records. [Lightspeed receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534168876187-Receiving-purchase-orders)
- Lightspeed Scanner supports camera scanning while receiving, including
  multiple users counting concurrently; final receipt is still confirmed in
  the desktop product, and staff are warned not to adjust the same quantities
  simultaneously through web and Scanner. [Lightspeed Scanner receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534190380187-Receiving-stock-orders-with-Lightspeed-Scanner-X-Series)
- If a scanned barcode does not match an existing catalog SKU, Scanner asks
  the operator to attach that SKU to an existing product, create a new
  product, or use a catalog source; after counting, the operator reviews
  quantities before saving. [Lightspeed Scanner receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534190380187-Receiving-stock-orders-with-Lightspeed-Scanner-X-Series)
- Lightspeed's official inventory academy separates purchase ordering,
  receiving, incomplete stock orders, transfers and inventory counts into
  explicit lessons, which supports onboarding operators through a checklist
  rather than presenting one undifferentiated settings page. [Lightspeed inventory academy](https://academy.lightspeedhq.com/courses/managing-inventory)

### Shopify POS and Retail Barcode Labels

- Shopify product CSV import provides a sample CSV and supports bulk product
  creation/update outside purchasing. [Shopify product CSV](https://help.shopify.com/en/manual/products/import-export/using-csv)
- Shopify purchase orders can only add products that already exist in the
  store; lines can be added manually, through CSV import, or by barcode scan.
  [Shopify purchase orders](https://help.shopify.com/en/manual/inventory-and-locations/purchase-orders/creating-purchase-orders)
- Shopify purchase-order CSV rows identify variants by SKU, barcode, or both,
  include quantities, and may include cost and tax; a row for a variant that
  is already on the purchase order is rejected as an error rather than merged
  silently. [Shopify purchase orders](https://help.shopify.com/en/manual/inventory-and-locations/purchase-orders/creating-purchase-orders)
- Shopify separates the commercial purchase order from the physical inventory
  transfer: the order records the supplier agreement, while the linked
  transfer tracks shipments, receiving and cost adjustments. [Shopify receiving transfers](https://help.shopify.com/en/manual/inventory-and-locations/purchase-orders/creating-inventory-transfers)
- Shopify's Retail Barcode Labels app generates Code 128 barcodes. Its normal
  generated values are non-sequential eight-digit numbers beginning with `2`,
  a range reserved for store-internal use so generated labels do not collide
  with manufacturer barcodes. [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)
- Before adding a generated barcode, Shopify checks that no variant in the
  store already uses that number; when eight-digit supply runs low it can move
  to twelve-digit values beginning with `4`, with template compatibility
  called out. [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)
- Shopify distinguishes creating barcodes only for variants without barcodes
  from replacing old/duplicate barcodes. Replacement keeps the old value as an
  extra barcode where possible so already-printed labels continue to scan.
  [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)
- Shopify POS matches every barcode on a variant, not only the primary printed
  barcode, which preserves scan compatibility during controlled replacement.
  [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)
- Shopify's label app does not provide automatic bulk printing or CSV upload
  for selecting variants/quantities; operators manually select variants and
  quantities. This is a useful negative benchmark: generation can be mature
  while the receiving-to-label workflow still remains disconnected. [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)

## Cross-product principles

1. **Imports need a contract, not just a file picker.** Mature products offer
   templates, sample exports, strict headers or explicit column mapping, and
   explain which identifiers are authoritative. Square and Shopify both make
   SKU/GTIN/barcode matching explicit; Loyverse makes row/cell-level errors
   visible before confirming creation/edit counts. [Square import purchase orders](https://squareup.com/help/us/en/article/7656-import-purchase-orders-with-square-for-retail) [Shopify purchase orders](https://help.shopify.com/en/manual/inventory-and-locations/purchase-orders/creating-purchase-orders) [Loyverse item import/export](https://help.loyverse.com/help/importing-and-exporting)
2. **The strongest products separate identity review from physical receipt.**
   A purchase order is the commercial agreement; receiving is a quantity and
   cost event. Shopify models this as order plus transfer, while Lightspeed
   keeps partial/outstanding quantities and final desktop confirmation. [Shopify receiving transfers](https://help.shopify.com/en/manual/inventory-and-locations/purchase-orders/creating-inventory-transfers) [Lightspeed Scanner receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534190380187-Receiving-stock-orders-with-Lightspeed-Scanner-X-Series)
3. **Unknown barcodes need resolution choices.** A scan that does not match
   should not silently create a bad product or fail the batch. Lightspeed
   offers attach-to-existing, create-new, or catalog-assisted resolution.
   [Lightspeed Scanner receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534190380187-Receiving-stock-orders-with-Lightspeed-Scanner-X-Series)
4. **Generated identifiers must be internal-range, collision-checked and
   conservative.** Shopify's prefix-2 Code 128 approach demonstrates the key
   properties: distinguishable from manufacturer codes, uniqueness checked
   before write, non-sequential, and replacement handled as a separate
   reviewed operation. [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)
5. **Blank identifiers can be filled automatically only inside a validated
   batch.** Lightspeed auto-populates missing SKUs in a controlled import;
   Posnic should expose the same convenience but make generation opt-in and
   reviewable because its current quick-add code deliberately avoids invented
   barcodes. [Lightspeed product import](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534045864731-Importing-products-in-bulk)
6. **Label quantity is a receiving decision.** Lightspeed defaults to received
   quantity with ordered quantity as fallback; Square exposes label printing
   during receiving and from partially/completely received orders. The count
   must therefore be explicit and tied to ordered, received, stock-on-hand or
   custom quantity. [Lightspeed receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534168876187-Receiving-purchase-orders) [Square barcode labels](https://squareup.com/help/us/en/article/6093-create-and-print-bar-code-labels-with-square-for-retail)
7. **Print jobs need operational recovery.** Square's visible retry queue is
   the right principle for physical output: failed label submission is not the
   same as a failed database write and should be recoverable without repeating
   successful labels blindly. [Square barcode labels](https://squareup.com/help/us/en/article/6093-create-and-print-bar-code-labels-with-square-for-retail)
8. **Onboarding should teach a sequence.** Lightspeed's academy structure and
   Square's short inventory lesson both present inventory as ordered steps:
   catalog, purchase order, receive/count, reconcile, transfer and label. A
   first-run checklist can encode the same sequence inside the product.
   [Lightspeed inventory academy](https://academy.lightspeedhq.com/courses/managing-inventory) [Square inventory video](https://www.youtube.com/watch?v=C18-OXMujCM)

## Recommendation for Posnic's offline-first architecture

Posnic should implement a **reviewed local intake batch** rather than a direct
spreadsheet-to-database import:

1. Capture supplier lines locally in a draft intake table from paste, CSV or
   barcode scanning. Validate all rows before writing. Normalize category,
   unit, tax and supplier references through explicit matches or reviewed
   creation; report row-level blocking errors and non-blocking warnings in the
   style of Loyverse. [Loyverse item import/export](https://help.loyverse.com/help/importing-and-exporting)
2. Match existing items first by exact barcode, then exact SKU, then exact
   normalized name only as a reviewable candidate. Follow Square's rule that a
   barcode/SKU/name identifier must resolve to exactly one item before it can
   be authoritative. [Square import purchase orders](https://squareup.com/help/us/en/article/7656-import-purchase-orders-with-square-for-retail)
3. Treat unknown barcodes as resolution work, not automatic creation. The
   operator should choose attach to existing, create new item, or leave the
   row blocked, following the Lightspeed Scanner principle. [Lightspeed Scanner receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534190380187-Receiving-stock-orders-with-Lightspeed-Scanner-X-Series)
4. Generate missing internal SKU/barcode values only after explicit opt-in in
   the inventory/purchasing settings. Use non-sequential, collision-checked,
   internal-range numeric values encoded as Code 128; never overwrite a
   manufacturer barcode except through a distinct reviewed replacement flow.
   [Shopify Retail Barcode Labels](https://help.shopify.com/en/manual/sell-in-person/hardware/barcode-printer/retail-barcode-labels)
5. Commit a reviewed batch coherently: create/update catalog items first in
   the authoritative local database, then create purchase/receiving lines that
   reference those stable item IDs. Keep commercial order quantities separate
   from received quantities, as Shopify does with purchase orders and
   inventory transfers. [Shopify receiving transfers](https://help.shopify.com/en/manual/inventory-and-locations/purchase-orders/creating-inventory-transfers)
6. Make write operations idempotent with a client-generated intake batch ID
   and row keys. Offline operation means a till may retry after a network or
   application failure; a retry must resume or report the prior batch rather
   than duplicate items or stock movements.
7. Keep stock movements authoritative in purchase/receiving. Item rows carry
   no independent opening-stock side effect when they are created as part of a
   purchase intake; otherwise creation plus receiving double-counts stock.
8. Print labels from the receiving context using explicit quantity semantics:
   received quantity by default after receipt, ordered quantity only when the
   operator intentionally labels ahead, and custom quantity as a visible
   override. Reuse Posnic's shelf/product label renderer rather than adding a
   separate purchase label layout. [Lightspeed receiving](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534168876187-Receiving-purchase-orders)
9. Keep intake drafts, print queues and printer preferences local to the
   installation unless there is a defined multi-till need. Items, suppliers,
   categories, units, taxes, purchase orders and receiving/stock movements are
   shared business data and must use existing tenant/branch-scoped sync lanes;
   physical print jobs must not be replayed on another till. This matches the
   existing shelf-label synchronization decision in `docs/shelf-label-printing.md`.
10. Verify completion by scanning or decoding one generated label back through
    sale/search in automated tests. Physical printer/scanner claims require
    real hardware evidence and must not be inferred from rendering or print
    submission.
