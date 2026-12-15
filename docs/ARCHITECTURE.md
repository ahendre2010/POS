# Architecture

This document now has two layers:

1. the **fork-added retail onboarding architecture** — the parts this fork adds or deliberately rewires on top of upstream Posnic;
2. the upstream runtime shape that still carries those parts.

For the file-by-file divergence inventory, use [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md). For ownership, tests, sync status and limitations per feature module, use [FORK_MODULES.md](FORK_MODULES.md). This document explains how the pieces fit; it does not duplicate those registries.

Feature-level specifications and requirement tracking follow [SPEC_WORKFLOW.md](SPEC_WORKFLOW.md) and live in [specs/](specs/):

- [startup-wizard.md](specs/startup-wizard.md) (`SW-###`)
- [business-catalog.md](specs/business-catalog.md) (`BC-###`)
- [sku-schemes.md](specs/sku-schemes.md) (`SKU-###`)
- [purchase-intake.md](specs/purchase-intake.md) (`PI-###`)
- [receiving-pricing.md](specs/receiving-pricing.md) (`RP-###`)
- [bulk-item-add.md](specs/bulk-item-add.md) (`BA-###`)
- [hsn-gst.md](specs/hsn-gst.md) (`HSN-###`)

## 1. Fork module map

### Server-side services

| Service/module                                     | Responsibility                                                                              | Main consumers                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `api/src/services/install-wizard.service.js`       | First-run orchestration, setup idempotency, catalog/scheme/receipt/GSTIN post-install steps | `install.controller.js`                      |
| `api/src/services/business-catalog.js`             | Static taxonomy loading, additive seeding, seeded/new-type inspection                       | wizard, setup controller                     |
| `api/src/services/sku-template.js`                 | Parse/validate/render SKU templates                                                         | SKU service, validation middleware, settings |
| `api/src/services/sku-schemes.js`                  | Scheme seeding, resolution, create/update/list, SKU generation                              | setup UI, intake engine, batch writes        |
| `api/src/services/sku-sequence-lanes.js`           | Installation-local sequence counters                                                        | SKU generation, migration 005/006            |
| `api/src/services/sku-scheme-identity.js`          | Deterministic logical scheme ids                                                            | scheme creation/wizard/migrations            |
| `api/src/services/identifier-repair.js`            | Operator-invoked missing-barcode generation and legacy integer-SKU relabeling               | `sku-schemes.routes.js`, settings/label UI   |
| `api/src/services/purchase-intake.js`              | Canonicalize supplier rows, match catalog, preview/commit, PO creation orchestration        | purchase-order routes                        |
| `api/src/services/item-intake-batches.js`          | Batch item creation shared by purchase intake and bulk add                                  | purchase intake, items controller            |
| `api/src/services/intake-references.js`            | Exact category/unit/tax resolution for intake rows                                          | purchase intake, item batches                |
| `api/src/services/internal-identifiers.js`         | Random internal barcode/SKU candidates and collision checks                                 | item batch service                           |
| `api/src/services/internal-identifier-settings.js` | Branch internal-generation policy normalization/read/write                                  | settings, item batch service                 |
| `api/src/services/receiving-pricing.js`            | Validate-before-write and apply-after-write price updates                                   | receiving model/controller                   |
| `api/src/helpers/margin-pricing.js`                | One margin/markup implementation shared by server and browser bundle                        | receiving pricing UI/server                  |
| `api/src/services/hsn-codes.js`                    | In-memory HSN/SAC lookup and curated GST suggestions                                        | HSN controller, item form                    |

### Controllers and routes

