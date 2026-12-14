# Round 4 senior-engineer review

Review target: fork delta from upstream base `389484f708b94d9c12a6596f2253f0ab97808e7b` to branch `review/senior-solid`, with emphasis on purchase intake, bulk item intake, SKU schemes, business catalog seeding, the install wizard, and their frontend flows.

This report lists defects and smells **not fixed on the reviewed branch**. It is not a rework commit. `docs/FORK_MODULES.md` is the standing module registry; `docs/UPSTREAM_MAINTENANCE.md` is the rebase/release strategy.

## Architecture grades

| Module/component | Grade | One-line justification |
| --- | --- | --- |
| `api/src/services/purchase-intake.js` | C | Correct invariants and review/idempotency seams, but 958 lines mix canonicalization, matching, validation, reference resolution, item creation, order assembly and recovery. |
| `api/src/services/item-intake-batches.js` | C | A recognizable batch write boundary with validation-before-write and row identity, though it still couples directly to `BaseModel`, repositories and the global write lock. |
| `api/src/services/sku-schemes.js` | C | Focused template domain, but one module owns parsing, persistence, seeding, permissions, route handlers, generation and sequence lanes. |
| `api/src/services/business-catalog.js` | C | Clear seeding responsibility and useful db injection, weakened by direct multi-collection writes, hidden static cache and non-transactional partial states. |
| `api/src/services/install-wizard.service.js` | C | Cohesive first-run orchestration with deliberate ledger semantics; complexity comes from composing legacy install, catalog, print and recovery behavior. |
| `frontend/static/script/js/modules/js/purchase_intake.js` | C | Server authority is respected, but the 1,063-line browser module is a state/DOM/network/generation/review/label god-module. |
| `frontend/static/script/js/modules/js/quick_items.js` | C | Legacy quick-add, bulk paste, batch fallback, reference resolution and generation controls all share one 1,074-line procedural module. |
| `frontend/static/script/js/setup-wizard.js` | B | Focused five-step vanilla-DOM page with test seams; still owns reference loading, credentials, state and presentation procedurally. |
| `api/src/helpers/margin-pricing.js` | A | Small pure arithmetic/policy helper shared verbatim by server and client with no hidden state. |
| `api/src/services/receiving-pricing.js` | C | Clear two-phase validation/application idea, but it crosses controller, giant model and giant repository with subtle write-ordering/scope risk. |
| `api/src/services/hsn-codes.js` | B | Narrow offline reference lookup/rate service with good pure seams, limited by hidden cache and a misleading exact-only `lookup` helper. |
| `api/src/services/intake-references.js` | B | Small explicit resolver shared by intake paths, with limited hidden data-sharing coupling and a sequential call shape. |
| `api/src/services/internal-identifiers.js` | A | Narrow candidate generation/normalization with injectable collection access; the global write lock is used as a contention guard rather than domain logic. |
| `frontend/static/script/js/core/shelf-labels.js` fork additions | C | Quantity-basis and injected-entry helpers are tested, but they extend a singleton wizard that already owns DOM, paging, networking and printing. |
| Upstream-touching `item.repository.js` / `receiving.model.js` changes | C | The changes use upstream conventions and centralized write paths, but they deepen already enormous god-objects rather than creating narrower policy objects. |

## Priority findings

Nineteen findings: five P1, ten P2 and four P3. P1 means security/data-integrity or core workflow breakage; P2 means important correctness/operational debt with a narrower trigger; P3 means performance, consistency or maintenance hygiene.

### P1 - Private-network IPv6 clients can receive bootstrap credentials

**Where:** `api/src/controllers/install.controller.js:192-202`

`bootstrapCredentials` correctly avoids `req.ip` and refuses `X-Forwarded-For`, but then treats every unique-local IPv6 address (`fc00::/7`) as loopback:

```js
/^(fc|fd)[0-9a-f]{0,2}:/i.test(peer)
```

