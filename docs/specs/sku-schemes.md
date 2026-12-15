# SKU scheme engine specification

- **Requirement prefix:** `SKU-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/services/sku-schemes.js`
  - `api/src/services/sku-template.js`
  - `api/src/services/sku-sequence-lanes.js`
  - `api/src/services/sku-scheme-identity.js`
  - `api/src/services/identifier-repair.js`
  - `api/src/routes/sku-schemes.routes.js`
  - `api/src/db/migrations/sku-scheme-backstops.js` (`005`)
  - `api/src/db/migrations/sku-scheme-business-default.js` (`006`)
  - `api/src/db/migrations/identifier-generation-repair.js` (`007`)
  - `api/src/services/internal-identifiers.js`
  - `api/src/services/internal-identifier-settings.js`
  - item-create integration in `api/src/repositories/item.repository.js` and `api/src/models/item.model.js`
  - SKU/identifier UI portions of `frontend/static/script/js/modules/js/item-settings-report.js` and `frontend/modules/settings_write.html`

## 1. Purpose and problem statement

The fork generates human-readable, branch-unique retail SKUs from a business-controlled template instead of relying on Posnic's legacy numeric `itemid` fallback. A template can encode item type, brand, colour, size, and an installation-local sequence.

Generation is always an **editable suggestion for a blank field**. It never overwrites a typed or scanned SKU and never writes an item by itself.

## 2. Requirements

### Status summary

