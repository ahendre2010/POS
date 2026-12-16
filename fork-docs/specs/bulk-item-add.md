# Bulk item add and internal identifier specification

- **Requirement prefix:** `BA-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `frontend/modules/quick_items.html`
  - `frontend/static/script/js/modules/js/quick_items.js`
  - `frontend/static/script/js/modules/js/intake_type_engine.js`
  - `api/src/services/item-intake-batches.js`
  - `api/src/services/internal-identifiers.js`
  - `api/src/services/internal-identifier-settings.js`
  - `api/src/controllers/items.controller.js`
  - `api/src/routes/items.routes.js`
  - Item write paths in `api/src/repositories/item.repository.js`

## 1. Purpose and problem statement

The upstream quick-item grid could add rows one at a time, but it did not know the fork's item types, SKU schemes, batch idempotency, or internal identifier policy. Bulk item add wires the grid into the same server-side batch boundary used by purchase intake, so a list of fast-entered items validates before write and reports row outcomes honestly.

This surface is **catalog onboarding only**: it creates items with `available_quantity: 0` and no stock log. It never creates purchase orders, receivings, or opening stock.

Port note: most of this surface reached this branch inside the earlier slices because the fork couples the bulk grid to the shared intake engine (`quick_items.html` and `intake_type_engine.js` are byte-identical to the fork's round-7 state, `quick_items.js` matches that state apart from the explicit `BA-006` correction below, and the policy endpoints landed with the sku-schemes slice). This slice adds what was still missing — the grid contract test `tests/bulk-item-intake.test.js` and this documentation — and verifies the rest end to end. Where this port deliberately diverges from the fork the text says so explicitly.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                     | Status     | Verification                                                                                                 |
| -------- | ------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------ |
| `BA-001` | Spreadsheet-like catalog-only grid with no stock/quantity write                 | `verified` | `tests/bulk-item-intake.test.js`, `api/tests/item-intake-batches.integration.cjs`                            |
| `BA-002` | Shared `intake_type_engine` alignment with purchase intake                      | `verified` | `tests/bulk-item-intake.test.js`, `tests/intake-ux-integration.test.js`                                      |
| `BA-003` | Branch internal-identifier policy and per-batch consent defaults                | `verified` | `tests/bulk-item-intake.test.js`, `tests/generation-chain.test.js`                                           |
| `BA-004` | Pre-write visibility of generated SKUs including hidden-column mirror           | `verified` | `tests/bulk-item-intake.test.js`                                                                             |
| `BA-005` | Before-write batch validation, uniqueness checks, and numeric defaults          | `verified` | `api/tests/item-intake-batches.integration.cjs`                                                              |
| `BA-006` | Retry-safe batch identity and honest partial failure reporting                  | `verified` | `api/tests/item-intake-batches.integration.cjs`, `tests/bulk-item-intake.test.js`                            |
| `BA-007` | Transparent legacy row-at-a-time fallback for older servers                     | `verified` | `tests/bulk-item-intake.test.js`, `tests/quick-items.test.js`                                                |
| `BA-008` | Inventory settings internal-identifier policy endpoints                         | `verified` | `api/tests/item-intake-batches.integration.cjs`; permission question resolved to `branch.write` in this port |
| `BA-009` | Collision-checked random internal barcodes and SKUs                             | `verified` | `api/tests/item-intake-batches.integration.cjs`, `tests/generation-chain.test.js`                            |
| `BA-010` | Brand and size typeahead/filtering suggestions from existing items and masters  | `verified` | `tests/bulk-item-intake.test.js`; shared-engine browser verification in purchase intake                      |
| `BA-011` | Carry forward cost, selling, and MRP prices to the next row as editable prefill | `verified` | `tests/bulk-item-intake.test.js`                                                                             |

---

### `BA-001`: Spreadsheet-like catalog-only grid with no stock/quantity write

- **Status:** `verified`
- **Requirement:** Operators can add up to 500 catalog items in a multi-row grid without writing stock, purchase orders, or receivings.
- **Acceptance criteria:**
  - The bulk grid exposes no quantity column and sends `available_quantity: 0` with `suppressItemCreationStockLog: true` and `inventory: true`.
  - Batch size is capped at 500 rows.
- **Verification:** `tests/bulk-item-intake.test.js`, `api/tests/item-intake-batches.integration.cjs`

### `BA-002`: Shared `intake_type_engine` alignment with purchase intake

- **Status:** `verified`
- **Requirement:** Item-type selection, attribute rendering, suggested names, and live SKU generation use the host-neutral `intake_type_engine.js` shared with purchase intake.
- **Acceptance criteria:**
  - `intake_type_engine.js` owns type loading/caching, attribute inputs, and `generate-sku` calls, and never writes items or owns consent.
  - Reseeding the business catalog invalidates the engine cache so new types appear without a full reload.
- **Verification:** `tests/bulk-item-intake.test.js`, `tests/intake-ux-integration.test.js`

### `BA-003`: Branch internal-identifier policy and per-batch consent defaults

- **Status:** `verified`
- **Requirement:** Identifier generation is governed by branch `inventory_internal_identifiers` policy; per-batch consent checkboxes start ticked to the branch policy, respect manual unticking for the active batch, and re-tick to policy defaults on a fresh batch.
- **Acceptance criteria:**
  - Server enforces branch policy regardless of forged client consent flags.
  - Manual unticking suppresses generation for the active batch; clearing or completing a batch resets checkboxes to the branch policy default.
  - Operator-typed or edited SKU/barcode values are never overwritten by generated values.
- **Verification:** `tests/bulk-item-intake.test.js`, `tests/generation-chain.test.js`

### `BA-004`: Pre-write visibility of generated SKUs including hidden-column mirror

- **Status:** `verified`
- **Requirement:** Generated SKU suggestions must be visible and editable before the batch is written, even when the SKU column is collapsed in compact mode.
- **Acceptance criteria:**
  - When the SKU column is hidden, the status column mirrors the generated SKU suggestion until the row is saved or edited.
  - Editing the SKU removes its generated marker and prevents later overwrites.
- **Verification:** `tests/bulk-item-intake.test.js`

### `BA-005`: Before-write batch validation, uniqueness checks, and numeric defaults

- **Status:** `verified`
- **Requirement:** `POST /api/items/intake-batches` validates all rows before the first write, enforces branch uniqueness and exact reference resolution, and applies consistent numeric defaults.
- **Acceptance criteria:**
  - Duplicate in-batch barcodes, SKUs, or normalized names fail validation with HTTP 400 and per-row fielded errors.
  - Blank references are valid; missing or ambiguous category/unit/tax/supplier references are row errors, never guesses.
  - Blank/null/undefined `cost_price` defaults to `0`; blank/null/undefined `mrp_price` defaults to `selling_price`.
- **Verification:** `api/tests/item-intake-batches.integration.cjs`

### `BA-006`: Retry-safe batch identity and honest partial failure reporting

- **Status:** `verified`
- **Requirement:** Retrying a batch after network loss or partial failure reuses already-created rows via `(license, branch, intakeBatchId, intakeRowKey)` rather than creating duplicates.
- **Acceptance criteria:**
  - Browser retains `batch_id` across connection loss, partial failure, and row-level rejection, rotating only after definite completion or explicit clear.
  - Returned row outcomes lock saved rows as read-only while keeping rejected rows editable with pinned field errors.
- **Port correction:** row-level validation rejection also retains `batch_id` until the batch completes or is explicitly cleared. The fork rotated the id after an all-rejected validation answer; that contradicted this acceptance criterion and made the corrected save look like a new logical batch.
- **Verification:** `api/tests/item-intake-batches.integration.cjs`, `tests/bulk-item-intake.test.js`

### `BA-007`: Transparent legacy row-at-a-time fallback for older servers

- **Status:** `verified`
- **Requirement:** When talking to an older server lacking `/items/intake-batches`, the grid falls back to row-at-a-time creation and explicitly informs the operator that batch idempotency is unavailable.
- **Acceptance criteria:**
  - Fallback activates only when the batch endpoint is absent and warns that mid-list failures leave earlier rows written.
- **Verification:** `tests/bulk-item-intake.test.js`, `tests/quick-items.test.js`

### `BA-008`: Inventory settings internal-identifier policy endpoints

- **Status:** `verified`
- **Requirement:** Branch internal-identifier settings live under Inventory Settings (never on a Features card) and are readable by item operators and writable by authorized settings managers.
- **Acceptance criteria:**
  - `GET /api/items/internalIdentifierSettings` requires item read and returns `{ values, canManage }`.
  - `PUT /api/items/internalIdentifierSettings` normalizes and saves `{ enabled, generate_barcode, generate_sku }` with presence-gated writes.
  - Delegated administrators with standard branch/settings permissions can save the policy without relying on an owner bypass.
- **Port resolution:** the fork left the write permission open (it checked the nonstandard `setting.write` key, which has no first-class module in the role matrix). This port resolves the open question in the affirmative: the write check is `branch.write`, matching SKU schemes and catalog seeding, so delegated administrators can manage the policy. The endpoints live in `api/src/routes/sku-schemes.routes.js` rather than the hot upstream `items.routes.js` — the sku-schemes slice mounts that small router at `/items` immediately before the legacy item router so its fixed paths win over the parameterised `/:id` route.
- **Verification:** `api/tests/item-intake-batches.integration.cjs`

### `BA-009`: Collision-checked random internal barcodes and SKUs

- **Status:** `verified`
- **Requirement:** Server-generated internal barcodes (`2` + 7 digits) and fallback internal SKUs (`9` + 7 digits) are collision-checked against existing branch catalog identifiers.
- **Acceptance criteria:**
  - Generated identifiers never collide with an existing branch barcode or SKU.
  - Authoritative generated barcodes are returned in the batch response and displayed in the grid.
- **Port note:** batch SKU generation is scheme-rendered first, never bare numeric, when any scheme can render (the branch default scheme collapses blank type/brand/colour/size segments away and leaves the zero-padded sequence, e.g. `001`). The `9`-prefixed random range is the fallback only when no scheme can render at all. Barcodes have no scheme and always come from the reserved `2`-prefixed numeric range.
- **Verification:** `api/tests/item-intake-batches.integration.cjs`, `tests/generation-chain.test.js`

### `BA-010`: Brand and size typeahead/filtering suggestions from existing items and masters

- **Status:** `verified`
- **Requirement:** In the bulk item add table, once a brand or size has been added on any existing item in the branch (or exists in the branch Size variant master), it must appear as a selectable, filterable typeahead suggestion in subsequent rows (for example, typing `32-C` filters matching sizes immediately), while keeping free-text entry allowed.
- **Acceptance criteria:**
  - Brand suggestions include distinct non-blank brand values from active items in the current branch (deduplicated case-insensitively).
  - Size suggestions combine the branch Size variant master (and item-type seeded sizes) with distinct size values already used on existing branch items/attributes (deduplicated case-insensitively).
  - Typing a partial value (such as `32-C`) filters suggestions in real time and supports keyboard/click selection without blocking free-text entry of new values.
  - Powered by the shared `intake_type_engine.js` so behavior stays identical to `PI-014` in [purchase-intake.md](purchase-intake.md).
- **Verification:** `tests/bulk-item-intake.test.js`; shared-engine real-browser verification in purchase intake confirmed the same datalist source/keyboard/free-text behavior.

### `BA-011`: Carry forward cost, selling, and MRP prices to the next row as editable prefill

- **Status:** `verified`
- **Requirement:** When adding or advancing to the next row in the bulk item add table, cost price (`company_price`), selling price, and MRP from the previous populated row carry forward as editable prefills so entering a colour-only variant requires zero price retyping.
- **Acceptance criteria:**
  - Adding or Enter-advancing to a new blank row prefills `company_price`, `selling_price`, and `mrp_price` from the immediately preceding populated row.
  - Prefilled values remain editable; editing a price updates what carries forward to the next row.
  - Spreadsheet paste is never overwritten by carry-forward prefills, and rows containing only carried-forward prices (with blank name/identifiers) are not submitted as nameless items.
  - Aligned with `PI-015` in [purchase-intake.md](purchase-intake.md).
- **Verification:** `tests/bulk-item-intake.test.js` covers Enter/append carry-forward, editability/empty-row semantics, and paste suppression.

## 3. Non-goals

- Bulk item add **never writes stock, purchase orders, or receivings**.
- Bulk item add does **not** perform existing-item matching or `use-existing`/`attach-existing` resolution (use Purchase Intake for supplier-invoice matching).
- Bulk item add is **not** an all-or-nothing database transaction; validation runs before write, while runtime write failures report explicit partial outcomes.
- Internal identifier settings do **not** belong on the Features switch grid.

## 4. Open questions

1. **Browser numeric serialization:** The bulk grid currently serializes blank optional numeric cells via `parseFloat(...) || 0` as literal `0` rather than omitting/sending `null`, which prevents the server's `mrp_price -> selling_price` fallback from firing when MRP is left blank. Should the grid send `null`/omitted for blank MRP and cost?
2. **Browser-generated SKU provenance:** Same question as `PI-013` — how should the batch contract distinguish an unedited browser-generated scheme SKU from an operator-typed SKU?

(The fork's third open question — the `setting.write` permission alignment — is resolved in this port; see `BA-008`.)

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch, including round-7 `BA-010` and `BA-011` and the port divergences._

### 5.1 UX surfaces

There are two related surfaces in `quick_items.js`:

1. **Bulk Item Add grid** — the fork-extended multi-row intake grid.
2. **Legacy quick add** — older row-at-a-time fallback retained for compatibility with older APIs.

The grid's fixed paste/visible column order is `name`, `selling_price`, `company_price`, `barcode`, `category`, `sku`, `unit`, `tax`, `mrp_price`, `supplier`. Name and selling price lead; the intake columns sit behind "More columns". There is deliberately no quantity column because this path creates catalog rows only. Item type selection and scheme attributes are powered by `intake_type_engine`.

When a new blank row is created or Enter-advanced into below a populated row, only `company_price`, `selling_price`, and `mrp_price` carry forward as editable prefills. Type, attributes, references, SKU and barcode do not copy. Carried cells are marked so a row containing nothing else remains empty and is not submitted, manual typing claims the cell, and rows created specifically for spreadsheet paste do not receive carry-forward values.

#### SKU/barcode consent and mirror behavior

Branch policy is loaded from `inventory_internal_identifiers`:

```js
{
  enabled: true,
  generate_barcode: false,
  generate_sku: true
}
```

The checkboxes in the batch header are per-batch operator consent. They mirror purchase-intake semantics: the boxes start ticked to the branch policy default, a manual untick is respected for the active batch, and starting a fresh batch (clear or completed save) re-ticks them to the branch policy default. The server independently enforces the branch policy; a forged browser consent cannot generate a kind of identifier the branch disallows.

For SKU generation:

- blank SKU fields can be filled by `POST /api/items/generate-sku`;
- values are editable;
- operator edits remove the "generated" marker and are never overwritten;
- if the visible SKU column is hidden, the status column mirrors the generated suggestion until the row is saved or the operator edits the cell.

For barcode generation, the server can generate only during the batch write because the internal barcode is random rather than template-derived. The UI records consent and displays authoritative returned barcode values after commit.

### 5.2 Shared `intake_type_engine`

`frontend/static/script/js/modules/js/intake_type_engine.js` is intentionally host-neutral ("one engine, two doors": purchase intake and bulk item add).

It owns:

- loading and caching `GET /api/setup/item-types`;
- invalidating that cache after catalog reseed;
- rendering type selects and free-text attribute inputs with datalists;
- merging brand/size suggestions from variant masters, item-type seeded sizes, distinct active branch-item values, and values completed earlier in the same browser session (case-insensitive dedupe, free text still valid);
- deciding which attributes the effective SKU template asks for;
- suggesting display names from type/attributes where configured;
- calling `items/generate-sku` for blank SKU fields;
- reporting nonblocking generation failure state.

It does **not** own grid rows, paste parsing, item writes, batch identity, generation consent, stock, purchase orders, or receivings.

### 5.3 Server batch endpoint

`POST /api/items/intake-batches` accepts a batch with snake_case `row_key` and top-level `batch_id` (passed internally as `batchId`):

```json
{
  "batch_id": "bulk-7e956d7f-…",
  "rows": [
    {
      "row_key": "r1",
      "name": "Notebook A4",
      "sku": "",
      "barcode": "",
      "selling_price": 45,
      "cost_price": 30,
      "mrp_price": 50,
      "category": "Stationery",
      "unit": "piece",
      "tax": "GST 12%",
      "item_type": "665f…",
      "attributes": { "brand": "Classmate" },
      "generate": { "sku": false, "barcode": true }
    }
  ]
}
```

Maximum rows: **500**.

The response body is the raw batch contract:

```json
{
  "batch_id": "bulk-7e956d7f-…",
  "status": "created",
  "rows": [
    {
      "row_key": "r1",
      "status": "created",
      "item_id": "665f0d…",
      "itemid": "SHT-0001",
      "barcode_id": "21234567",
      "errors": [],
      "warnings": []
    }
  ]
}
```

Controller mapping in `items.controller.js`:

- validation/refusal -> HTTP 400 (with `status: "rejected"` and fielded `errors`);
- success -> HTTP 200;
- unexpected write failure -> HTTP 500 with failure details where available.

The route requires item write.

### 5.4 `item-intake-batches.createBatch` semantics

The service validates ordinary input before the first write. It canonicalizes rows, resolves category/unit/tax/supplier references, applies generation policy, checks in-batch duplicates, checks catalog uniqueness and creates rows through the item write path.

Exact service-input defaults:

```js
cost_price: blank/null/undefined -> 0
mrp_price:  blank/null/undefined -> selling_price
```

Browser nuance: the current bulk grid builds numeric fields with `parseFloat(...) || 0`, so a blank optional numeric cell is sent as literal `0` rather than omitted/null.

For intake-created items the service passes:

- `inventory: true`
- `available_quantity: 0`
- `suppressItemCreationStockLog: true`
- `intakeBatchId` and `intakeRowKey`
- `identifier_provenance` (caveat: browser-generated SKUs currently persist as `operator`)
- `suppressCreateIdentifierPolicy: true` (**port divergence**): in this port the ordinary item-create write path itself generates consented identifiers (see the sku-schemes slice). A reviewed batch is its own generation authority — the per-batch consent checkboxes and the rows' own generate flags have already decided — so the create-time policy must not second-guess an opted-out row. The fork did not need this flag because its ordinary create path never generated.

Generated values:

- internal barcode: `2` plus 7 random digits, collision-checked;
- internal SKU: scheme-rendered first (blank segments collapse; e.g. the branch default sequence `001`), falling back to `9` plus 7 random digits only when no scheme can render at all (**port divergence**: the fork emitted the bare numeric fallback in cases this port renders through the branch default scheme — the batch contract test encodes the port semantics);
- uniqueness checked against existing catalog identifiers;
- blank SKU remains valid and the legacy item repository may assign its numeric `itemid` fallback.

### 5.5 Batch id, retry, and legacy fallback

The browser generates a batch id once per logical batch and rotates it after a definite completed/cleared answer. It retains `batch_id` after lost connection, partial failure, or row-level rejection. Rows carrying `(license, branch, intakeBatchId, intakeRowKey)` are reused.

If an older API does not implement `/items/intake-batches`, the module falls back to upstream row-at-a-time writes and tells the operator that batch idempotency is unavailable.

### 5.6 Validation and error behavior

- row keys unique;
- names required for actual item rows;
- duplicate in-batch barcode/SKU/normalized-name are blocking;
- barcode and SKU uniqueness are branch scoped;
- exact references resolved; blank valid; ambiguous/missing references are row errors;
- negative/nonfinite prices are invalid;
- generated values cannot overwrite typed/scanned values;
- failures are row keyed and displayed on physical rows without clearing typed input;
- partial failure names written rows and rejected rows explicitly.

### 5.7 Settings, permissions, and data written

Branch policy endpoints (fixed `/items` subroutes registered in `api/src/routes/sku-schemes.routes.js`, which is mounted at `/items` before the legacy item router so the parameterised `/:id` route can never claim them):

- `GET /api/items/internalIdentifierSettings` — item read permission; returns `{ values, canManage }`;
- `PUT /api/items/internalIdentifierSettings` — **port divergence:** checks `branch.write` (the fork checked the nonstandard `setting.write`; see `BA-008`); saves and returns normalized `{ enabled, generate_barcode, generate_sku }`.

Data written: only `items` (ordinary fields plus `intake_batch_id`/`intakeBatchId`, intake row key, `identifier_provenance`, generated barcode/SKU) and `branches` (`inventory_internal_identifiers`). No purchase order, receiving, or stock movement is written.

### 5.8 Sync classification

- `items`: existing branch lane. Round-7 suggestion loading reads this lane; it does not create a new synchronized collection or client-state lane.
- `branches`: existing global lane carrying internal identifier settings.
- `item_types`, `sku_schemes`: branch lanes used for metadata/generation.
- No bulk-grid client state syncs; batch identity is stored on resulting items only.

No collection change is introduced by this slice; the existing lanes above were verified rather than duplicated. Gateway and private sync-agent configuration is outside this checkout. POS-side collection classification alone does not prove end-to-end delivery.

### 5.9 Known limitations

- Batch idempotency relies on application reads inside a process-local write lock, not database uniqueness indexes; multi-process same-database installations can race.
- The random 2/9 identifier spaces are 8 digits; very large catalogs should be monitored for collision density.
- Numeric legacy `itemid` fallback can visually resemble a generated 9-prefix internal SKU; browser-generated SKU provenance currently records `operator` (`PI-013` remains open).
- Historical free-text size harvesting is limited by the existing item model: values are read when present as top-level size, size variant axis/value, or API-returned attributes, but intake-created arbitrary size attributes are not yet persisted and therefore cannot be harvested after reload.

### 5.10 Tests

- `tests/bulk-item-intake.test.js` — shipped grid DOM, batch payloads, consent, mirror behavior, failure retention, fallback, brand/size datalist merging, free-text acceptance, price carry-forward and paste suppression.
- `tests/quick-items.test.js` — legacy quick-item behavior and compatibility.
- `tests/intake-ux-integration.test.js` — round-6 bulk grid alignment.
- `tests/generation-chain.test.js` — round-6 generation chain and consent defaults.
- `api/tests/item-intake-batches.integration.cjs` — server batch validation, generation, idempotency and provenance (encodes this port's scheme-rendered SKU and provenance semantics where they diverge from the fork's).
- `api/tests/sku-schemes.integration.cjs` — generation behavior consumed by the grid.

### 5.11 Browser verification on the issue branch

Verified in headless Chrome against the isolated port build (`http://127.0.0.1:3116`, database `PosnicPro_port_bulkadd`) after the first-run wizard, with the branch internal-identifier policy fully enabled through Inventory Settings:

- `GET /api/items/internalIdentifierSettings` returned HTTP 200 with `{ enabled: true, generate_barcode: true, generate_sku: true }` and `canManage: true` for the owner account (`BA-008`), and the settings saved through the Inventory Settings controls, never a Features card.
- The bulk grid at `#/bulkitems` opened with both per-batch consent checkboxes ticked to the branch policy (`BA-003`) and eight empty rows.
- Typing `Notebook A4` with selling `45`, cost `30` and MRP `50` produced a visible editable scheme SKU suggestion `001` in the collapsed SKU column with the status column carrying the generation state (`BA-004`).
- Enter-advancing sprouted the next row with `45/30/50` carried forward as editable prefills and a blank name; the row below it stayed fully empty (`BA-011`).
- Saving sent exactly one `POST /api/items/intake-batches` payload with one row — the carried-forward-only row was correctly not submitted — carrying `generate: { sku: false, barcode: true }`, no quantity field, and a stable `batch_id`.
- The response was HTTP 200 `created` with `itemid: "001"` and authoritative generated barcode `26502486` (`2`-prefixed, collision-checked; `BA-005`, `BA-009`).
- The created item reads back with `available_quantity: 0` (catalog-only, no stock write; `BA-001`), the batch id persisted on the item (`BA-006`), and honest provenance `{ sku: "operator", barcode: "generated-internal" }` — the browser-generated SKU recording `operator` is the known `PI-013` caveat.