ULA is private LAN addressing, not loopback. A browser on another machine in a ULA network can be accepted as “this machine” before setup and receive the install key/secret. The in-code comment even says these are private-LAN forms, which contradicts the endpoint's machine-local contract.

**Why it matters:** first-run credentials are the keys to creating the first shop/admin. This is a security boundary, not a convenience check.

**Suggested fix shape:** accept only `::1` and IPv4 loopback by default. If a directly served non-loopback local interface must be supported, compare the peer against actual local interface addresses explicitly and keep the proxy refusal; never treat the whole ULA range as loopback. Add a regression test using an `fd00::...` remote address.

### P1 - Idempotency is only process-local; there are no database uniqueness backstops

**Where:** `api/src/utils/item-barcodes.js:54-78`, `api/src/services/item-intake-batches.js:225-236`, `api/src/services/purchase-intake.js:706-720` and `api/src/services/purchase-intake.js:840-879`

The retry design depends on `withWriteLock`, a `Map` of promises inside one Node process. That orders writes on one desktop/API process, but it does nothing across two cloud processes, workers, or horizontally scaled instances sharing the same tenant database. There is no unique partial index for:

- item `(license, branch_id, intake_batch_id, intake_row_key)`;
- purchase order `(license, branch_id, intake_batch_id)`.

Two simultaneous first commits on different processes can pass the “find existing” checks and duplicate the same reviewed row/order.

There is a second idempotency hole even in one process: the stored item records only `intake_batch_id` and `intake_row_key`, not a canonical payload fingerprint. At `api/src/services/item-intake-batches.js:396-407` an existing key is intentionally returned without comparing the retried row content. A direct bulk-intake caller that reuses a batch/row key with a changed name, barcode or price receives “existing” for the original item rather than a key-conflict error. Purchase intake's review token protects its own commit payload, but the standalone batch API does not have that binding.

**Why it matters:** the feature's central promise is retry-safe exactly-once identity. A deployment topology change silently invalidates it, and a mutated retry can be misreported as the row the caller intended.

**Suggested fix shape:** add partial unique indexes for the idempotency keys, handle duplicate-key errors by re-reading and returning the existing row/order, and keep the process-local lock as a latency/contention optimization rather than the correctness mechanism. Store a canonical row hash with intake identity and reject same-key/different-payload retries explicitly. Include the indexes/migration with fork-safe naming.

### P1 - Blank cost/MRP breaks the documented purchase-intake contract

**Where:** normalization at `api/src/services/item-intake-batches.js:151-157`, purchase-intake payload collection at `frontend/static/script/js/modules/js/purchase_intake.js:651-667`, commit pass-through at `api/src/services/purchase-intake.js:789-793`, and quick-grid serialization at `frontend/static/script/js/modules/js/quick_items.js:730-732`; documented behavior at `docs/PURCHASE_INTAKE.md:58`

The documented contract says cost defaults to zero and blank MRP falls back to the selling price. The service implements those defaults only for `undefined` or the empty string. The purchase-intake browser sends `null` for a blank numeric field, so `cleanNumber(null)` becomes `NaN` and validation rejects the row. A direct probe of `createBatch(..., validateOnly: true)` with `cost_price: null` and `mrp_price: null` returned exactly those two rejections. Existing tests cover deleted/undefined fields but never the `null` shape the real purchase-intake UI sends. The quick grid instead serializes blank cost/MRP as `0`, bypassing the documented MRP fallback in a different way.

**Why it matters:** cost and MRP are optional/common blanks on supplier lines. Ordinary create-item rows can pass review and then fail in the catalog batch, or silently receive different pricing semantics depending on which intake screen was used.

**Suggested fix shape:** define one wire representation for “blank” and enforce it at the service boundary. Either treat `undefined`/`null`/`''` identically as cost-zero/MRP-fallback (matching the current docs) or deliberately make blank mean no MRP and change the service/docs accordingly. Add contract tests using the exact payloads produced by both browser clients.