| Route area                                                     | Fork-specific behavior                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/src/routes/install.routes.js`                             | Adds unauthenticated pre-setup `status`, `catalog`, `bootstrap-credentials`; protected `POST /install/wizard` beside legacy `/install/add`. |
| `api/src/routes/setup.routes.js`                               | Adds authenticated catalog tree, reseed and effective item-type endpoints.                                                                  |
| `api/src/routes/sku-schemes.routes.js`                         | Isolated router mounted at `/items` before legacy item `/:id` routes. Carries per-endpoint auth because the mount is shared.                |
| `api/src/controllers/purchase-orders.controller.js` and routes | Adds `/purchaseOrders/intake/preview` and `/purchaseOrders/intake/commit` before `/:id`; both require receiving write and item write.       |
| `api/src/controllers/items.controller.js`                      | Adds `/items/intake-batches`, returning the batch contract with explicit 200/400/500 mapping.                                               |
| `api/src/routes/hsn.routes.js`                                 | Adds authenticated `/hsn/search` and `/hsn/rate-suggestion`.                                                                                |
| `api/src/controllers/receivings.controller.js`                 | Extends receiving authorization so `price_updates` also requires item write.                                                                |

### Frontend modules

| Module/page                                                                                        | Responsibility                                                                                                                                       |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frontend/setup.html` + `frontend/static/script/js/setup-wizard.js`                                | Five-step first-run wizard, dropdowns, catalog tree, scheme editor, payload construction, beforeunload, replay/retry UX.                             |
| `frontend/static/script/js/modules/js/intake_type_engine.js`                                       | Shared item-type/attribute/SKU-generation engine for intake surfaces. It never writes items and never owns consent.                                  |
| `frontend/static/script/js/modules/js/purchase_intake.js` + `frontend/modules/purchaseOrders.html` | Typed/paste supplier intake grid, paste parsing, scanner Enter flow, review decisions, idempotent batch id behavior, label/receiving follow-through. |
| `frontend/static/script/js/modules/js/quick_items.js` + `frontend/modules/quick_items.html`        | Bulk item grid and legacy quick-add fallback; generation consent, mirror behavior, batch retry semantics.                                            |
| `frontend/static/script/js/modules/js/item-settings-report.js` + inventory settings markup         | Business catalog and SKU scheme settings tabs. Settings live here, not on a Features card.                                                           |
| `frontend/static/script/js/modules/js/receiving_add.js` + receiving panel markup                   | Receiving pricing suggestions, explicit operator consent and price-update payload collection.                                                        |
| `frontend/static/script/js/modules/js/items.js`                                                    | HSN typeahead, code validity, price-aware GST panel and explicit apply button.                                                                       |
| `frontend/pages_css_js_map.json` entry for `../api/src/helpers/margin-pricing.js`                  | Browser receives the server margin helper verbatim; there is no second implementation to drift.                                                      |

## 2. Shared intake type engine extraction

The engine extraction is the key frontend architectural decision. Purchase intake and bulk item add both ask:

1. which item type is this row;
2. which attributes does its effective SKU scheme encode;
3. what SKU should be suggested;
4. which existing attribute values can be offered as datalist suggestions.

Without a shared module those questions would be implemented twice and drift. `intake_type_engine.js` therefore owns presentation and generation calls only. Its host supplies row elements, consent state and write behavior.

```
                 ┌─────────────────────────────┐
                 │ intake_type_engine.js       │
                 │ - load setup/item-types     │
                 │ - type select rendering     │
                 │ - attribute inputs          │
                 │ - generate-sku calls        │
                 │ - nonblocking failures      │
                 └──────────────┬──────────────┘
                                │
             ┌──────────────────┴──────────────────┐
             │                                     │
   purchase_intake.js                     quick_items.js
   supplier rows + review                 catalog rows + batch
             │                                     │
             └──────────────┬──────────────────────┘
                            │
                 server item/SKU services
```

The engine deliberately does **not** decide consent or write items. That separation preserves the product rule that generated identifiers are explicit and editable.

## 3. Scheme resolution pipeline

```
item type chosen
      │
      ▼
item-type override? ──yes──► use its template
      │ no
      ▼
subcategory override? ──yes──► use its template
      │ no
      ▼
active business default
      │
      ▼
installation-local sequence lane
      │
      ▼
render template fragments
      │
      ▼
branch-scoped SKU uniqueness check
   collision? burn sequence and retry
      │
      ▼
editable suggestion in browser
```

Configuration (`sku_schemes`) syncs as branch data. The counter (`sku_scheme_counters`) does not. Deterministic scheme ids make the same logical configuration converge; local lanes avoid last-writer-wins counter clobbering. This split is intentional and is documented in depth in [specs/sku-schemes.md](specs/sku-schemes.md).

## 4. Data-flow diagrams

### 4.1 Purchase intake commit chain

```
operator rows in browser
        │ canonical row keys + batch id
        ▼
POST /purchaseOrders/intake/preview
        │ validate + match + references, no writes
        ▼
review token + row statuses
        │ operator decisions / unchanged payload
        ▼
POST /purchaseOrders/intake/commit
        │ server re-runs preview, token must match
        ▼
shared license write lock
        │
        ├─► find existing PO by intake_batch_id
        ├─► reuse items by batch id + row key
        ├─► apply explicit attach/use-existing decisions
        ├─► item-intake-batches.createBatch for remaining creates
        │       │
        │       ▼
        │   item.repository write funnel
        │       available_quantity = 0
        │       suppress creation stock log
        │
        └─► purchase-order.repository creates one ordered PO
        ▼
row outcomes + PO id
        │
        ├─► optional labels, basis ordered
        └─► optional ordinary manual receiving overlay
```

There is no automatic stock write anywhere in this chain.

### 4.2 SKU generation chain

