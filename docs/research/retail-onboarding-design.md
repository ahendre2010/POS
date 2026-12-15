# Retail onboarding design: startup wizard, seed catalog, SKU schemes, variant receiving, GST data

Date: 2026-12-13. Builds on `retail-onboarding-benchmark.md` and the delivered
`inventory-onboarding-design.md` (whose contracts — review-before-write,
idempotency, per-batch generation consent, branch-scoped uniqueness — all
still apply). Base branch: `feature/inventory-onboarding-integration`
(the already-integrated intake work), itself on upstream `main`.

## 1. Startup wizard (self-hosted first-run)

**Problem**: self-hosted first-run has no UI — testing had to provision through
raw `/api/install/add` calls, and the install service crashes when
`register_state` is absent although validation marks it optional
(`install.service.js` `data.register_state.trim()` at the license/branch
write lines).

**Design**: a wizard page served from the public frontend when the install
has no users yet, at `/public/setup.html` (linked prominently from
`login.html` when `GET /api/install/status` reports `users === 0`). Steps:

1. **Shop profile** — name, address, phone, country/state/currency, logo
   upload (optional, stored through the existing branch image path).
2. **Admin account** — first/last name, username, email, password + confirm,
   generated recovery codes shown once (existing install behavior).
3. **Business categories** — checkbox tree of the seven retailware verticals
   and their sub-categories (benchmark §Retailware taxonomy). Multi-select;
   at least one required. This drives seeding, replacing the single
   `businessType` dropdown concept with `businessTypes[]` while passing the
   first selection as the legacy `businessType` for the existing demo-pack
   machinery.
4. **SKU scheme review** — per selected vertical, the suggested scheme
   template rendered as editable segment rows (§3). Sensible default
   pre-selected; "use recommended" is one click.
5. **Receipt printer layout** — the existing receipt designer embedded in a
   simplified choose-layout step (paper width, header/footer blocks,
   barcode-on-receipt toggle), saved as the branch print design; skippable.
6. **Finish** — one wizard-submit POST to a new endpoint
   `POST /api/install/wizard` which (a) maps the payload onto the existing
   `processInstallation` fields, (b) applies the seed catalog (§2),
   (c) stores the SKU schemes (§3), (d) stores the print design, all in one
   idempotent flow keyed by a client-generated `setup_id`.

**Hard requirements**: works fully offline on the self-hosted box (no
posnic.com dependency — the existing demo-pack website fetch already falls
back, and wizard seeding never waits on it); fixing the `register_state`
crash is part of this workstream; after finish, route straight into login
with the created admin prefilled. Revisiting `setup.html` once users exist
redirects to login — the wizard is first-run only, while re-seeding an
existing shop lives in Settings (§2).

## 2. Business-category seed catalog

**Data, not code**: `api/src/data/business-catalog.json` — versioned,
hand-curated, keyed by retailware sub-category id:

```jsonc
{
  "version": 1,
  "verticals": [
    {
      "id": "garment-apparel",
      "label": "Garment & Apparel Stores",
      "subcategories": [
        {
          "id": "inner-wear",
          "label": "Inner Wear",
          "categories": ["Inner Wear"],
          "itemTypes": [
            {
              "name": "Bra",
              "variantFields": ["size", "colour"],
              "sizes": ["32", "34", "36", "38", "40"],
              "hsn": "6212",
              "gstRule": "apparel-threshold",
            },
          ],
          "skuScheme": "{type}-{colour}-{size}-{seq:3}",
        },
      ],
    },
  ],
}
```

- **GST rules are named symbolic references** (`apparel-threshold`,
  `footwear-threshold`, `standard-18`, `merit-5`, `food-basic`) resolved
  through the curated rate table (§5) — never a bare number in seed data,
  because the rate is a function of sale value for apparel/footwear.
- Applying is **idempotent**: match existing categories/variant types by
  case-insensitive name within the license+branch; create only what's
  missing; never overwrite operator edits. Seed application records
  `seeded_by: 'business-catalog', catalog_version` on created docs.
- Exposed as `POST /api/setup/seed-catalog` (settings write permission) so
  an existing shop can add a vertical later from a settings page, and used
  internally by the wizard endpoint.