### P1 - Catalog seed idempotency does not survive multi-installation sync

**Where:** `api/src/services/business-catalog.js:87-121` and writes at `api/src/services/business-catalog.js:154-286`; synchronized collections include the affected reference data (`docs/UPSTREAM_MAINTENANCE.md:152-154`)

Catalog seeding is idempotent only by an exact-name lookup in the local database, serialized by the process-local write lock. Two authorized installations offline at once can both seed “Size”, “Colour”, the same categories and the same item types. Each insert receives a different ObjectId; after `categories`/`variants` (and eventually `item_types`) converge, neither database's name lookup can undo the duplicates. The same multiplication can cascade into duplicate lazily seeded SKU schemes. The code explicitly rejects a collection-wide case-insensitive unique index for legacy-data reasons, so there is currently no convergence backstop.

**Why it matters:** this is shared branch reference data in an offline-capable synchronized POS. Duplicate type/category/variant masters are not cosmetic: they make exact-name resolution ambiguous, split operator selections and can poison SKU generation and intake rows after convergence. Unlike random generated SKUs, concurrent catalog seeding produces *certain* duplicates.

**Suggested fix shape:** choose an authority model deliberately. Prefer making catalog seeding cloud/primary-authoritative (other installations show “pending sync” rather than seeding independently), or design a real convergence protocol with stable seed keys, deterministic identity and reference remapping/merge migration. Test two offline installations seeding the same subcategory and reconnecting. Do not rely on the local write lock as a cross-installation mechanism.

### P1 - Purchase-order deletes use the wrong recycle-bin tombstone shape

**Where:** `api/src/repositories/purchase-order.repository.js:388-398`; compare `api/src/models/base.model.js:833-850`; test codifies the wrong shape at `api/tests/unit/repositories/purchase-order.repository.test.js:156-162`

The fork writes:

```js
{
  collection_name: 'purchase_orders',
  document: draft,
  ...
}
```

The established synchronized tombstone shape spreads the deleted document into the top-level row and sets `document_name`, `document_backup_date`, `updated_date`, and `original_updated_date` via `BaseModel.deletedDocumentBackup`. The fork's nested shape does not carry the original `_id` at top level and does not look like the rows the sync/delete machinery and recycle-bin readers are built around.

**Why it matters:** draft deletion may be locally invisible while not propagating as a deletion to other installations, and restore/recycle-bin behavior cannot recognize the document consistently.

**Suggested fix shape:** use `BaseModel.deletedDocumentBackup('purchase_orders', draft)` or mirror its exact shape and retention behavior. Update the unit test to assert `document_name` and top-level original fields rather than `collection_name`.

### P2 - A refreshed browser cannot reach the tested wizard resume path

**Where:** `frontend/static/script/js/setup-wizard.js:565-578`, `frontend/static/script/js/setup-wizard.js:590-600`, `api/src/controllers/install.controller.js:101-113`, `api/src/controllers/install.controller.js:202` and route middleware `api/src/routes/install.routes.js:41-49`

The backend deliberately supports resume: if users exist but no completed `setup_submissions` ledger row exists, the wizard skips account creation and completes catalog seeding. `api/tests/install-wizard-resume.integration.cjs` proves that path at HTTP level.

The browser flow defeats it after a refresh:

1. the interrupted install has already created a user;
2. `/api/install/status` returns `needsSetup: users === 0`, therefore `false`;
3. `setup-wizard.js` shows the generic “already set up” state and returns;
4. bootstrap credentials also refuse because `users > 0`;
5. even if the form rendered, the wizard POST verifies key/secret before the idempotency ledger can replay or resume.

The operator is left with an uncatalogued half-install and no wizard path to the resume the backend implements. They may be able to sign in with the partially created admin account and repair pieces manually, but nothing tells them that this is the recovery path or completes the wizard-specific print/catalog steps as one resume.

