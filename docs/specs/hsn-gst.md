# HSN master and GST suggestion specification

**Audience:** owner/maintainer of this fork. This documents the static HSN/SAC reference data, search API and cautious rate suggestions exactly as implemented.

Primary files:

- `api/src/data/hsn-master.json`
- `api/src/data/gst-rate-table.json`
- `api/src/services/hsn-codes.js`
- `api/src/controllers/hsn.controller.js`
- `api/src/routes/hsn.routes.js`
- HSN portions of `frontend/static/script/js/modules/js/items.js` around the HSN typeahead/rate panel
- Catalog hints in `api/src/data/business-catalog.json`

## Purpose

Indian retail item entry often needs an HSN/SAC code and a plausible GST rate. The fork ships static reference data locally so a till can search offline, and it offers rate suggestions only where a curated, sourced rule supports them.

Two facts drive the design:

1. The official CBIC HSN/SAC master is a **code + description directory**. It does not contain rates.
2. Rates come from notifications and price-threshold rules. A wrong confident rate is worse than no answer.

Therefore rate output is deliberately incomplete and honest. Unknown chapters return no rate rather than a guess.

## User stories

- As an item-entry operator, I can type part of an HSN/SAC code or description and choose the right code without internet access.
- As an operator who already knows a four-digit heading, I can type it freehand; the directory is a reference, not a gate.
- As the owner, I can see the rule, source and caveat behind a suggested GST rate.
- As the owner, I remain in control: a suggestion never silently overwrites tax setup.
- As the owner, when coverage is absent, the UI says there is no curated coverage instead of inventing a rate.

## Data sources and shape

`api/src/data/hsn-master.json` currently contains:

- 21,935 HSN rows;
- 681 SAC rows;
- source noted in the service comments as the official CBIC directory offered by the GST portal;
- array rows normalized at module load to `{ code, description, lower }`, with SAC rows marked `kind: 'sac'`.

The data is loaded once into process memory. It is not a Mongo collection because it is identical on every installation, never written by a shop and replaced only when the application file is regenerated.

`api/src/data/gst-rate-table.json` is a small curated table:

- `version: 1`;
- a mandatory caveat: “Curated retail rate table. Rates change by notification; the shop's CA confirms the applicable rate. Sources cite the operative notification entries.”;
- 14 rules at the time of writing;
- effective-dated rules keyed by chapters/headings, with exclusions where needed;
- price-threshold rules where Indian GST uses per-piece/per-pair sale value.

Examples in the current table include `apparel-threshold` for chapters 61/62. Since 22 September 2025 the table uses 5% at or below ₹2,500 per piece and 18% above it, with prior 5%/12% behavior around the older ₹1,000 threshold before that date. The exact operative source string is stored on the rule and rendered to the operator.

The catalog JSON's item-type `hsn` and `gstRule` fields are hints only. They are not copied automatically into tax records.

## API contracts

`api/src/routes/index.js` mounts the router at `/api/hsn`. Both endpoints are authenticated by `protect`, but no narrower permission is required: this is public government reference data, not business data.

### `GET /api/hsn/search?q=<query>&limit=<n>`

The response `data` is an array, not an object wrapping rows:

```json
{
  "type": "success",
  "message": "OK",
  "data": [
    { "code": "6205", "description": "Men's or boys' shirts" },
    { "code": "996331", "description": "Services provided by ...", "kind": "sac" }
  ]
}
```

Search behavior:

- blank query → `[]`;
- code-prefix matches rank before description substring matches;
- HSN rows rank before SAC rows because goods are the common retail case;
- default maximum 25 rows;
- caller-supplied `limit` is clamped to 1-50;
- lowercase forms are computed once at module load, not per keystroke.

### `GET /api/hsn/rate-suggestion?hsn=<code>&saleValue=<number>&at=<date>`

The response `data` is the service object directly. Examples are representative rather than exhaustive.

Uncovered chapter:

```json
{
  "type": "success",
  "message": "OK",
  "data": {
    "found": false,
    "reason": "uncovered-chapter",
    "caveat": "Curated retail rate table. Rates change by notification; the shop's CA confirms the applicable rate. Sources cite the operative notification entries."
  }
}
```

Threshold rule with enough information:

```json
{
  "type": "success",
  "message": "OK",
  "data": {
    "found": true,
    "ruleId": "apparel-threshold",
    "description": "Articles of apparel and clothing accessories, knitted/crocheted (61) or not (62)",
    "source": "Notification 9/2025-CT(Rate) Schedule I S.No. 388 / Schedule II S.No. 197",
    "uncertain": false,
    "caveat": "Curated retail rate table...",
    "effectiveFrom": "2025-09-22",
    "rate": 5,
    "thresholdSaleValue": 2500,
    "thresholdBasis": "per piece",
    "lowRate": 5,
    "highRate": 18,
    "rateBasis": "at-or-below-threshold"
  }
}
```

