# HSN master and GST suggestion specification

- **Requirement prefix:** `HSN-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/data/hsn-master.json`
  - `api/src/data/gst-rate-table.json`
  - `api/src/services/hsn-codes.js`
  - `api/src/controllers/hsn.controller.js`
  - `api/src/routes/hsn.routes.js`
  - HSN portions of `frontend/static/script/js/modules/js/items.js` and `frontend/static/script/js/modules/js/items-v2-details.js`
  - HSN threshold portions of `frontend/static/script/js/modules/js/receiving_add.js`
  - Catalog hints in `api/src/data/business-catalog.json`

## 1. Purpose and problem statement

Indian retail item entry often requires an HSN/SAC code and a plausible GST rate. Because the official CBIC HSN/SAC directory contains codes and descriptions without rates, and GST rates change by notification and per-piece price thresholds, a wrong confident rate is worse than no answer. This feature provides offline searchable HSN/SAC reference data and conservative, sourced GST rate suggestions that never silently overwrite tax configuration.

## 2. Requirements

### Status summary

| ID        | Requirement                                                                                | Status     | Verification                                                     |
| --------- | ------------------------------------------------------------------------------------------ | ---------- | ---------------------------------------------------------------- |
| `HSN-001` | Offline searchable CBIC HSN/SAC directory ranked for retail lookup                         | `verified` | `api/tests/hsn-codes.integration.cjs`, `tests/hsn-embed.test.js` |
| `HSN-002` | Conservative, effective-dated, price-threshold GST rate suggestions with source and caveat | `verified` | `api/tests/hsn-codes.integration.cjs`                            |
| `HSN-003` | Honest uncovered-chapter and missing-sale-value responses (never guess a fallback rate)    | `verified` | `api/tests/hsn-codes.integration.cjs`                            |
| `HSN-004` | Item-form HSN typeahead with freehand 4-8 digit entry and chip suggestions                 | `verified` | `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`, browser QA §5.4 |
| `HSN-005` | Explicit-only rate application ("Use this rate") with stale-response protection            | `verified` | `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`, browser QA §5.4 |
| `HSN-006` | Tax-module visibility gate and static non-synced reference data boundary                   | `verified` | `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`    |

---

### `HSN-001`: Offline searchable CBIC HSN/SAC directory ranked for retail lookup

- **Status:** `verified`
- **Requirement:** Authenticated operators can search the bundled CBIC HSN/SAC directory offline by code prefix or description substring with bounded results.
- **Acceptance criteria:**
  - `GET /api/hsn/search?q=<query>&limit=<n>` returns `[]` for blank queries, clamps `limit` to 1-50 (default 25), ranks code-prefix matches before description matches, and ranks HSN (goods) before SAC (services).
  - Reference data loads once in memory from committed JSON without requiring internet access or a Mongo collection.
- **Verification:** `api/tests/hsn-codes.integration.cjs`, `tests/hsn-embed.test.js`

### `HSN-002`: Conservative, effective-dated, price-threshold GST rate suggestions with source and caveat

- **Status:** `verified`
- **Requirement:** `GET /api/hsn/rate-suggestion` matches curated chapter/4-digit/6-digit rules (with exclusions winning first and heading-specific rules outranking chapters), respects `effectiveFrom` dates, applies per-piece/per-pair price thresholds, and returns the operative notification source and mandatory caveat verbatim.
- **Acceptance criteria:**
  - Exclusions override matching rules; heading rules override chapter rules.
  - Queries before `effectiveFrom` use prior rates/thresholds when defined.
  - Every response includes the mandatory CA-confirmation caveat.
- **Verification:** `api/tests/hsn-codes.integration.cjs`

### `HSN-003`: Honest uncovered-chapter and missing-sale-value responses (never guess a fallback rate)

