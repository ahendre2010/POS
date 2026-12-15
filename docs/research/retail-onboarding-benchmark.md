# Retail onboarding benchmark: SKU schemes, barcodes, GST/HSN data, first-run setup

Date: 2026-12-13. Companion to `inventory-onboarding-benchmark.md` (bulk intake)
and `inventory-onboarding-design.md`. This note covers the wider retail
onboarding workflow: UI-based first-run account creation, business-category
seeding, scheme-driven SKU/barcode generation inside purchase orders,
variant-aware receiving with margin pricing, and GST rate data.

## GST rates and HSN data (India)

### What the operator's `HSN_SAC.xlsx` is

The attached workbook is the official CBIC master list: sheet `HSN_MSTR` has
**21,935 rows** (`HSN_CD`, `HSN_Description`) at 2/4/6/8-digit levels and sheet
`SAC_MSTR` has **681 service codes**. It is the same directory the GST portal
offers as "Download HSN Directory in Excel Format"
(<https://tutorial.gst.gov.in/userguide/taxpayersdashboard/Search_HSN_SAC_Tax_Rates.htm>).

**It contains no tax rates.** There is no official machine-readable HSN→rate
table. Rates live only in rate notifications; after GST 2.0 the operative one
is **Notification 9/2025-Central Tax (Rate), 17 Sep 2025, in force 22 Sep 2025**
(<https://gst.karnataka.gov.in/Documents/NOTIFICATIONS/CTR0918925.pdf>). The
GST portal's HSN search shows rates interactively but exposes no bulk export.

### GST 2.0 rate structure (since 22 September 2025)

The 56th GST Council rationalised the four-tier structure into a "Simple Tax"
(<https://gstcouncil.gov.in/sites/default/files/2025-09/press_release_press_information_bureau.pdf>):

- **5% merit rate**, **18% standard rate**, **40% de-merit rate** for a few
  luxury/sin goods. The old 12% and 28% slabs are gone for almost everything.
- Most common-man items (toiletries, household, bicycles, tableware) moved to 5%.
- Manmade fibre/yarn inverted-duty correction: both now 5%.

### The rate depends on sale value, not just HSN

This is the fact that most small POS systems get wrong, and it shapes the
design. For the exact retail verticals the operator sells into
(<https://www.msassociates.pro/gst/gst-apparel.php>,
<https://richdaddy.in/gst-rate/readymade-garments>,
Notification 9/2025-CT(Rate) Schedule I S.No. 388 / Schedule II S.No. 197):

| Goods                                   | Sale value ≤ ₹2,500/piece         | Sale value > ₹2,500/piece |
| --------------------------------------- | --------------------------------- | ------------------------- |
| Apparel, knitted/crocheted (ch. 61)     | 5%                                | 18%                       |
| Apparel, not knitted (ch. 62)           | 5%                                | 18%                       |
| Made-up textile articles (ch. 63, most) | 5%                                | 18%                       |
| Footwear (ch. 64)                       | 5% (raised from ₹1,000 threshold) | 18%                       |

Before 22 Sep 2025 the same lines were 5% ≤ ₹1,000 and 12% above — so both the
threshold and the upper rate moved, and will move again. **Consequences:**

1. A static HSN→rate map is wrong for exactly the chapters a garment shop uses.
   The rate suggestion must be a function of (HSN chapter/heading, sale value,
   effective date).
2. Rates are time-versioned; invoices need the rate _as applied at sale time_,
   while master data needs the _current_ rule. The POS already stores the tax
   group per item — the wizard/seed data must be editable because no file
   shipped today can be correct forever.
3. The honest design seeds a **curated, effective-dated rate table for the
   chapters retail shops actually use** (5%/18%/threshold rules), clearly
   labelled with its source notification, editable per shop — rather than
   pretending to automagically know all 21,935 rates.

### Unofficial machine-readable rate data

- `hsnlookup.in` / github `rgupta1311/india-hsn-dataset` (CC-BY-4.0): 12,136
  8-digit tariff items with BCD/SWS/**IGST**/cess — but the IGST column is the
  _import_ rate schedule, price-threshold rules are not represented, and it is
  a third-party compilation. Useful cross-check, not an authoritative source.
- Cleartax/Taxcaller-type compilations republish the notification text with
  per-heading rates; same authority caveat.

Recommendation: ship the official HSN/SAC master (operator-supplied, CBIC
public data) as the searchable directory inside the POS, plus a small curated
`gst-rate-table` seeded per business vertical with source citations, and make
both visible-but-overridable in the item form. Never claim rates are
authoritative; the shop's CA is.

## Barcodes for Indian retail

(<https://tatvaerp.com/blog/gs1-barcode-vs-in-house-barcode/>,
<https://richdaddy.in/guides/barcode-for-own-products-gs1-india>,
<https://drapifyapp.com/blog/barcode-for-products-in-india-gs1-vs-sku>)

- A shop labelling **its own stock for its own counter** needs no GS1
  registration; in-house codes are ordinary price-tag practice.
- GS1 India (only authorised issuer of 890-prefix) is required when products
  will be scanned in _someone else's_ system: supermarket chains,
  marketplaces (Amazon/Flipkart/Myntra/Blinkit/BigBasket), export.
- **Never print 890-prefixed codes** that were not allotted by GS1 India.
- GS1 reserves **20–29 as in-store/restricted-circulation prefixes**. The
  internal numeric generation already shipped in Posnic (8 digits starting
  `2`) is compatible with this convention and should be kept.
- SKU barcodes printed as Code128 handle alphanumeric SKUs; numeric EAN-13
  in-store labels suit counter scanning. Posnic supports both symbologies in
  the label designer already — the generation scheme should keep the numeric
  `2`-series for barcodes and let the _SKU_ be the human-readable scheme code.

## SKU scheme practice

(<https://help.shopify.com/en/manual/products/details/sku>,
<https://streamoid.com/resources/guides/name-skus-and-variants>,
<https://www.otterlabel.com/sku-generator-for-clothing/>)

Convergent industry guidance:

1. **Segment order: category/type → style/brand → colour → size → sequence.**
   Example `NRD-BK-M-0031` or `TSH-ESS-001-BLK-M`. Everyone in the shop can
   read it without a legend.
2. **Controlled master lists** for colours (`BK WH NV GY`) and sizes; the
   moment navy is `NV` in one style and `NAV` in another, reporting breaks.
   Posnic already has a variants subsystem (size/colour fields per item type)
   — the scheme engine must draw segment values from those same lists, not a
   parallel taxonomy.
3. **Uniqueness per variant**, not per style: 3 sizes × 4 colours = 12 SKUs.
4. **≤16 chars**, letters+digits+dashes only; avoid `0/O`, `1/I` confusion;
   no spaces or special characters (scanning/search).
5. **Don't over-encode**: price, supplier, or date inside a SKU goes stale;
   the SKU identifies, the database describes. A short sequence segment
   absorbs growth.
6. Style-level identity stays stable; variant-level attributes carry the
   changeable parts.

Design consequence: the SKU scheme is **a template with typed segments**
(`{type}-{brand?}-{colour}-{size}-{seq}`), a suggested default per business
category (innerwear differs from footwear differs from grocery), editable in
settings, and the _sequence_ is per-scheme atomic server-side so two tills
never hand out the same number when connected to the same API. The generated
SKU is a suggestion the operator can edit before commit — never a silent
overwrite.

## Retailware business taxonomy (operator-specified, retailware.in)

Seven verticals, checkbox-selectable at onboarding:

- **Garment & Apparel**: Readymade Store, Saree Store, Exclusive Boutique,
  Suiting Shirting, Men's Clothing, Matching Center, Casual Wear, Inner Wear,
  Kids Wear, Sports Wear, Night Wear, Accessories, Tailoring, Multibrand Store,
  Family Store
- **Supermarket & Daily Needs**: Supermarket, Kirana Grocery, Organic Food,
  Stationary & Toys, Gift & Novelty, Wood Pressed Oil, Packed Food,
  Fruits & Vegetable, Milk & Milk Product, Frozen Food, Fish & Meat, Pet,
  Nutritional Supplement, Kitchenware & Utensils, Glassware/Crockery
- **Mobile, Machines & Tools**: Mobile, Home Appliances, Tools & Hardware,
  Sanitary, Auto Spares, Electrical Supplies, Computer/Hardware, Sports Goods,
  Seeds & Fertilizers, Agri Machinery, Home Decor, Furniture & Electronic,
  Furnishing
- **SweetMarts & FnB**: Mithai, DryFruit, Namkeen, Chat Counter, Tea & Coffee,
  Fast Food, Canteen, Food Truck, Juice Center, Ice Cream Parlour, Bakery,
  Snack Center
- **Devotional & NGO**: Darshan Pass, Devotional Articles, Devotional Books,
  Donation Management, Frames/Painting/Idol, Pooja Sahitya, Trust Inventory
- **Jewellery & LifeStyle**: Cosmetics & Accessory, Footwear, Gold/Silver
  Jewellery, Imitation Jewellery, Perfume & Leather, Watches & Sunglass
- **Custom Made Solutions**: Milk Distribution, Water/Amusement Park

The taxonomy is a _menu of seed packs_, not a hardcoded enum: each selected
sub-category seeds POS categories, item types with variant fields
(e.g. Inner Wear → bra/panty/vest/brief with size+colour), a suggested SKU
scheme, and GST/HSN hints. Selection is multi-checkbox because real shops are
mixed (a family store is garment + footwear + accessories).

## What already exists in Posnic (do not rebuild)

- **Install pipeline**: `POST /api/install/add` (`install.service.js`) already
  creates user+branch+taxes+units and accepts `businessType` with starter
  product packs (`demo-dataset.js`, website zip packs with built-in fallback).
  Known bug found in self-hosted testing: `register_state` is `.optional()`
  in validation but `install.service.js` lines ~796/829 call
  `data.register_state.trim()` unguarded — first-run crashes without it.
- **Variants**: `variant.service.js`/`variant.repository.js` with named
  variant types and fields (size/colour), deduplication, per-item attachment.
- **Margin engine**: `item.repository.js` `_marginCompute` — margin mode
  `selling = cost/(1-m/100)`, markup mode `cost*(1+m/100)`, MRP-cap violation
  detection (`exceeds_mrp`), bulk preview. The receiving screen should reuse
  this exact arithmetic, not reimplement it.
- **HSN fields** on items (`hsncode`, `hsndescription`) with 4–8 digit
  validation (which currently rejects the empty default `0` — a papercut the
  wizard-era item edit should not worsen).
- **Internal barcode/SKU generation** with collision-checked 2/9-prefix
  numeric series behind per-branch settings (previous delivery).
- **Receipt/label designers** as separate, working UI surfaces.
- **No first-run UI**: self-hosted login page has no account-creation path;
  testing had to provision through raw `/api/install/add` calls. This is the
  gap the startup wizard closes.

## Design recommendations (carried into retail-onboarding-design.md)

1. **Startup wizard is a guided frontend flow over the existing install API**,
   not a new install pipeline: profile → admin → business categories → SKU
   scheme review → receipt layout → finish. It must work fully offline on the
   self-hosted box and fix the `register_state` crash.
2. **Seed packs are data, not code**: one versioned JSON catalog mapping
   retailware sub-categories → categories/item-types/variant-fields/SKU scheme
   hints/HSN hints, idempotently applied, re-runnable from settings for a shop
   that adds a vertical later.
3. **SKU generation is scheme-driven and live in purchase intake**: pick item
   type → type/brand/colour/size segments resolve from controlled lists →
   server allocates the sequence atomically → operator can still edit.
   Barcode generation stays numeric-2-series independent of the SKU.
4. **Receiving is variant-aware**: lines expand to variants; each shows cost,
   a margin/markup selector driving the suggested retail (existing engine
   arithmetic), an optional MRP that caps the sale price, and an editable
   final price. Suggestions are prefill, never silent overwrite.
5. **GST rate logic is (chapter, sale-value, date) with a curated editable
   table**; HSN master is searchable reference data seeded from the official
   list; every rate display carries its effective-date caveat.