| ID        | Requirement                                                                                      | Status     | Verification                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SKU-001` | Business-default scheme with explicit subcategory and item-type override resolution              | `verified` | `api/tests/sku-schemes.integration.cjs`, `tests/setup-item-types-attributes.test.js`                                                                               |
| `SKU-002` | Validated template language and ambiguity-resistant fragment normalization                       | `verified` | `api/tests/sku-schemes.integration.cjs`                                                                                                                            |
| `SKU-003` | Installation-local sequence lanes with collision burn-and-retry                                  | `verified` | `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-scheme-migration.integration.cjs`                                                                          |
| `SKU-004` | Deterministic logical scheme IDs for offline configuration convergence                           | `verified` | `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-scheme-business-default-migration.integration.cjs`                                                         |
| `SKU-005` | Blank-only editable SKU suggestion that never overwrites typed input                             | `verified` | `api/tests/sku-schemes.integration.cjs`, `api/tests/fixtures/item-barcode-validation.cjs`                                                                          |
| `SKU-006` | Isolated fixed-route mounting before legacy `/items/:id` with per-endpoint auth                  | `verified` | `api/tests/sku-schemes-route.cjs`                                                                                                                                  |
| `SKU-007` | Inventory Settings SKU schemes management (create, update, remove overrides)                     | `verified` | `tests/catalog-seeding-settings.test.js`, `api/tests/fixtures/item-barcode-validation.cjs`                                                                         |
| `SKU-008` | Upgrade migrations (`005`, `006`, `007`) preserving high-water marks and healing legacy branches | `verified` | `api/tests/sku-scheme-migration.integration.cjs`, `api/tests/sku-scheme-business-default-migration.integration.cjs`, `api/tests/identifier-repair.integration.cjs` |
| `SKU-009` | Operator-invoked identifier repair for existing legacy items                                     | `verified` | `api/tests/identifier-repair.integration.cjs`                                                                                                                      |
| `SKU-010` | Default catalog SKU pattern `{type}-{brand}-{colour}-{size}-{seq:3}`                             | `verified` | `api/tests/fixtures/item-barcode-validation.cjs`                                                                                                                   |
| `SKU-011` | Blank optional attribute omission verified and made visible to operators                         | `verified` | `api/tests/sku-schemes.integration.cjs`, port browser verification (settings preview and item creation)                                                            |
| `SKU-012` | Soft 16-character length guidance, conservative segment compression, and sale-time findability   | `verified` | `api/tests/sku-schemes.integration.cjs`, `api/tests/unit/services/sku-template.test.js`, port browser verification (compressed item creation)                      |

---

### `SKU-001`: Business-default scheme with explicit subcategory and item-type override resolution

- **Status:** `verified`
- **Requirement:** Each branch owns one active business-default SKU scheme plus optional subcategory or item-type overrides resolved in strict precedence order.
- **Acceptance criteria:**
  - `resolveScheme` checks (1) active item-type override, (2) active subcategory override, (3) active business default.
  - The item type's own `code` populates `{type}` even when a wider subcategory or business-default scheme supplies the template.
  - Read endpoints (`GET /api/setup/item-types`) present the fallback virtually without lazily writing scheme documents.
- **Verification:** `api/tests/sku-schemes.integration.cjs`, `tests/setup-item-types-attributes.test.js`

### `SKU-002`: Validated template language and ambiguity-resistant fragment normalization

- **Status:** `verified`
- **Requirement:** Templates accept only known segments (`{type}`, `{brand}`, `{colour}`, `{size}`, `{seq:n}`) and alphanumeric/dash constants, require exactly one `{seq:n}` (width 1-8), and strip ambiguous letters `O`/`I` from fragments when stripping leaves non-empty text.
- **Acceptance criteria:**
  - Unknown tokens, missing/duplicate `{seq:n}`, unclosed braces, and spaces/special characters in constants are rejected at save time.
  - Seeded colour-master names resolve to their hand-chosen ambiguity-free codes (e.g. `Navy` -> `NV`).
  - Repeated or edge dashes caused by blank optional attributes collapse cleanly.
- **Verification:** `api/tests/sku-schemes.integration.cjs`

### `SKU-003`: Installation-local sequence lanes with collision burn-and-retry

- **Status:** `verified`
- **Requirement:** Sequence counters live in installation-local `sku_scheme_counters` (never synced) and allocate inside the license-scoped write lock, burning colliding values and retrying up to 25 times.
- **Acceptance criteria:**
  - `sku_scheme_counters` is classified `local` in `api/src/sync/collections.json`.
  - Collisions with existing branch items burn the sequence value and advance; exhaustion returns `collision-exhausted`.
- **Verification:** `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-scheme-migration.integration.cjs`

### `SKU-004`: Deterministic logical scheme IDs for offline configuration convergence

- **Status:** `verified`
- **Requirement:** `sku_schemes` documents use deterministic ObjectIds derived from `(license, branch_id, scope, target)` so independent creations converge as one document.
- **Acceptance criteria:**
  - Two installations creating the same logical default or override derive the same 24-hex ObjectId.
- **Verification:** `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-scheme-business-default-migration.integration.cjs`

### `SKU-005`: Blank-only editable SKU suggestion that never overwrites typed input

- **Status:** `verified`
- **Requirement:** `POST /api/items/generate-sku` refuses nonblank `sku` inputs, returns an editable suggestion without writing items, and ordinary item creation never overwrites operator-entered identifiers.
- **Acceptance criteria:**
  - Supplying a nonblank `sku` to `/api/items/generate-sku` is rejected.
  - Generation failure during item creation is nonblocking and never clears typed input; the legacy branch-unique fallback remains available and repair stays explicit.
- **Verification:** `api/tests/sku-schemes.integration.cjs`, `api/tests/fixtures/item-barcode-validation.cjs`

### `SKU-006`: Isolated fixed-route mounting before legacy `/items/:id` with per-endpoint auth

- **Status:** `verified`
- **Requirement:** SKU and repair routes mount at `/items` before the legacy parameterized router with per-endpoint `protect` so public storefront/kiosk traffic on `/items` is unaffected.
- **Acceptance criteria:**
  - Fixed paths (`/skuSchemes`, `/generate-sku`, `/generate-barcodes`, `/repair-legacy-skus`) are never shadowed by `/items/:id`.
  - Public storefront/kiosk routes on `/items` remain reachable.
- **Verification:** `api/tests/sku-schemes-route.cjs`

### `SKU-007`: Inventory Settings SKU schemes management (create, update, remove overrides)

- **Status:** `verified`
- **Requirement:** Operators with item read can view effective schemes; administrators with branch write can edit the business default and create, update, or delete subcategory/item-type overrides in Inventory Settings (never on a Features card).
- **Acceptance criteria:**
  - Duplicate target overrides or overrides identical to the business default return HTTP 409.
  - `DELETE /api/items/skuSchemes/:id` removes an override (never the business default) so affected types fall back to the business default.
- **Verification:** `tests/catalog-seeding-settings.test.js`, `api/tests/fixtures/item-barcode-validation.cjs`

### `SKU-008`: Upgrade migrations (`005`, `006`, `007`) preserving high-water marks and healing legacy branches

- **Status:** `verified`
- **Requirement:** Database migrations consolidate legacy per-type schemes into the business-default + override model, preserve sequence high-water marks, remove invalid overrides lacking `{seq}`, and preserve pre-consent generation on legacy scheme-owning branches only where the consent object is absent, never rewriting explicit operator-owned policy.
- **Acceptance criteria:**
  - Migration `005` collapses duplicates and seeds local sequence lanes.
  - Migration `006` establishes one default per branch, promotes uniform overrides, removes obsolete `item_types.sku_scheme` hints, and creates partial unique indexes.
  - Migration `007` enables internal identifiers on scheme-owning branches whose consent object is absent, preserves every explicit object including opt-outs, and cleans invalid overrides.
- **Verification:** `api/tests/sku-scheme-migration.integration.cjs`, `api/tests/sku-scheme-business-default-migration.integration.cjs`, `api/tests/identifier-repair.integration.cjs`

### `SKU-009`: Operator-invoked identifier repair for existing legacy items

- **Status:** `verified`
- **Requirement:** Operators with item write can explicitly generate missing barcodes (`POST /api/items/generate-barcodes`) and relabel bare integer legacy fallback SKUs (`POST /api/items/repair-legacy-skus`) with item-type inference from leading name tokens; the legacy SKU repair UI section appears only when repairable items exist.
- **Acceptance criteria:**
  - Repair never runs automatically and never rewrites a valid non-legacy identifier.
  - Legacy integer SKUs infer item type from leading item-name tokens against branch seeded types (e.g. `Bra White 32-C` -> `BRA-...`) and never churn on re-run.
  - Settings UI hides the legacy SKU repair section when zero items qualify.
- **Verification:** `api/tests/identifier-repair.integration.cjs`

### `SKU-010`: Default catalog SKU pattern `{type}-{brand}-{colour}-{size}-{seq:3}`

- **Status:** `verified`
- **Requirement:** The committed catalog default SKU scheme is `{type}-{brand}-{colour}-{size}-{seq:3}`, matching common retail/apparel item entry while collapsing unused optional attributes cleanly.
- **Acceptance criteria:**
  - `business-catalog.json` ships `defaultSkuScheme: "{type}-{brand}-{colour}-{size}-{seq:3}"`.
- **Verification:** `api/tests/fixtures/item-barcode-validation.cjs`

### `SKU-011`: Blank optional attribute omission verified and made visible to operators

- **Status:** `verified`
- **Requirement:** When an operator leaves `{brand}` (or another optional attribute such as `{colour}` or `{size}`) blank, the rendered SKU drops that segment cleanly with no doubled or trailing dashes, and this omission behavior is explicitly visible and understandable to the operator in settings and item-entry surfaces.
- **Acceptance criteria:**
  - Automated tests verify that rendering `{type}-{brand}-{colour}-{size}-{seq:3}` with blank `brand` produces `{type}-{colour}-{size}-{seq}` (e.g. `BRA-WH-32C-001`), and with all optional attributes blank produces `{type}-{seq}` (e.g. `BRA-001`), with no `--`, leading `-`, or trailing `-`.
  - Inventory Settings (SKU schemes tab) clearly communicates to the operator that blank optional fields (such as Brand) are automatically omitted from the generated SKU, including a concrete live preview or example.
  - Leaving Brand blank in ordinary item creation does not block SKU generation when an item type is explicit or inferable from the leading item-name token.
- **Verification:** `api/tests/sku-schemes.integration.cjs` (`SKU-011: blank optional attributes collapse…`), browser verification on the settings SKU schemes tab and item form: the live preview under the business default shows blank-brand collapse, and item creation with a blank brand generated a SKU with no doubled or trailing dash.

### `SKU-012`: Soft 16-character length guidance, conservative segment compression, and sale-time findability

- **Status:** `verified`
- **Requirement:** The 16-character SKU length threshold remains a non-blocking scanning guidance warning (never a hard cap), while smarter-but-conservative segment compression keeps typical retail/apparel SKUs within the 16-character budget without hurting sale-time findability (operators typing a brand or item name fragment during a sale must still find the right SKU).
- **Acceptance criteria:**
  - Confirm and document in UI/helper copy that 16 characters is a **warning for barcode-label scanning density, not a hard limit**; SKUs longer than 16 characters remain valid to generate, save, and sell.
  - Segment compression in `sku-template.js` conservatively trims or compacts typical multi-segment combinations (e.g. `{type}-{brand}-{colour}-{size}-{seq:3}`) so common inputs (3-char type + brand + colour + size + 3-digit seq) stay at or under 16 characters without dropping `{type}` or `{seq}` or producing cryptic unreadable codes.
  - Existing uniqueness, ambiguity stripping (`O`/`I`), and colour-master code rules remain intact, and any compression change does not break existing saved SKUs.
  - Sale-screen item search is verified (by automated test and/or recorded QA) to match item name fragments and brand names (e.g. typing a brand name returns the matching items and their SKUs), proving that shorter/compressed SKU fragments do not impair sale-time lookup.
- **Verification:** `api/tests/sku-schemes.integration.cjs` (`SKU-012: realistic garment inputs compress…`, `SKU-012: compression never applies when the natural render already fits`, `SKU-012: sale search matches item name and barcode by default`), `api/tests/unit/services/sku-template.test.js`, plus port browser verification that compressed generation succeeds through authenticated item creation.

## 3. Non-goals

- The `generate-sku` endpoint **never writes items**; ordinary item creation writes only generated values into fields the operator left blank and never overwrites a typed/scanned SKU.
- SKU generation does **not** guarantee global cross-till uniqueness while two installations are offline simultaneously (local sequence lanes prevent systematic last-writer-wins re-collision, not independent offline races).
- The 16-character length guidance is **not** a hard rejection limit.
- Custom attribute tokens beyond `{type}`, `{brand}`, `{colour}`, `{size}`, and `{seq:n}` are **not** supported by the template validator.

## 4. Open questions

1. **Compression strategy (`SKU-012`):** Resolved in round 7 — adaptive render passes: natural caps first, then compressed caps (brand 3 with interior-vowel stripping, colour 2, size 3), then the compressed fragments without dash separators; first pass inside 16 characters wins. See `## 5.2`.
2. **Sale search brand indexing (`SKU-012`):** Resolved in round 7 — the sale search matches `name` (and `translations.name`), `itemid`/`item_code`, `barcode_id`/`barcodes` and quick codes by default (`api/src/helpers/sales-search-fields.js`); the default `name` search now covers the structured `brand` field as well as item name text, so typing the brand matches even when the operator did not repeat it in the name. Multi-token queries AND across name tokens, so `amanté 32` narrows correctly.
3. **Migration numbering:** Resolved for this stacked branch — upstream migrations present on the base end at `004`, so the slice occupies contiguous `005`–`007` and never reuses an existing upstream number. A future upstream migration with one of those numbers is a rebase conflict to rename then, not a reason to leave a numbering gap now.

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch, including round 7 (`SKU-011`, `SKU-012`)._