Threshold rule missing sale value:

```json
{
  "found": true,
  "ruleId": "apparel-threshold",
  "rate": null,
  "reason": "sale-value-required",
  "thresholdSaleValue": 2500,
  "thresholdBasis": "per piece",
  "lowRate": 5,
  "highRate": 18
}
```

Rule matching details:

- blank HSN → `{ found: false, reason: 'no-hsn' }`;
- chapter, 4-digit heading and 6-digit heading matches are supported;
- exclusions win first;
- heading-specific rules outrank chapter rules;
- `at` defaults to now; invalid dates also fall back to now;
- if the query date is before `effectiveFrom` and prior rates exist, the prior rate/threshold values are used;
- no chapter coverage returns `uncovered-chapter` rather than a fallback such as 18%.

## Item form UX

`frontend/static/script/js/modules/js/items.js` implements the typeahead, freehand entry, suggestions and explicit apply behavior.

### HSN lookup behavior

- The `.hsnCode` autocomplete calls `hsn/search` after a 250 ms debounce, with at least one character and at most 12 visible suggestions.
- Picking a row fills `#items_hsncode` and hidden `#items_hsndescription`.
- Freehand entry remains valid. Blank and legacy `0` do not block saving; a typed real value must be 4-8 digits.
- A separate “Suggested” chip row uses the longest meaningful word from item name + category when HSN mode is selected and no HSN has been entered. Clicking a chip fills the code; the suggestion never fills it silently.

### Rate panel behavior

`refreshHsnRateSuggestion` runs only for a valid 4-8 digit HSN. It passes selling price first, falling back to MRP, as `saleValue`. Responses are sequence-guarded so a slower older response cannot overwrite a newer one.

The panel renders exactly what arrived:

- no curated coverage message plus caveat;
- “rate depends on sale value” when `sale-value-required`;
- low/high rates, threshold and basis;
- rule description;
- operative source;
- uncertainty warning when present;
- caveat verbatim.

Nothing is ever applied silently. When `rate` is present the panel displays **Use this rate**. The button is the only apply path:

- in HSN mode it fills `#hsn_tax` with the numeric rate;
- in tax-group mode it selects an existing tax group whose `data-tax-value` exactly equals the rate;
- if no such group exists, it informs the operator to create it in Tax settings.

## Integration with catalog seeding

Seeded item types may carry:

```json
{ "hsn": "6205", "gstRule": "apparel-threshold" }
```

These are reference hints. Current behavior does not automatically write them to every created item, because purchase/bulk intake rows can represent many differently priced variants under one type and because the operator remains responsible for tax selection.

## Permissions and settings

- Both HSN endpoints require authentication but no narrower permission.
- No independent feature switch exists.
- The item form's tax module gate controls visibility of the HSN/tax card; tax-off shops do not see it.
- Actual item tax fields remain governed by normal item write validation/permissions.

## Sync classification

`hsn-master.json` and `gst-rate-table.json` are static committed application data. They are **not** synchronized collections. Item records that ultimately store HSN/tax choices synchronize in the existing `items` branch lane.

This is deliberate: reference data must be identical with the software build and reviewable in version control, not mutated independently by installations.

## Edge cases and limitations

- Rates are not in the official HSN/SAC master.
- The curated table covers only selected retail chapters/rules; most chapters return no rate.
- Threshold rules need the relevant sale value; without one the API returns `sale-value-required`.
- Rate correctness depends on the rule date. `at` can be supplied; the item form currently relies on the server default “now” rather than passing a sale date.
- GST law changes require a data review/release; offline data can become stale.
- SAC rows are searchable but the GST rate matcher is primarily goods-chapter oriented.
- The suggestion does not validate legal classification; choosing the correct HSN remains the operator's responsibility.
- The apply button does not create missing tax groups.
- No silent application: automation that expects tax to fill itself would be contrary to the design.

## Tests

- `api/tests/hsn-codes.integration.cjs` exercises search ranking/caps, SAC visibility, uncovered chapters, sale-value-required behavior, thresholds, effective dates and source/caveat propagation.
- `tests/item-hsn-typeahead.test.js` exercises the item-form typeahead, freehand validity, stale-response protection, chip suggestions, explicit apply behavior and missing-tax-group honesty.
- `tests/hsn-embed.test.js` checks that the shipped desktop/browser wiring includes the HSN assets it needs.
- Catalog tests cover HSN/GST hint propagation in the taxonomy menu and item-type metadata.