- **Status:** `verified`
- **Requirement:** Uncovered chapters return `{ found: false, reason: 'uncovered-chapter' }` and threshold rules lacking `saleValue` return `rate: null, reason: 'sale-value-required'` rather than guessing a default rate such as 18%.
- **Acceptance criteria:**
  - Blank HSN returns `{ found: false, reason: 'no-hsn' }`.
  - Uncovered chapters never fabricate a fallback percentage.
  - Threshold rules without `saleValue` return low/high rates, threshold, basis, and `reason: 'sale-value-required'`.
- **Verification:** `api/tests/hsn-codes.integration.cjs`

### `HSN-004`: Item-form HSN typeahead with freehand 4-8 digit entry and chip suggestions

- **Status:** `verified`
- **Requirement:** The item form offers debounced HSN autocomplete and name/category-derived suggestion chips while allowing operators to type any valid 4-8 digit code (or leave blank / legacy `0`) freehand.
- **Acceptance criteria:**
  - Legacy editor autocomplete debounces 250 ms and shows at most 12 suggestions; picking a row fills `#items_hsncode` and `#items_hsndescription`.
  - The default item editor requests at most 12 tenant-local directory matches after the same debounce, fills the exact row description, and offers name/category-derived chips.
  - Suggestion chips fill the code only when clicked, never silently.
  - Freehand entry is not gated on directory membership (4-8 digits, blank, or legacy `0` on the legacy editor).
- **Verification:** `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`, browser QA §5.4

### `HSN-005`: Explicit-only rate application ("Use this rate") with stale-response protection

- **Status:** `verified`
- **Requirement:** Rate suggestions render verbatim with source/caveat, guard against out-of-order responses, and apply to the item form only when the operator clicks **Use this rate**.
- **Acceptance criteria:**
  - Sequence guard prevents a slower older response from overwriting a newer suggestion.
  - Clicking **Use this rate** fills `#hsn_tax` in legacy HSN mode, fills `#iv2-hsn-rate` in the default editor, or selects an exact-value existing tax group in legacy tax-group mode; if no matching legacy group exists, it tells the operator to create one in Tax settings.
  - Nothing is ever auto-applied silently.
- **Verification:** `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`, browser QA §5.4

### `HSN-006`: Tax-module visibility gate and static non-synced reference data boundary

- **Status:** `verified`
- **Requirement:** The HSN/tax card obeys the item form's tax module gate, and HSN/GST reference files remain static committed application data rather than synchronized tenant collections.
- **Acceptance criteria:**
  - Tax-off shops do not see the HSN/tax card.
  - Only final saved item HSN/tax fields sync via the existing `items` branch lane.
- **Verification:** `tests/item-hsn-typeahead.test.js`, `tests/hsn-embed.test.js`

## 3. Non-goals

- HSN/GST suggestions are **not** legal tax advice and never validate legal classification.
- Clicking **Use this rate** does **not** create missing tax groups automatically.
- Catalog item-type `hsn`/`gstRule` hints are **not** auto-written onto intake-created items.
- Reference data does **not** auto-download live updates over the internet or sync as tenant data.

## 4. Open questions

1. **Date-aware item-form queries:** The API supports `at=<date>`, while the item form currently relies on the server default "now". Is there any need for an operator-supplied effective date on the item form?
2. **`lookup()` helper semantics:** `hsn-codes.js` exports `lookup()` as exact-code only while its comment mentions longest-prefix; align the comment or helper on the next touch.

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch._

### 5.1 Data sources

- `api/src/data/hsn-master.json`: 21,935 HSN rows + 681 SAC rows from the official CBIC directory, normalized at module load into `{ code, description, lower }` (`kind: 'sac'` for SAC).
- `api/src/data/gst-rate-table.json`: `version: 1`, 14 curated effective-dated rules (including `apparel-threshold` for chapters 61/62: 5% `<= ₹2,500` / 18% `> ₹2,500` since `2025-09-22`, with prior `₹1,000` 5%/12% behavior before that date) plus the mandatory caveat.