### 5.1 Resolution order

For a requested item type, `resolveScheme` in `api/src/services/sku-schemes.js` uses:

1. active scheme whose `item_type` equals the requested type id;
2. active scheme whose `subcategory_id` equals the requested type's `subcategory_id` and whose `item_type` is null;
3. active business default, defined by both `item_type` and `subcategory_id` being null.

The item type's own `code` is still used for `{type}` even when a wider subcategory/default scheme supplies the template. If no persistent default exists, first generation/settings list lazily creates it under the shared write lock with the catalog fallback (`{type}-{brand}-{colour}-{size}-{seq:3}`). `GET /api/setup/item-types` presents that fallback virtually without writing it.

### 5.2 Template language

Implemented by `api/src/services/sku-template.js`.

Supported segments:

| Segment    | Meaning                     | Current fragment rule                                                             |
| ---------- | --------------------------- | --------------------------------------------------------------------------------- |
| `{type}`   | item type code              | ambiguity-stripped alphanumeric code                                              |
| `{brand}`  | `attributes.brand`          | uppercase alphanumeric, max 4 chars                                               |
| `{colour}` | `attributes.colour`         | seeded colour-master code when recognized, otherwise uppercase alphanumeric max 4 |
| `{size}`   | `attributes.size`           | uppercase alphanumeric, max 5 chars                                               |
| `{seq:n}`  | installation-local sequence | zero-padded to width `n`, width 1-8                                               |

