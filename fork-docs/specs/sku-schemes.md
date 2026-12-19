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
  - `api/src/services/internal-identifiers.js`
  - `api/src/services/internal-identifier-settings.js`
  - `api/src/routes/sku-schemes.routes.js`
  - `api/src/db/migrations/sku-scheme-backstops.js` (`005`)
  - item-create integration in `api/src/repositories/item.repository.js` and `api/src/models/item.model.js`
  - SKU/identifier UI portions of `frontend/static/script/js/modules/js/item-settings-report.js` and `frontend/modules/settings_write.html`

## 1. Purpose and problem statement

This slice lets a branch generate human-readable internal SKUs from an explicit business-controlled template instead of relying only on Posnic's legacy numeric `itemid` fallback. It also lets the same branch opt into generation of internal barcodes for blank barcode fields.

The vertical slice is deliberately narrow:

1. branch-owned SKU scheme configuration;
2. installation-local sequence allocation;
3. explicit opt-in generation during item creation;
4. operator-reviewed repair of legacy numeric SKUs and missing internal barcodes.

It is **not** the purchase-intake/variant-matrix slice. Normal Add Item still has no business-catalog item-type selector and items do not yet persist a structured `item_type`. Structured `item_type` and attribute values supplied by a caller are used for generation, but ordinary creation must not infer a type from inconsistent supplier or operator item names.

Generation fills blank fields only. It never overwrites a manufacturer barcode, supplier code, typed SKU, or other operator-entered identifier.

## 2. Requirements

### Status summary