**Why it matters:** the exact crash/partial-failure case the ledger was built for becomes operationally obscure and easy to repair inconsistently.

**Suggested fix shape:** make status expose a narrow boolean such as `resumeRequired`/`setupComplete` rather than only `needsSetup`; let the wizard render a resume state when accounts exist without a completed ledger. Decide deliberately whether loopback bootstrap may be handed out during that incomplete state, or require manual key/secret entry. Add a DOM test for “users exist, ledger incomplete”.

### P2 - Install lock release can delete another live installer's lock

**Where:** `api/src/repositories/install.repository.js:95-121`

The lease has no ownership token. Sequence:

1. installer A acquires `install-lock`;
2. A runs longer than the 15-minute TTL or clock/time behavior makes it look stale;
3. installer B legitimately reclaims the stale document and installs;
4. A finishes and calls `releaseInstallLock()`;
5. `deleteOne({ _id: 'install-lock' })` deletes B's lock even though B owns it;
6. installer C can now enter while B is still active.

**Why it matters:** the lock exists to prevent concurrent installation. The stale-reclaim path reintroduces the race it is meant to close.

**Suggested fix shape:** write a random `owner`/`token` in the lock document, return it from `acquireInstallLock`, pass it through the service, and release with `{ _id: 'install-lock', owner: token }`. Use the same owner-aware predicate when reclaiming. Extend `install-lock.integration.cjs` with the A-stale/B-reclaim/A-release sequence.

### P2 - Receiving price writes can cross branch ownership for malformed/legacy items, and the write is not branch-scoped

**Where:** `api/src/services/receiving-pricing.js:66-77`, write invocation without branch context at `api/src/models/receiving.model.js:2691-2695` and `api/src/models/receiving.model.js:2888-2892`, repository load at `api/src/repositories/item.repository.js:1804-1810`

The validator checks branch access only when `branch_access` is a non-empty array. An item from another branch with missing or empty `branch_access` bypasses the check because the final legacy `branch_id` comparison is inside that array guard. The repository write then loads by `_id` + license only; despite the “not found in this branch” message at line 1810, there is no branch predicate at all.

A direct probe of the service with a foreign `branch_id` and both `branch_access: []` and missing `branch_access` returned `blocked=false` and produced a writable row.

**Why it matters:** inventory is deliberately branch-owned; a receiving operator in one branch must not rewrite item master prices belonging only to another branch because of legacy/malformed rows or a validation/write race.

**Suggested fix shape:** implement one shared branch-availability predicate using the same semantics as `branch-scope.js` (`branch_access.branch_id` or legacy `branch_id`), apply it in validation without an empty-array bypass, pass branch context through the receiving model, and repeat it in `applyReceivingPrice`'s Mongo filter. Add tests for foreign `branch_id` with missing and empty `branch_access`.

### P2 - Review token binding and lock ordering do not fully protect the reviewed write

**Where:** `api/src/services/purchase-intake.js:609-633`, reference resolution at `api/src/services/purchase-intake.js:491-523`, supplier resolution at `api/src/services/purchase-intake.js:190-206`

The review fingerprint contains only `status + ':' + match.item_id` per row. It does not include the resolved supplier id/status or the resolved category/unit/tax ids/statuses. Commit re-runs preview, but if another operator or sync write changes name resolution so the same row now resolves to a different existing supplier/category/unit/tax - while the row status remains the same - the token still matches and commit proceeds with the new target.

There is also a lock-ordering gap: commit runs `preview()` before entering `withWriteLock` (`api/src/services/purchase-intake.js:653-706`). A `use-existing` row is then not re-read at all inside the lock (`api/src/services/purchase-intake.js:728-774`); only attach-existing targets are re-fetched. If the match changes while the commit waits behind another catalog write, the order can reference a deleted or out-of-branch item.