Constant text may contain only letters, digits and dashes. Templates must contain exactly one `{seq:n}` segment. Unknown well-formed tokens are rejected.

Attribute normalization:

- whitespace and non-alphanumerics are removed;
- letters `O` and `I` are dropped wherever stripping leaves something;
- if stripping would empty the fragment, the original letters are retained;
- repeated separators caused by blank attributes collapse (`--` -> `-`, edge dashes removed);
- rendered output over 16 characters (`LENGTH_GUIDANCE = 16`) produces a warning string, not an error.

Blank optional attributes (`SKU-011`) drop their whole segment: rendering `{type}-{brand}-{colour}-{size}-{seq:3}` with a blank brand yields e.g. `BRA-WH-32C-001`, and with every optional attribute blank `BRA-001` — never a doubled, leading, or trailing dash. The settings SKU schemes tab says so in its help copy and shows a live blank-brand preview line (`Brand left blank: …`) under the business default example.

Compression (`SKU-012`) is adaptive and applies only at generation time — generated SKUs are immutable and never rewritten:

1. natural caps (brand 4, colour 4, size 5) — unchanged whenever the render fits 16 characters;
2. compressed caps (brand 3 with interior-vowel stripping when over the cap, colour 2, size 3), separators kept — e.g. `Amanté` -> `AMN` because consonants are what a reader recognises;
3. the same compressed fragments with the template's dash separators removed.