- Coverage goal for v1: full taxonomy listed, deep item-type lists for the
  garment verticals (the operator's trade), shallower category-level seeding
  elsewhere. Item types map onto the existing variants subsystem
  (`variant.service.js` named variant types with fields) — sizes/colours
  become the variant field values.

## 3. SKU scheme engine

**Template**: ordered typed segments, e.g. `{type}-{brand}-{colour}-{size}-{seq:3}`.
Segment kinds: `type` (item-type code), `brand`/`style`, `colour`, `size`,
free `attr`, constant text, and `seq:n` — a per-scheme zero-padded atomic
sequence.

**Storage**: branch-scoped `sku_schemes` collection — `{ branch_id, license,
item_type, template, next_seq, active }`. One scheme per item type; a branch
default (`item_type: null`) applies when no specific scheme exists.

**Generation API**: `POST /api/items/generate-sku` `{ item_type, attributes:
{brand, colour, size, ...} }` → server renders the template, allocates the
sequence inside the existing license-scoped write lock pattern
(`item-barcodes.js`), checks branch-scoped SKU uniqueness exactly like
existing intake, returns `{ sku }`. Rules from the benchmark: uppercase
letters/digits/dashes only, ≤ 16 chars segment-total guidance, strip
`0/O 1/I` ambiguity from generated constant mappings, never overwrite a
typed/edited SKU — generation fills blanks only and the operator can edit
the result before commit. Barcode generation stays the independent numeric
2-series from the previous delivery.

**Purchase intake integration**: the intake grid gains an item-type column
backed by the seeded types. Selecting a type shows the attribute inputs the
scheme needs (colour/size/brand — using the variant master values, with
typeahead + free entry). `generate-sku` is called live per row once the
required attributes are filled (debounced, explicit per-batch generation
consent unchanged); failures surface as row warnings and never block a
typed SKU. Review/commit payload carries the resolved SKU exactly as today;
`preview` re-validates uniqueness.

## 4. Variant-aware receiving with margin pricing

**Scope**: the receiving edit screen (`receiving_add.js` flow) — after lines
exist, a pricing panel lists **each variant line** with: item/variant name,
quantity received, cost price (from the line), a margin/markup selector
(branch default from settings, margin vs markup mode), **suggested retail**
computed with the exact `_marginCompute` arithmetic already in
`item.repository.js` (margin `cost/(1-m/100)`, markup `cost*(1+m/100)`),
an **optional MRP** field, and the **final selling price** (editable,
prefilled from the suggestion).

**Rules**:

- If MRP is set, selling price may not exceed it — reuse the existing
  `exceeds_mrp` price-rule violation; blocking error, not a warning.
- Applying prices writes through the existing item update path inside the
  receiving save — no parallel price-write API. Suggestion is prefill;
  silence is not consent: if the operator never opens the panel, prices stay
  exactly what the purchase line carried.
- Variants come from the item's variant fields (size/colour); items without
  variants show as a single line — the panel degrades to the simple case.
- Margin default is a branch setting (`receiving.default_margin`,
  `receiving.margin_mode`) on the Purchase/Receiving settings page, never a
  Features card.

## 5. HSN master + GST rate data

- **Import**: `scripts/import-hsn-master.js` converts the operator-supplied
  official `HSN_SAC.xlsx` into a compact JSON seed
  `api/src/data/hsn-master.json` (21,935 HSN + 681 SAC, code+description).
  The xlsx itself is NOT committed (it is a large binary the operator already
  has; the JSON is the build artifact, committed).
- **Storage**: installation-local `hsn_codes` collection, seeded lazily on
  first use per installation (reference data, not tenant business data — same
  content everywhere). `GET /api/hsn/search?q=` searches code-prefix and
  description substring, capped, for the item form's HSN typeahead.
- **Rate table**: `api/src/data/gst-rate-table.json` — curated, effective-
  dated entries `{ chapters/headings, rate, threshold_sale_value,
effective_from, source: 'Notification 9/2025-CT(Rate) Sch I S.No. 388' }`
  covering the retail verticals (apparel 61/62/63, footwear 64, food staples,
  mobiles/electronics 85, jewellery 71, cosmetics 33, stationery 96…).
  `GET /api/items/gst-rate-suggestion?hsn=&saleValue=` resolves
  (heading, value, today) → `{ rate, rule, source, caveat }` and the item
  form shows it as a suggestion next to the tax group with the explicit
  caveat that the shop confirms rates. The price-threshold logic lives here
  server-side, not in seed data or the UI.
- **Sync classification**: `hsn_codes` is local reference data (identical
  everywhere, reseedable — intentionally not synced); `sku_schemes` is
  branch-scoped shared business data joining the same lane decision as
  `purchase_orders` (POS manifest updated, private Gateway/agent rollout
  documented as external dependency, same as before). Seed-application
  results live in existing synced collections (categories/variants), so
  they ride existing lanes.

## 6. Shared contracts (worker-visible invariants)

1. Wizard never creates a second account: `install/status` users>0 → setup
   endpoints refuse (403) except the settings re-seed path.
2. Everything seeded is idempotent and never overwrites operator data.
3. SKU generation never overwrites a non-blank SKU; barcodes unchanged from
   the delivered intake contract.
4. Selling price never exceeds MRP when MRP is set — everywhere prices are
   written, not only in receiving.
5. Offline-first: wizard, seeding, SKU generation, HSN search all run
   against the local API with zero external calls.
6. Universal search registrations, translations (literal keys), attribution
   check, sync-manifest review ship in the same change as each feature.
7. Physical printer/scanner claims remain unverified; documentation says so.
