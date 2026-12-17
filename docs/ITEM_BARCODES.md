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

## Internal identifiers on item creation

Internal barcode/SKU generation is an inventory setting, not a Features switch.
It is off by default and is changed only at **Settings → Inventory → Item
identifiers**. The policy is stored on the synchronized branch document (the
same lane as the branch's stock preference), so every authorized installation
uses the same consent after synchronization. The server checks that saved
branch value again on every item create; a client cannot bypass the shop's
choice merely by asking for generated values.

Generation fills only blank fields. A manufacturer barcode, imported supplier
code, or SKU typed by an operator is never overwritten because generation is
enabled. SKU and barcode remain separate identities: enabling one does not
imply the other.

Generated SKUs are scheme SKUs, not random numbers: the item type is used only
when the caller supplies that structured value. Ordinary Add Item cannot yet
persist a catalog item type, so creation does not guess one from inconsistent
supplier or operator naming; the `{type}` segment is honestly blank in that
case. `{brand}`, `{colour}` and `{size}` come from the item payload where
present. Generated barcodes are eight digits
beginning `2`, intended for Code 128 internal-use labels; their remaining
digits are random (`crypto.randomInt`), not sequential. Candidates are
collision-checked in the current license/branch before use, barcode generation
checks both primary `barcode_id` and alternate `barcodes`, and writes serialize
through the same license-scoped item write lock used by normal item saves and
imports. Items persist `identifier_provenance` (`generated-internal` or
`operator`) so later review can distinguish internal labels from entered
identity after synchronization.

These values are branch-local and cannot mathematically guarantee uniqueness
across independently disconnected installations before synchronization. The
scheme sequence lane is deliberately installation-local; collisions discovered
after convergence require normal catalogue conflict review and operator-owned
repair, never an automatic rewrite of a manufacturer or operator identifier.