The first pass inside the 16-character budget wins; if even the tightest render exceeds it the SKU is still generated with the soft scanning-density warning. `{type}` and `{seq}` are never compressed. Example: brand `Amanté`, colour `White`, size `32-C` renders `BRAAMNWH32C001` (14 characters). Findability does not depend on the fragments: the sale-screen search matches the item `name`, structured `brand`, and `barcode_id`/`barcodes` by default, verified by sale-search field coverage — brand-fragment, multi-token, barcode and compressed-SKU lookups can all return the item.

Example:

```text
template:   {type}-{brand}-{colour}-{size}-{seq:3}
type code:  SHT
attributes: { brand: 'Nike', colour: 'Navy', size: 'M' }
sequence:   7
SKU:        SHT-NKE-NV-M-007
```

### 5.3 Data model

#### `sku_schemes` — synchronized branch configuration

Business default (`item_type: null`, `subcategory_id: null`), subcategory override (`item_type: null`, `subcategory_id: '<id>'`), or item-type override (`item_type: '<string id>'`, `subcategory_id: null`). Each carries deterministic `_id` from `api/src/services/sku-scheme-identity.js` (first 24 hex chars of SHA-256 of logical key), `license`, `branch_id`, `template`, `active`, `seeded_by`, `created_date`, and legacy `next_seq` (inert after lane seeding).

#### `sku_scheme_counters` — installation-local sequence lanes

Keyed by `(license, branch_id, scheme_id)` with `next_seq`, `seeded_from`, `created_date`, `updated_date`. Explicitly `local` in `api/src/sync/collections.json` to avoid last-writer-wins counter clobbering across offline tills.

### 5.4 API contracts

Mounted via `api/src/routes/sku-schemes.routes.js` at `/items` before legacy `/items/:id`, with per-endpoint `protect`:

- `GET /api/items/skuSchemes` (item read) — returns `{ schemes, itemTypes, defaultScheme, canManage }`. `next_seq` reads from the local lane when present.
- `POST /api/items/skuSchemes` (branch write) — creates one item-type or subcategory override; rejects duplicate target or template identical to business default with 409; returns `{ scheme, warnings }`.
- `PUT /api/items/skuSchemes/:id` (branch write) — updates `{ template, active }`; refuses setting a non-default override equal to the business default; returns `{ scheme, warnings }`.
- `DELETE /api/items/skuSchemes/:id` (branch write) — removes an explicit override so affected types inherit the business default.
- `POST /api/items/generate-sku` (item write) — accepts `{ item_type, attributes }`, refuses nonblank `sku`, allocates sequence + branch uniqueness check (up to 25 retries) inside the license write lock, returns `{ sku, scheme_id, template, sequence, warnings }`.
- `GET /api/items/internalIdentifierSettings` (item read) / `PUT /api/items/internalIdentifierSettings` (branch write) — reads and explicitly saves the branch consent policy `{ enabled, generate_sku, generate_barcode }`, defaulting every absent flag off.
- `POST /api/items/generate-barcodes` (item write) — explicit repair generating missing internal barcodes for supplied `item_ids` (max 200 per call).
- `POST /api/items/repair-legacy-skus` (item write) — explicit repair relabeling bare legacy integer fallback SKUs (requires `confirm: true` to write; infers item type from leading name token against branch seeded types).

### 5.5 Ordinary item creation and consent

`api/src/repositories/item.repository.js` composes generation inside the existing item-create write lock. When the branch policy is explicitly enabled, a blank SKU is rendered through the resolved scheme and a blank barcode receives a random internal `2`-prefixed value. The item type is explicit when the caller supplies `item_type`/`item_type_id`; otherwise the same leading-name-token inference used by repair resolves seeded types such as `Bra` from `Bra White 32-C`. Typed identifiers always win. Generation failure is deliberately nonblocking: the legacy branch-unique numeric fallback keeps item creation possible and operator-invoked repair remains the corrective path. Created items persist `identifier_provenance` as `generated-internal` or `operator` for SKU/barcode independently.

### 5.6 Migrations and schema version

`API_SCHEMA_VERSION` is **8** in `api/src/constants/runtime.constants.js`.

- **Migration `005` (`sku-scheme-backstops`):** collapses duplicate scheme rows per license/branch/type (preferring highest `next_seq`, then older row), creates best-effort unique indexes, seeds local counter lanes once.
- **Migration `006` (`sku-scheme-business-default`):** guarantees one default per branch, normalizes `item_type` to string, drops obsolete 005 index, folds identical per-type rows into default lane, promotes uniform legacy `item_types.sku_scheme` hints to subcategory overrides, unsets obsolete embedded hints, creates partial unique indexes.
- **Migration `007` (`identifier-generation-repair`):** enables `inventory_internal_identifiers` on legacy branches that already own SKU schemes only when the consent object is absent, preserving every explicitly saved object including opt-outs, and removes invalid override templates lacking `{seq}`.

### 5.7 Sync classification and known limitations

Sync (`api/src/sync/collections.json`): `sku_schemes` (`branch`), `item_types` (`branch`), `sku_scheme_counters` (`local`), `items` (`existing branch lane`). Gateway/sync-agent delivery is outside this checkout and unverified here.

Known limitations:

- Two independently offline installations can still mint colliding SKUs before convergence.
- The write lock is process-local; migration index creation is best-effort.
- Item type rows can share names across verticals; generation keys by type id.
- Custom attributes beyond `brand`, `colour`, and `size` are rejected by template validation.

### 5.8 Tests

- `api/tests/sku-schemes.integration.cjs` — template validation, resolution, seeding, atomic allocation, collisions, branch boundaries, length warnings, permissions, never-overwrite.
- `api/tests/sku-schemes-route.cjs` — isolated route registration and permissions.
- `api/tests/sku-scheme-migration.integration.cjs` — migration 005.
- `api/tests/sku-scheme-business-default-migration.integration.cjs` — migration 006.
- `api/tests/internal-identifier-settings.integration.cjs` — consent defaults, normalization, permissions and branch persistence.
- `api/tests/identifier-repair.integration.cjs` — migration 007, explicit barcode repair, legacy SKU dry-run/confirm and type inference.
- `api/tests/fixtures/item-barcode-validation.cjs` — ordinary item creation consent, typed-identifier preservation, blank collapse and adaptive compression.
- `api/tests/unit/services/sku-template.test.js` — template validation/rendering unit coverage.
- `tests/setup-item-types-attributes.test.js` — effective templates and attribute field presentation.
- `tests/catalog-seeding-settings.test.js` — settings consumption, consent controls, scheme editing and fresh-shop repair hiding.