```
browser type/attributes
        │
        ▼
GET setup/item-types or cached engine metadata
        │ effective template + attribute fields
        ▼
POST /items/generate-sku        (blank target only)
        │
        ▼
seed/resolve scheme
        │
        ▼
find or seed local lane for scheme
        │ atomic $inc on local lane
        ▼
render {type}/{brand}/{colour}/{size}/{seq:n}
        │
        ▼
branch item uniqueness check
        │ collision -> next number, up to 25 attempts
        ▼
return sku + scheme id + sequence + warnings
        │
        ▼
browser fills editable blank field
        │
        ▼
final item write validates uniqueness again
```

Generation is a suggestion. The final write is still authoritative.

### 4.3 Catalog seeding chain

```
wizard step 3 or Inventory Settings
        │ selected subcategory ids
        ▼
POST /setup/seed-catalog   (wizard calls same service after install)
        │
        ▼
license-scoped write lock
        │
        ▼
read committed business-catalog.json version 3
        │
        ├─► exact-name categories: insert missing only
        ├─► Size/Colour variants: append missing values only
        └─► exact-name item_types: insert missing only
        ▼
counts and names returned
        │
        ▼
browser invalidates intake type cache / refreshes tree
```

Never-overwrite means operator edits survive reseeding. Additive means versioned catalog expansion can add rows without migrating old rows.

### 4.4 First-run wizard chain

```
setup.html
  │ status/catalog/bootstrap read-only calls
  ▼
POST /install/wizard with setup_id
  │
  ├─► replay setup_submissions first
  ├─► refuse new setup after completion
  ├─► resume branch if install half-finished
  ├─► legacy InstallService for fresh install
  │       └─► install_state lock + users/branch/defaults
  ├─► businessCatalog.applyCatalog
  ├─► skuSchemes.configureBusinessSchemes
  ├─► receipt print fields
  ├─► optional valid GSTIN
  └─► write setup_submissions WITHOUT recovery codes
```

The completion ledger is the resume/replay marker. Users existing is evidence, not the whole truth.

## 5. Integration points with upstream

[FORK_DIVERGENCE.md](FORK_DIVERGENCE.md) is the file-level inventory. At a design level, the fork extends upstream seams rather than replacing the runtime:

- The wizard adapts its payload onto the existing `register_*` install contract and calls the existing install service. It does not create a parallel user/branch writer.
- Purchase intake ultimately creates a purchase order through the existing purchase-order repository so numbering, validation and persistence conventions remain upstream-compatible.
- Item creation goes through the existing item repository/write funnel so normalization, inventory flags and branch scoping stay centralized.
- Receiving pricing rides on the existing receiving create/update model and permission middleware; it adds validate/apply phases rather than a parallel stock path.
- Bulk item add retains the legacy row-at-a-time fallback for older APIs during rolling upgrades.
- SKU route isolation exists because upstream `/items/:id` would otherwise swallow fixed routes.
- `branches`, `items`, `purchase_orders`, `receivings`, `categories`, `variants`, suppliers, units and taxes remain existing sync lanes; fork metadata travels inside those documents where possible.
- Collections that are strictly machine-local (`setup_submissions`, `install_state`, `sku_scheme_counters`) are deliberately excluded from sync with explanations in `api/src/sync/collections.json`.

## 6. Sync classification summary

The full authoritative file is `api/src/sync/collections.json`; do not fork this table into a second source of truth.

### Branch-scoped shared data relevant to this work

- `items` — final catalog items, SKU/barcode values, intake identity/provenance metadata;
- `purchase_orders` — intake-created orders and ordinary upstream orders;
- `receivings` — ordinary stock receiving records;
- `categories`, `variants`, `item_types` — seeded/operator taxonomy rows;
- `sku_schemes` — branch SKU configuration;
- suppliers/units/taxes use their existing lanes (`suppliers` branch, `unit` global, `grouptax` global).

### Global shared data

- `branches` — including branch settings such as internal identifier policy, print fields and GSTIN;
- `users`, `settings` — existing global lanes used by install/setup.

### Intentional installation-local data

- `sku_scheme_counters` — one sequence lane per scheme per installation; syncing would guarantee last-writer-wins re-collision;
- `setup_submissions` — first-run replay ledger meaningful only on the machine that ran setup;
- `install_state` — local first-install mutex;
- transient review tokens/browser consent state — never persisted as shared data at all.

The POS-side file being correct is not proof of end-to-end cloud delivery. The private Gateway and sync-agent are separate components outside this checkout; rollout must verify their collection lists, transport behavior and packaged agent together.

## 7. Concurrency and transaction boundaries

The central ordering primitive is the shared license-scoped write lock in `api/src/utils/item-barcodes.js`. These operations compose inside it:

- first-time scheme seeding;
- lane allocation;
- SKU collision retry;
- catalog seeding;
- intake idempotency lookup/reuse;
- batch item creation;
- purchase-order creation.

This gives deterministic ordering on one Node process. It is **not** a distributed lock. Some collections have best-effort migration indexes, but intake batch identity and parts of catalog matching still rely on process-local ordering. Multi-process API deployments sharing one tenant database remain a known limitation.

Most multi-write flows are sequenced rather than transactionally atomic:

- wizard install spans legacy install plus catalog/scheme writes;
- intake item writes plus purchase-order write can partially fail and therefore report `completed_row_keys`;
- receiving stock write precedes price apply.

This is why response contracts are explicit about partial outcomes instead of hiding them.

## 8. Testing architecture

### DOM harness (`tests/*.test.js`)

Node's built-in test runner plus JSDOM drives the **shipped HTML and shipped browser modules**:

- `tests/setup-wizard.test.js` loads `frontend/setup.html` and `setup-wizard.js`;
- `tests/purchase-intake.test.js` loads `frontend/modules/purchaseOrders.html`, `purchase_intake.js` and `intake_type_engine.js`;
- quick/bulk/settings/HSN tests follow the same pattern.

Only network/API calls are stubbed. Requests are captured field by field, so renamed DOM ids, wrong payload keys, unsafe Enter behavior or missing beforeunload protection fail locally. This is not visual/browser proof; it is a contract harness for the exact shipped DOM wiring.

### API integration harness (`api/tests/*.integration.cjs`)

These tests use `mongodb-memory-server` and the real MongoDB driver. They generally use real repositories/models and mock only sibling boundaries explicitly documented at the top of the test. Examples:

- purchase-intake tests mock the item batch boundary but use a real tenant database, barcode conflict rules and purchase-order repository;
- SKU tests exercise allocation/collision behavior against real collections;
- migration tests run migrations against dirty legacy-shaped fixtures;
- `qa-round5-guards.integration.cjs` locks regression behavior for realistic quantities, negative receiving quantities, over-receive protection and related guards.

### QA browser/review loops

The review history in `docs/review/round4-review.md` and the git log documents manual/assisted browser passes that exposed issues the harnesses initially missed: implicit form submission, hidden-column SKU visibility, paste ergonomics, stale typeahead caches, resume UX, numeric edge cases and error pinning. Their durable outcome is encoded back into DOM or integration regression tests. A manual observation should not remain the only protection when it can be automated.

### Verification hierarchy

When changing a feature, prefer in order:

1. focused DOM/API integration regression;
2. module-level tests listed in [FORK_MODULES.md](FORK_MODULES.md);
3. broader relevant suite locally;
4. packaging/runtime checks when files or dependencies move;
5. real device/browser verification only for behavior the harness cannot prove.

## 9. Upstream runtime context

The underlying Posnic shape remains local-first:

```
┌─────────────────────────────────────────────────────────┐
│ Electron desktop app, one machine                       │
│                                                         │
│ main.js ── starts ──┬── bundled MongoDB process         │
│                     ├── in-process Express API          │
│                     └── optional sync-agent             │
│                                                         │
│ BrowserWindow ── HTTP ──► API ── driver ──► MongoDB     │
└──────────────────────────┬──────────────────────────────┘
                           │ optional cloud connection
                           ▼
                    sync-gateway / tenant database
```

Important upstream constraints still apply:

- The API runs in the Electron main process rather than as a separate service.
- MongoDB is bundled and supervised locally.
- API/Mongo ports are derived per installation and persisted; modules must not read port environment variables at module scope.
- `build.files` is an allowlist; new runtime dependencies/files must be packaged intentionally.
- Persisted field names cross sync and installed-client boundaries. Do not casually rename them.
- Legacy plural/singular and route aliases exist for compatibility; new fork routes must not break them.

For the rest of upstream architecture, read the upstream baseline files and [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md) together. The divergence document is the maintenance boundary: it tells you what is deliberately changed here and therefore what needs care during rebase.

## 10. Maintenance rules implied by this architecture

1. Before implementing new behavior, add an `open` requirement with acceptance criteria to the owning spec in `docs/specs/` (see [SPEC_WORKFLOW.md](SPEC_WORKFLOW.md)), and reference its requirement ID in implementation commits.
2. If a module changes, update [FORK_MODULES.md](FORK_MODULES.md) in the same commit.
3. If an upstream file is extended further, update [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md) in the same commit.
4. If a persisted field/collection changes, review `api/src/sync/collections.json` and state the sync decision.
5. If behavior changes, update requirement status and the as-built reference in the owning `docs/specs/` file in the same commit.
6. If a QA/browser loop finds a behavior not covered by tests, encode a regression where practical before calling the fix finished.