**Why it matters:** the contract says the token proves the operator reviewed exactly this payload against exactly this match outcome. Supplier and reference identity are part of what the review displays and part of the financial/catalog write, and a stale item target can become a dangling purchase-order line.

**Suggested fix shape:** include supplier status/id/name fingerprint and per-row reference status/id in `fingerprint`, and consider authoritative matched item names/barcode state as well. Revalidate all matched item targets after acquiring the write lock (or run the final preview inside it). Add tests that change reference resolution between preview and commit and delete/scope-out a matched item while commit is queued.

### P2 - SKU template validation accepts unknown well-formed tokens despite saying they are errors

**Where:** `api/src/services/sku-schemes.js:61-63`, `api/src/services/sku-schemes.js:78-88`, `api/src/services/sku-schemes.js:125-128`

`KNOWN_TOKENS` is defined but never used. `{nonsense}`, `{brandx}` or `{bogus}` parse successfully as generic attributes when they are balanced. A direct probe returned `ok: true` for `{type}-{nonsense}-{seq:2}`.

The validation text and error path say unknown braces should be rejected: “Use `{type}`, `{brand}`, `{colour}`, `{size}` or `{seq:n}`.” Either the implementation or the documented token contract is wrong.

**Why it matters:** a typo in a template becomes a silent required-attribute scheme rather than a validation error, and item types may not expose that arbitrary attribute, leaving generation permanently blocked or surprising.

**Suggested fix shape:** either enforce `KNOWN_TOKENS` plus explicitly supported custom attributes from item-type metadata, or document/validate custom attributes as a deliberate extension. Add a negative test for unknown tokens.

### P2 - Identifier settings write permission uses a module absent from the permission matrix

**Where:** `api/src/services/internal-identifier-settings.js:23-37`, `api/src/constants/roles.constants.js:9-12`

`canWrite` requires `setting.write`, but the documented matrix has no `setting` module. `allowed()` only bypasses the matrix for owner/legacy-store-manager user types. A delegated administrator with full normal matrix access cannot manage this inventory setting unless legacy data happens to carry a nonstandard `access.setting.write`.

This is inconsistent with the fork's own SKU scheme and catalog-seed settings, which use `branch.write`.

**Why it matters:** the UI can present a settings control that the intended administrator role can never save, and deployments may “fix” it by inventing inconsistent permission keys.

**Suggested fix shape:** use `branch.write` (or the actual settings authority upstream already uses) consistently, or introduce a first-class `setting` module in the matrix with migration and UI support. Add an authorization test for a non-owner branch-write administrator.

### P2 - Partial catalog seeds are displayed as complete and then locked out

**Where:** `api/src/controllers/setup.controller.js:46-53`, `frontend/static/script/js/modules/js/item-settings-report.js:220-224`, seeding writes in `api/src/services/business-catalog.js:168`, `:226`, `:263`

The settings menu marks a subcategory seeded if **any** item type with that `subcategory_id` exists. The UI then disables and checks the checkbox. Seeding is not transactional, so a crash or failure after the first type leaves a partial subcategory that the operator cannot complete through the page.

**Why it matters:** recoverability was a core wizard/catalog goal; partial reference data can permanently miss item types, attributes, HSN hints and schemes.

**Suggested fix shape:** compare seeded type names/ids with the static catalog and expose `seeded: complete|partial|none`. Let partial subcategories remain selectable so the additive seeder can fill missing rows, or provide an explicit repair action. Test a database containing only one seeded type from a multi-type subcategory.

### P2 - Live-generated purchase-intake SKUs are persisted with “operator” provenance

**Where:** `frontend/static/script/js/modules/js/purchase_intake.js:675-678`, `api/src/services/item-intake-batches.js:512-517`

The browser asks generation only while the SKU input is blank. Once generation succeeds it writes the SKU into the input. At payload time the field is no longer blank, so `generate.sku` is false even though the value was generated. The server receives a nonblank SKU with `wantsSku` false and records provenance as `operator`.