### 5.2 API contracts

Mounted at `/api/hsn` with `protect` (no narrower permission required for read-only public reference data):

- `GET /api/hsn/search?q=<query>&limit=<n>` -> `{ type: 'success', message: 'OK', data: [{ code, description, kind? }] }`.
- `GET /api/hsn/rate-suggestion?hsn=<code>&saleValue=<number>&at=<date>` -> `{ type: 'success', message: 'OK', data: { found, reason?, ruleId?, description?, source?, uncertain?, caveat, effectiveFrom?, rate?, thresholdSaleValue?, thresholdBasis?, lowRate?, highRate?, rateBasis? } }`.

### 5.3 Item form integration and sync

- `frontend/static/script/js/modules/js/items.js` drives `.hsnCode` autocomplete, suggestion chips, and `refreshHsnRateSuggestion` on the legacy item editor (passing selling price first, falling back to MRP as `saleValue`).
- `frontend/static/script/js/modules/js/items-v2-details.js` drives the default `#/items/new` editor's HSN datalist from the same tenant-local `/api/hsn/search` endpoint rather than the old partial `items/getJSONhsncode` file. Its rate panel asks `/api/hsn/rate-suggestion` with selling price first and MRP as fallback, renders rate/threshold/source/caveat, and writes `#iv2-hsn-rate` only when the operator presses “Use this rate”.
- `frontend/static/script/js/modules/js/receiving_add.js` carries `hsncode` into receiving pricing rows and shows a non-blocking threshold-crossing hint; it never changes tax itself.
- Static JSON files are not Mongo collections and are never synced. They ship with the application. Saved `hsncode`/`hsndescription`/tax values remain ordinary item fields on the existing `items` branch sync lane; no new lane or collection is introduced.

### 5.4 Browser verification on this port

On 2026-12-16 against `PosnicPro_port_hsn` on port `3118`, a headless browser signed in as the shop owner, opened `#/items/new`, confirmed the India-only HSN section was visible, typed sale value `2400` and HSN `6103`. The datalist's first suggestion was code `6103` with the men's/boys knitted apparel description; the rate panel answered `5%`, showed the `2500 per piece` threshold outcome, notification source and CA caveat, and left the rate blank until “Use this rate” was pressed, after which the HSN rate field contained `5`. The browser network log contained both `hsn/search` and `hsn/rate-suggestion` calls and no page errors. A second pass entered the item name `shirt`, focused the blank HSN field, saw chips such as `52081130 · SHIRTING FABRICS`, clicked one, and confirmed that the click—not the suggestion itself—filled code `52081130` and its description and hid the chip row. Screenshot evidence: `/tmp/qa-hsn/item-v2-hsn-verified.png` and `/tmp/qa-hsn/item-v2-hsn-chip.png` (local verification artifacts, not committed).

### 5.5 Known limitations

- Curated rate table covers selected retail chapters only; most chapters return `uncovered-chapter`.
- GST law changes require a reviewed data release; offline data can become stale.
- SAC rows are searchable, but rate matching is goods-chapter oriented.
- In-process linear scan over committed rows is fast enough today; index only if latency appears.

### 5.6 Tests

- `api/tests/hsn-codes.integration.cjs` — search ranking/caps, SAC visibility, uncovered chapters, sale-value-required, thresholds, effective dates, source/caveat propagation.
- `tests/item-hsn-typeahead.test.js` — legacy item-form typeahead, freehand validity, stale-response protection, chips, explicit apply, missing-tax-group honesty.
- `tests/hsn-embed.test.js` — India-only capability, embedded HSN/SAC picker postMessage hardening, default item editor's use of tenant-local search/rate endpoints, source/caveat display and explicit-only rate application.
- `tests/receiving-pricing-threshold.test.js` — receiving pricing carries HSN and warns only when an edit crosses the threshold, without blocking or mutating tax.