| ID        | Requirement                                                                                  | Status        | Verification                                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SKU-001` | Business-default scheme with explicit subcategory and item-type override resolution          | `verified`    | `api/tests/sku-schemes.integration.cjs`, `tests/setup-item-types-attributes.test.js`                                                                   |
| `SKU-002` | Validated template language and ambiguity-resistant fragment normalization                   | `verified`    | `api/tests/sku-schemes.integration.cjs`, `api/tests/unit/services/sku-template.test.js`                                                                |
| `SKU-003` | Installation-local sequence lanes with collision burn-and-retry                              | `verified`    | `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-scheme-migration.integration.cjs`                                                              |
| `SKU-004` | Deterministic scheme identity and checkpoint-visible configuration writes                    | `implemented` | `api/tests/sku-schemes.integration.cjs`, `api/tests/sku-scheme-migration.integration.cjs`; live Gateway/sync-agent delivery not verified               |
| `SKU-005` | Blank-only generation that never overwrites typed identifiers and never guesses item type    | `verified`    | `api/tests/sku-schemes.integration.cjs`, `api/tests/fixtures/item-barcode-validation.cjs`                                                              |
| `SKU-006` | Fixed routes mounted before legacy `/items/:id` with endpoint-specific authentication        | `verified`    | `api/tests/sku-schemes-route.cjs`                                                                                                                      |
| `SKU-007` | Inventory Settings SKU scheme and identifier management with correct permissions             | `verified`    | `tests/catalog-seeding-settings.test.js`; `tests/settings-save-routing.test.js`; `tests/universal-search.test.js`; 2026-12-18 browser QA               |
| `SKU-008` | One forward migration creating correct defaults, indexes, timestamps, and local lanes        | `verified`    | `api/tests/sku-scheme-migration.integration.cjs`                                                                                                       |
| `SKU-009` | Operator-reviewed numeric SKU and missing-barcode repair workflow                            | `verified`    | `api/tests/identifier-repair.integration.cjs`; `tests/catalog-seeding-settings.test.js`; `tests/multipart-uploads-csrf.test.js`; 2026-12-18 browser QA |
| `SKU-010` | Default catalog SKU pattern `{type}-{brand}-{colour}-{size}-{seq:3}`                         | `verified`    | `api/tests/sku-scheme-migration.integration.cjs`, `api/tests/fixtures/item-barcode-validation.cjs`                                                     |
| `SKU-011` | Blank optional attribute omission verified and made visible to operators                     | `verified`    | `api/tests/sku-schemes.integration.cjs`, `tests/catalog-seeding-settings.test.js`                                                                      |
| `SKU-012` | Soft 16-character length guidance, predictable readable rendering, and sale-time findability | `verified`    | `api/tests/sku-schemes.integration.cjs`, `api/tests/unit/services/sku-template.test.js`, `api/tests/fixtures/item-barcode-validation.cjs`              |

---

### `SKU-001`: Business-default scheme with explicit subcategory and item-type override resolution

- **Status:** `verified`
- **Requirement:** Each branch owns one active business-default SKU scheme plus optional subcategory or item-type overrides resolved in strict precedence order.
- **Acceptance criteria:**
  - Resolution checks active item-type override, then active subcategory override, then active business default.
  - The item type's own code supplies `{type}` even when a wider scheme supplies the template.
  - An inactive or tombstoned scheme does not win resolution.
  - An override whose item type has itself been tombstoned is inert and cannot keep shaping later items.
  - Reads do not create missing configuration; write paths own materialization.
  - `GET /api/setup/item-types` presents effective templates using the same precedence without writing scheme rows.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `tests/setup-item-types-attributes.test.js`.

### `SKU-002`: Validated template language and ambiguity-resistant fragment normalization

- **Status:** `verified`
- **Requirement:** Templates are validated at save time and rendered deterministically using only `{type}`, `{brand}`, `{colour}`, `{size}`, exactly one `{seq:n}`, and constant letters/digits/dashes.
- **Acceptance criteria:**
  - Missing, doubled, or out-of-range `{seq:n}` is rejected.
  - Unknown tokens, unclosed braces, spaces, and special characters in constant text are rejected.
  - Attribute fragments are uppercase alphanumeric; whitespace and punctuation are removed.
  - Letters `O` and `I` are dropped where stripping leaves a nonempty fragment, avoiding visual confusion with digits `0` and `1`.
  - Seeded colour-master names use their curated ambiguity-free colour codes.
  - A long fixed template earns a warning, not a hard failure.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `api/tests/unit/services/sku-template.test.js`.

### `SKU-003`: Installation-local sequence lanes with collision burn-and-retry

- **Status:** `verified`
- **Requirement:** Sequence allocation is installation-local and atomic; generated values are checked against active items in the current license/branch before use.
- **Acceptance criteria:**
  - `sku_scheme_counters` lanes are keyed by `(license, branch_id, scheme_id)` and are not synchronized as shared counters.
  - Concurrent generation in one installation never returns the same sequence twice.
  - Two installations holding the same synchronized scheme do not overwrite each other's local lane.
  - A collision with an existing item burns that sequence and retries; repeated collisions fail loudly after the bounded retry count instead of reusing a SKU.
  - A collision in another branch or license does not block generation.
  - Lane seeding never rewinds an existing high-water mark.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `api/tests/sku-scheme-migration.integration.cjs`.

### `SKU-004`: Deterministic scheme identity and checkpoint-visible configuration writes

- **Status:** `implemented`
- **Requirement:** Shared scheme configuration uses deterministic logical IDs where the logical target key is stable, and every create/update/delete carries the synchronization metadata needed by checkpointed replication.
- **Acceptance criteria:**
  - The business default and stable subcategory override IDs derive deterministically from license, branch, and logical target.
  - Independent creation of the same logical default converges on the same document ID rather than two rows.
  - Scheme rows carry `del_status`, `created_date`, and `updated_date` when created.
  - Updates and deletions stamp `updated_date`; deletion is a tombstone (`del_status: 1`, `active: false`, `deleted_date`, `deleted_by`) rather than a bare hard delete.
  - Recreating a deleted logical override resurrects the same logical row rather than leaving parallel duplicates.
  - `GET /api/items/skuSchemes` never performs a checkpoint-visible write.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `api/tests/sku-scheme-migration.integration.cjs`.
- **Unverified boundary:** live cloud-to-till, till-to-cloud, and till-to-till delivery cannot be executed from this public checkout because Gateway/sync-agent are separately delivered private components. Collection classification alone is not treated as proof of delivery.

### `SKU-005`: Blank-only generation that never overwrites typed identifiers and never guesses item type

- **Status:** `verified`
- **Requirement:** Generation fills only blank SKU/barcode fields. A typed or scanned identifier always wins. Structured item type is used when explicitly supplied; ordinary creation does not infer it from the item name.
- **Acceptance criteria:**
  - No standalone generation probe can burn a sequence without an item/review write behind it.
  - Ordinary item creation preserves typed SKU and barcode values and records them as operator identifiers.
  - When generation consent is enabled, blank fields are filled and provenance is recorded as `generated-internal`.
  - When consent is absent or disabled, no identifier is generated.
  - An explicit item-type id or exact type name resolves scheme precedence; an ordinary item name such as `Bra White 32-C` is not parsed as a type declaration.
  - Generation failure never prevents the item write; the existing branch-unique numeric fallback remains available.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `api/tests/fixtures/item-barcode-validation.cjs`.

### `SKU-006`: Fixed routes mounted before legacy `/items/:id` with endpoint-specific authentication

- **Status:** `verified`
- **Requirement:** Fixed SKU/identifier paths are never swallowed by the legacy parameterized item route, while public item endpoints remain reachable without a router-wide authentication guard.
- **Acceptance criteria:**
  - `/items/skuSchemes`, `/items/repair-legacy-skus`, and `/items/internalIdentifierSettings` are registered before legacy `/items/:id`.
  - Each fixed endpoint applies `protect` individually.
  - The shared `/items` mount does not apply a blanket guard that would break public kiosk/QR/mobile item endpoints.
  - Operational validation errors carry their intended HTTP status through the central error handler rather than becoming generic 500s.
- **Verification:** `api/tests/sku-schemes-route.cjs`; `api/tests/unit/utils/branch-access-errors.test.js`.

### `SKU-007`: Inventory Settings SKU scheme and identifier management with correct permissions

- **Status:** `verified`
- **Requirement:** SKU schemes and internal identifier consent live in Inventory Settings, not the Features switch grid. Item-read operators can understand the active policy; only branch-write administrators change scheme or consent configuration. The controls use Posnic's normal settings information density and single page-level action bar rather than feature-specific duplicate actions.
- **Acceptance criteria:**
  - Inventory Settings contains exact nested destinations for **Item identifiers** and **SKU schemes**.
  - Universal search finds those exact nested destinations by their labels and common operator phrases.
  - Choosing either result opens Settings → Inventory and activates the correct nested tab without submitting anything.
  - The destinations are hidden from a user without item read permission.
  - Scheme editing, override creation/removal, and consent saving are disabled when the API says the user cannot manage them.
  - The default template preview updates as the operator types.
  - Identifier consent has no inner Save button. It is saved by the same Core Settings bottom Save action as the other settings on the page, and Reset reloads the stored consent.
  - An unrelated Core Settings save never writes stale or default identifier consent; consent is included only after the operator changes one of its controls.
  - Inline explanatory copy is limited to decision-critical consequences; longer template rules sit behind a compact disclosure rather than a documentation-length card.
- **Verification:** `tests/catalog-seeding-settings.test.js` (nested settings destinations, no inner Save, read-only controls, template preview); `tests/settings-save-routing.test.js` (bottom-save dirty-consent payload and unrelated-save preservation); `api/tests/unit/controllers/settings.controller.test.js` (the legacy bottom-save route refuses identifier-consent writes without branch-write); `tests/universal-search.test.js` (exact nested navigation and permission hiding); 2026-12-18 browser QA: concise copy, collapsed template rules, bottom Core Settings Save/Reset, no duplicate inner Save, and exact Settings/search navigation verified.

### `SKU-008`: One forward migration creating correct defaults, indexes, timestamps, and local lanes

- **Status:** `verified`
- **Requirement:** Migration `005` is forward-looking for production databases that did not previously contain SKU schemes. It creates integrity backstops and correct default configuration without inferring consent to generate identifiers.
- **Acceptance criteria:**
  - Branches that already have item types receive one catalog-default business scheme with the correct `{type}-{brand}-{colour}-{size}-{seq:3}` template.
  - The row is checkpoint-visible (`del_status: 0`, `created_date`, `updated_date`) and deterministic.
  - Partial unique indexes backstop one default per branch and one override per logical target.
  - Local sequence lanes are seeded once and never rewound on re-run.
  - The migration is idempotent.
  - It never writes `inventory_internal_identifiers` or otherwise opts a branch into generation.
- **Verification:** `api/tests/sku-scheme-migration.integration.cjs`.

### `SKU-009`: Operator-reviewed numeric SKU and missing-barcode repair workflow

- **Status:** `verified`
- **Requirement:** Existing items with bare legacy integer SKUs or system-generated typeless numeric SKUs can be repaired only through an explicit row-by-row operator review; the same reviewed rows can have missing internal barcodes filled. Repair never rewrites manufacturer or operator identifiers silently, and the operator can reject or replace the software-generated suggestion before anything is written.
- **Acceptance criteria:**
  - Barcode filling is part of the branch-scoped reviewed repair batch and capped per call.
  - Existing barcodes are reported unchanged, not rewritten.
  - Eligible SKU rows are unpadded bare legacy integer fallbacks, plus zero-padded numeric sequence renders only when provenance identifies them as `generated-internal`; padded or otherwise valid operator-typed/manufacturer codes are excluded and covered by regression tests.
  - Repair dry-run is a read-only `GET`, writes nothing, and does not increment or reserve a sequence lane; direct page load must not require an application-wide CSRF write retry.
  - Review opens as a dedicated full-page batch screen at `items/sku-review`, not as a small embedded settings table, so large batches have the full content width, vertical table scrolling, and a persistent action bar.
  - The review shows every eligible row up to the call cap with current SKU, inferred type where available, missing-barcode state, and the expected generated replacement SKU under the active scheme.
  - The batch screen provides row filtering plus bulk check/uncheck controls for SKU relabeling and barcode filling; filtering never discards the decisions already made on hidden rows.
  - Expected SKUs are non-mutating predictions, visibly labeled as expected rather than guaranteed; confirmation rechecks the live sequence and collision state.
  - Because legacy rows have no structured item type, leading-name type inference may be used only in this reviewed repair flow; the inferred type is shown in the preview.
  - A row whose type cannot be inferred is not silently treated as fixed by another typeless numeric render. It is marked typeless, and the operator can supply a replacement SKU or leave its SKU unchanged.
  - Each row has an explicit SKU relabel choice. The operator can uncheck SKU relabeling while still allowing a missing barcode to be filled.
  - Each relabeled row shows an editable replacement SKU defaulting to the expected generated value. An edited value is treated as operator input, must be nonblank when relabeling is selected, must be unique among active items in the license/branch and within the repair batch, and records provenance `operator`.
  - Unedited generated replacements record provenance `generated-internal`; generated barcodes record provenance `generated-internal`.
  - Confirm is required before any write. Confirmation accepts the row decisions server-side, ignores rows outside the eligible branch-scoped set, re-reads rows inside the write lock, and makes writes conditional so a concurrent operator edit or synchronized value wins over repair.
  - The confirmation response reports final actual SKU/barcode outcomes per row, including skipped, unchanged, failed, and repaired rows.
  - Universal search registers the exact **Numeric SKU review** destination with item-write permission; choosing it opens the batch screen without submitting anything.
  - Cancel/Back leaves the batch screen without writes and returns the operator to Item identifiers.
  - Leaving the screen with edited row decisions asks before discarding them.
  - When the batch cap applies, a completed batch keeps its outcome visible and offers a direct next-batch review action.
  - The repair entry in Item identifiers is hidden when no eligible rows exist.
- **Verification:** `api/tests/identifier-repair.integration.cjs` (dry-run no-write/no-lane-use, exact preview/apply sequence without concurrent writes, generated-typeless refusal without lane consumption including branded typeless rows, width-8 generated numerics, valid operator-code exclusion, concurrent-edit-wins behavior, cross-tenant decision exclusion, manual uniqueness, barcode-only and per-row decisions); `tests/catalog-seeding-settings.test.js` (dedicated route, filtering preserving hidden decisions, bulk controls, typeless manual choice, discard confirmation, next-batch reload); `tests/multipart-uploads-csrf.test.js` (safe preview GET authorizes the later confirm write; ordinary first writes are not automatically replayed); `tests/universal-search.test.js` (item-write search registration); 2026-12-18/19 browser QA summarized in §5.9.

### `SKU-010`: Default catalog SKU pattern `{type}-{brand}-{colour}-{size}-{seq:3}`

- **Status:** `verified`
- **Requirement:** The committed business catalog and migration-created default use `{type}-{brand}-{colour}-{size}-{seq:3}` unless a branch administrator deliberately changes it.
- **Acceptance criteria:**
  - Fresh migration materializes that catalog default, not a hard-coded shorter fallback.
  - Catalog seeding after startup materializes the same default in the same write path.
  - Unique catalog item-type codes remain suitable for `{type}` prefixes.
  - If a caller supplies no structured item type, `{type}` is honestly blank rather than guessed.
- **Verification:** `api/tests/sku-scheme-migration.integration.cjs`; `tests/setup-catalog-scope.test.js`; `api/tests/fixtures/item-barcode-validation.cjs`.

### `SKU-011`: Blank optional attribute omission verified and made visible to operators

- **Status:** `verified`
- **Requirement:** Blank optional attributes are omitted cleanly from rendered SKUs, and operators can see that behavior before relying on it.
- **Acceptance criteria:**
  - Blank brand/colour/size never leaves doubled, leading, or trailing dashes.
  - With every optional attribute blank, the render still contains `{type}` where available and the sequence.
  - The SKU schemes settings tab explains the behavior and shows a live blank-brand example.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `tests/catalog-seeding-settings.test.js`.

### `SKU-012`: Soft 16-character length guidance, predictable readable rendering, and sale-time findability

- **Status:** `verified`
- **Requirement:** Sixteen characters remains scanning-density guidance, not a hard cap. Rendering stays predictable and human-readable; it must not rewrite long values into cryptic dashless or vowel-stripped forms merely to fit the guideline.
- **Acceptance criteria:**
  - SKUs longer than 16 characters still generate, save, and sell, with a warning rather than rejection.
  - `{type}` and `{seq:n}` are never compressed away.
  - Attribute caps are stable and predictable: brand 4, colour 4, size 5; no adaptive vowel stripping or separator removal occurs.
  - Existing saved SKUs are never rewritten by renderer changes.
  - Default sale search can find a generated SKU and generated barcode through the real repository query path.
  - No sale-search brand indexing or other cross-module search expansion is required by this slice.
- **Verification:** `api/tests/sku-schemes.integration.cjs`; `api/tests/unit/services/sku-template.test.js`; `api/tests/fixtures/item-barcode-validation.cjs`.

## 3. Non-goals

- Persisting `item_type` or structured variant attributes on ordinary item records.
- A business-catalog item-type selector in normal Add Item.
- Supplier style-code capture, supplier SKU preservation, packaging (`BOX`/`PCS`), HSN/GST pricing, or rapid matrix/variant purchase intake.
- Inferring item type, colour, size, brand, supplier style, or variant structure from inconsistent item names during ordinary creation.
- Sale-search brand indexing or changes to sales search field behavior.
- Adaptive SKU compression, vowel stripping, or dash removal to force values under 16 characters.
- Guaranteed cross-till SKU uniqueness while installations are offline from one another.
- Automatic rewriting of existing SKUs or barcodes.
- Treating collection-list matching as proof of live Gateway/sync-agent delivery.

## 4. Open questions

None for this slice.

---

## 5. As-built reference

### 5.1 Resolution order

For a requested item type, `resolveScheme` in `api/src/services/sku-schemes.js` uses:

1. active item-type override, only while that item type itself is active;
2. active subcategory override for the type's `subcategory_id`;
3. active business default (`item_type` and `subcategory_id` both null).

The type's own `code` supplies `{type}` even when a wider scheme supplies the template. Tombstoned schemes are excluded. `GET` list routes read existing rows only. Where no default has been materialized yet, the list presents the deterministic catalog default virtually so the operator can review it; migration, catalog seeding, generation, and explicit settings writes materialize it on write paths.

### 5.2 Template language

Implemented by `api/src/services/sku-template.js`.

| Segment    | Meaning                     | Fragment rule                                                                     |
| ---------- | --------------------------- | --------------------------------------------------------------------------------- |
| `{type}`   | item type code              | ambiguity-stripped alphanumeric code                                              |
| `{brand}`  | `attributes.brand`          | uppercase alphanumeric, max 4 chars                                               |
| `{colour}` | `attributes.colour`         | seeded colour-master code when recognized, otherwise uppercase alphanumeric max 4 |
| `{size}`   | `attributes.size`           | uppercase alphanumeric, max 5 chars                                               |
| `{seq:n}`  | installation-local sequence | zero-padded to width `n`, width 1-8                                               |

Constant text may contain only letters, digits and dashes. Templates require exactly one `{seq:n}`. Unknown tokens are rejected. Blank attribute segments collapse cleanly. Output over 16 characters produces a warning string, not an error.

Example:

```text
template:   {type}-{brand}-{colour}-{size}-{seq:3}
type code:  SHT
attributes: { brand: 'Nike', colour: 'Navy', size: 'M' }
sequence:   7
SKU:        SHT-NKE-NV-M-007
```

A longer garment value remains readable, for example `BRA-AMAN-WH-32C-001`; it is not rewritten to a cryptic compressed form.

### 5.3 Data model

#### `sku_schemes` — synchronized branch configuration

Rows carry deterministic `_id`, `license`, `branch_id`, logical target fields, `template`, `active`, `seeded_by`, `del_status`, audit user fields where available, `created_date`, `updated_date`, tombstone fields when removed, and legacy embedded `next_seq` (inert after lane seeding but retained for mixed-version reads/high-water seeding).

#### `sku_scheme_counters` — installation-local sequence lanes

Keyed by `(license, branch_id, scheme_id)` with `next_seq`, `seeded_from`, `created_date`, `updated_date`. Classified `local` in `api/src/sync/collections.json` to avoid last-writer-wins counter clobbering across offline tills.

#### Item provenance

Generated/operator identity is stored per field in `items.identifier_provenance` as `generated-internal` or `operator` where the create/repair path knows it.

### 5.4 API contracts

Mounted through `api/src/routes/sku-schemes.routes.js` at `/items` before legacy `/items/:id`, with per-endpoint `protect`:

- `GET /api/items/skuSchemes` (item read) — returns `{ schemes, itemTypes, defaultScheme, canManage }`; read-only. `defaultScheme` may be the deterministic virtual catalog default before the first write materializes it.
- `POST /api/items/skuSchemes` (branch write) — creates one item-type or subcategory override; duplicate targets and copies of the default are refused.
- `PUT /api/items/skuSchemes/:id` (branch write) — updates `{ template, active }` after validation.
- `DELETE /api/items/skuSchemes/:id` (branch write) — tombstones an explicit override and folds its local sequence high-water mark into the lane of the scheme that inherits the type.
- `GET /api/items/internalIdentifierSettings` (item read) — reads explicit branch consent `{ enabled, generate_sku, generate_barcode }` and whether the operator can manage it; absent values normalize off. Consent is written through Posnic’s existing Core Settings bottom-save route, which refuses this key without branch-write permission.
- `GET /api/items/repair-legacy-skus` (item write) — read-only dry-run returning row identity, inferred type, typeless/system-generated state, barcode state, and expected replacement without writing or consuming lanes. Its response also supplies the CSRF token needed by a directly loaded page before any write.
- `POST /api/items/repair-legacy-skus` (item write) — writes only with `confirm: true`; accepts per-row `{ relabel_sku, fill_barcode, sku_mode, sku }` decisions and reports final outcomes. The browser workflow is the dedicated `items/sku-review` batch screen.

### 5.5 Ordinary item creation and consent

`api/src/repositories/item.repository.js` composes generation inside the existing item-create write lock. When the branch policy is explicitly enabled:

- blank SKU renders through the resolved scheme;
- blank barcode receives a random internal `2`-prefixed eight-digit value checked against primary and alternate barcodes;
- typed values always win;
- explicit `item_type`/`item_type_id` and structured `attributes` are honored;
- no type is inferred from the item name;
- generation failure is nonblocking and leaves the legacy branch-unique numeric fallback path available.

The branch policy lives on the synchronized `branches` document and is checked server-side on every create.

### 5.6 Migration and schema version

`API_SCHEMA_VERSION` is **6**. Migration `005-sku-scheme-backstops`:

- normalizes any unreleased experimental ObjectId `item_type` values defensively;
- creates best-effort partial unique indexes for default/item-type/subcategory rows and the unique counter-lane index;
- creates one catalog-default scheme for branches with existing item types;
- stamps checkpoint metadata;
- seeds local lanes from embedded high-water marks with `$setOnInsert`;
- never writes generation consent.

### 5.7 Sync classification and known limitations

Public POS classification: `sku_schemes` (`branch`), `item_types` (`branch`), `items` (existing branch lane), and `sku_scheme_counters` (`local`). Live Gateway/sync-agent delivery is outside this checkout and remains unverified here.

Known limitations:

- Two independently offline installations can still mint colliding SKUs before convergence. Local lanes remove systematic counter clobbering; they cannot coordinate independent offline catalogs.
- The write lock is process-local. Atomic Mongo lane updates and the unique lane index are the cross-process backstop for generated sequences; manual replacement SKU uniqueness still relies on the same pre-write check ordinary item creation uses.
- Item-type override convergence is bounded by item-type identity convergence; deterministic scheme IDs cannot make independently created random item-type rows become one logical type.
- Normal Add Item cannot supply a persisted structured item type yet, so its generated `{type}` segment is blank unless a type-aware caller supplied one. Such a system-generated typeless numeric SKU is reviewable under reopened SKU-009 only when provenance proves it was generated internally; the repair flow cannot infer a meaningful type where the item name does not start with one.
- Live sale UI verification and live sync-device verification are separate operational evidence, not implied by unit/integration tests.

### 5.8 Tests

- `api/tests/unit/services/sku-identifiers-integration.test.js` — normal Jest regression wrapper for the Mongo-backed node:test suites below.
- `api/tests/sku-schemes.integration.cjs` — template validation, resolution, seeding, atomic allocation, collisions, cross-license/branch boundaries, tombstones, lane inheritance, permissions, no-write GETs.
- `api/tests/sku-schemes-route.cjs` — route ordering/authentication shape.
- `api/tests/sku-scheme-migration.integration.cjs` — migration correctness, idempotency, unique indexes, no consent backfill.
- `api/tests/internal-identifier-settings.integration.cjs` — consent read defaults and branch-write management visibility.
- `api/tests/identifier-repair.integration.cjs` — legacy dry-run/confirm, barcode filling, conditional locked writes, concurrent-edit and tenant-boundary behavior, provenance.
- `api/tests/fixtures/item-barcode-validation.cjs` — ordinary item creation consent, typed preservation, no name inference, generated provenance, real sale-search findability.
- `api/tests/unit/services/sku-template.test.js` — validation/rendering unit coverage.
- `api/tests/unit/utils/branch-access-errors.test.js` — operational HTTP status propagation and malformed-context fail-closed behavior.
- `tests/setup-item-types-attributes.test.js` — effective templates and attribute field presentation.
- `tests/setup-catalog-scope.test.js` — tenant isolation and catalog-seeding scheme materialization.
- `tests/catalog-seeding-settings.test.js` — executable DOM coverage of catalog seeding, SKU scheme editing, permissions, consent controls, and the dedicated reviewed repair screen.
- `tests/universal-search.test.js` — exact nested universal-search destinations, numeric-review registration, permissions, and activation behavior.
- `tests/multipart-uploads-csrf.test.js` — reflected-CSRF behavior: sign-in retry remains narrow, safe repair preview GETs authorize later confirm writes, ordinary first writes are not automatically replayed, and multipart uploads are not replayed.

### 5.9 Recorded local browser QA

2026-12-17 local browser-instance QA on this branch covered first-run setup, catalog seeding, default-off identifier consent, consent persistence, default-template preview and blank-brand rendering, override add/remove, exact universal-search navigation, blank versus typed item identifiers, sale lookup, and legacy repair dry-run/confirm. Observed examples included generated blank-field SKU `001` with internal barcode `20198449`, typed identifiers `TYPED-SKU-77`/`76543210` preserved, and reviewed legacy SKU `3` relabeled to `BRA-002` with barcode `26526844`. The recording and screenshots are review artifacts attached to the pull-request evidence rather than repository fixtures.

2026-12-18 browser QA covered the dedicated `items/sku-review` screen after hard refresh/direct load, settings entry, universal-search entry, filtering with hidden-row decisions preserved, bulk controls, manual typeless replacement, barcode-only repair, Back/Cancel without writes, final outcomes, and database provenance. A batch with typeless rows before an inferred Bra row showed and then wrote exactly `BRA-010` (no preview inflation); `005` became operator-provenance `MANUAL-RETEST-010`; barcode-only rows `011`-`018` kept numeric SKUs and received generated-internal barcodes; padded operator `006` and typed `TYPED-SKU-77` stayed excluded and unchanged. The final copy check found one batch-level typeless hint with zero repeated per-row warnings.

2026-12-19 non-mutating browser verification of the final CSRF correction hard-refreshed/direct-loaded `items/sku-review` twice and rendered ten review rows through `GET /items/repair-legacy-skus` with HTTP 200. There was no preview `CSRF_TOKEN_MISMATCH`, retry loop, persistent 403, repair POST, or item mutation; universal search still opened the exact Numeric SKU review screen.

Exact numeric barcode input in New Sale was recognized as a scan and auto-added the item to the cart; the cart was reset and no sale was completed. That behavior is existing sale-entry scan behavior, not SKU generation evidence. Live Gateway/sync-agent delivery, cross-till synchronization, hardware scanners, label printing, payment completion, restricted-user browser QA, and the pre-existing client-error beacon/transparent-pixel console noise remained outside this public-checkout SKU-slice verification.