**Why it matters:** provenance is the audit distinction between operator/manufacturer input and internal generation. The main generation path records the wrong truth.

**Suggested fix shape:** carry an explicit per-row `sku_generated`/`identifier_provenance` hint from the client only as a hint and have the server recompute it from trusted state where possible, or preserve a data attribute through canonicalization. At minimum, mark a server-generated value at generation time inside the batch service rather than deriving solely from the final payload shape. Add an integration assertion.

### P2 - Fork migration/version numbering can collide with upstream

**Where:** `api/src/db/migrations/index.js:39-43`, `api/src/constants/runtime.constants.js:18`

The fork adds `005-sku-scheme-backstops` and bumps the global integer schema version from 5 to 6. Upstream is actively developing from the same 001-004 registry. If upstream ships its own `005-...` migration and schema version 6, the fork and upstream will mean different things by the same version and numeric migration namespace. Ledger IDs include summaries, so both may run in a merged tree, but ordering, upgrade evidence and version compatibility become ambiguous.

**Why it matters:** migrations are forward-only and run before serving traffic; ambiguous schema versions undermine silent-upgrade safety and support diagnosis.

**Suggested fix shape:** before release, move fork-only migrations to a clearly fork-namespaced or reserved high-number range and document the policy. If the current ID has already shipped, keep it as a shipped ledger ID and add explicit reconciliation notes rather than rewriting history. Coordinate `API_SCHEMA_VERSION` at every upstream merge instead of treating integer bumping as independent.

### P2 - Purchase-order lineage preservation is fragile and index/order dependent

**Where:** `api/src/repositories/purchase-order.repository.js:171-199`

On edit, `intake_row_key` is reattached using per-item queues plus line indexes and an internal `intake_row_key_present` marker. This attempts to distinguish old clients that omit the key from new clients intentionally removing it, but it is brittle when lines are reordered, duplicated for the same item, or partially edited by mixed-version clients.

**Why it matters:** the physical row key is what lets labels and receiving explain which supplier row stock came from. Misattaching it is worse than missing it because it creates false provenance.

**Suggested fix shape:** make line identity explicit in the API contract (stable client line id or require current clients to round-trip `intake_row_key`) and reject ambiguous duplicate lines rather than inferring by position. Keep the inference only as a one-time legacy compatibility path with tests for reordering and duplicate item ids.

### P3 - Receiving price application is post-write and only best-effort

**Where:** validation before write at `api/src/models/receiving.model.js:2151-2158`; application after write at `api/src/models/receiving.model.js:2687-2705` and `api/src/models/receiving.model.js:2886-2893`

Validation blocks known violations before stock is written, but actual price application happens after the receiving write. Late failures (for example a price hold or database error) are returned in `price_results` while the overall response message is still “Receiving added/updated successfully”.

**Why it matters:** a retry can duplicate/confuse stock semantics if the operator reads the outcome as failure or does not notice per-row pricing failures inside a success response.

**Suggested fix shape:** decide the contract explicitly. Either make price outcomes a prominent partial-success response all the way to the UI, or write price changes in the same transaction/unit of work where the deployment supports it. At minimum, surface rows with `applied:false` as a warning modal rather than burying them in data.

### P3 - Intake reference and price-panel lookup patterns are N+1-heavy

**Where:** sequential reference resolution in `api/src/services/item-intake-batches.js:264-281`; per-row preview/commit matching in `api/src/services/purchase-intake.js`; per-line item and variant-family requests in `frontend/static/script/js/modules/js/receiving_add.js:75-134`

The batch cap is 500 rows, but reference resolution and item matching happen row by row. The browser pricing panel also issues one item lookup per receiving line and another family lookup for variants.

**Why it matters:** the feature targets exactly the large first-catalog/receiving case. On a till or remote API this turns the core workflow into hundreds of round trips and increases race windows.

**Suggested fix shape:** batch reads by normalized names/ids, reuse preview reference resolution in commit where the review token already binds them, and add a bulk item/family endpoint for receiving pricing. Preserve server authority while reducing round trips.

### P3 - Legacy quick-add page remains absent from universal search

**Where:** route link at `frontend/modules/items.html:80`; no `quickitems` destination found in `frontend/static/script/js/core/command-palette.js` (the fork registers `bulkitems` separately)

This appears inherited from upstream rather than introduced by the fork, but the fork heavily edits quick items and universal search. `#/quickitems` is a navigable user-facing page and should be discoverable under All with item-write permission.

**Why it matters:** the repository rules require every navigable destination to be registered, and quick add is exactly the sort of operator action search should find.

**Suggested fix shape:** register `quickitems` distinctly from `bulkitems` with the menu label, item-write permission and aliases. Test authorized and restricted users. This is also a small upstreamable correction.

### P3 - Divergence manifest is already stale

**Where:** `docs/FORK_DIVERGENCE.md:9`

The manifest says 167 modified upstream files. The reviewed delta has 170; the missing modified entries are:

- `api/src/constants/runtime.constants.js`
- `api/src/db/migrations/index.js`
- `api/tests/unit/repositories/purchase-order.repository.test.js`

An earlier review note referred to 41 modified files, which matches neither the manifest nor the actual delta. Treat the manifest as a generated verification artifact, not prose.

**Why it matters:** this file is the proposed rebase control plane. A stale inventory means maintainers will under-estimate conflict surface.

**Suggested fix shape:** add a small script/test that compares `git diff --name-status <base>..HEAD` with the manifest and fails when counts/paths drift. Update the manifest in the same commit as every upstream-touching change.

## SOLID/architecture smells that should guide the next refactor

These are not immediate correctness bugs, but they are the places where more feature growth will become expensive.

1. **Split purchase intake before extending it.** Suggested seams: `intake-payload.js` (canonical rows/token), `intake-matching.js` (authoritative/read-only matching), `purchase-intake-commit.js` (write orchestration), and `purchase-order-lines.js` (line assembly/provenance). Keep the current integration tests as contract tests.
2. **Do not add more behavior to `item.repository.js`.** It is already 8,457 lines. Receiving price writes and intake provenance should become small policy/write collaborators invoked by the repository, not new private methods in the god-object.
3. **Separate browser row state from rendering.** Both `purchase_intake.js` and `quick_items.js` already have payload/collection logic that can be pure and testable without jsdom. Extract that first; do not rewrite the UI wholesale.
4. **Catalog seeding should use explicit write ports.** `business-catalog.js` writes categories/variants/item types directly. A tiny repository/port per collection would make transactional/recovery behavior and sync shape visible without changing upstream models.
5. **Locks must be correctness backstops, not the only mechanism.** Process-local async locks are useful for desktop contention, but database constraints or conditional updates must carry correctness across processes.
6. **Keep generation provenance server-computable.** Client hints are useful UX metadata, but the authoritative record should be derived from whether the server actually generated the identifier.

## Evidence from spot verification

Targeted tests run during this review are summarized in the handoff/structured output. Notable direct probes:

- `createBatch(..., validateOnly: true)` with the browser's `cost_price: null`/`mrp_price: null` blank shapes rejected both fields instead of applying the documented defaults.
- `validateTemplate('{type}-{nonsense}-{seq:2}')` returned `ok: true`.
- receiving pricing validation accepted a foreign-branch item when `branch_access` was missing or empty.
- HSN rate suggestion does perform chapter fallback for `610111`, but exported `lookup('610111')` is exact-only and false even when `6101` exists.
- `upstream/main` and `upstream/develop` have no quick-items difference; no recent upstream branch examined carries a bulk-add contract.
