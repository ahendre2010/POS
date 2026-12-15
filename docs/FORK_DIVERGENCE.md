# Fork divergence and rebase hygiene

This document is the inventory of upstream files modified by the inventory-onboarding integration branch. It exists so future rebases can tell deliberate integration seams from accidental upstream churn.

## Scope and method

- Upstream fork point used here: `389484f70` (`upstream/main` at the time this branch was reviewed).
- Inventory command: `git diff --name-status 389484f70..HEAD`, filtered to status `M`.
- Count at review time: **167 modified upstream files**. Files newly added by the fork (services, tests, `frontend/setup.html`, this document, and `api/src/routes/sku-schemes.routes.js`) are not listed because they do not create upstream rebase conflicts.
- Later documentation work additionally modifies `docs/ARCHITECTURE.md`; it is listed below even though it postdates that review-time count.
- `frontend/public` is ignored upstream and has **zero tracked files** on this branch, matching upstream exactly; no hashed build artifact is part of the divergence.

A one-line reason is intentionally terse. It answers “why does the fork need to touch this upstream file?”, not the whole design; feature documentation and tests carry the detail.

## Generated reference and repository metadata

Generated output is separated here because it is large but mechanical.
- `README.md` — Update the generated REST endpoint counts after the new intake, HSN, setup and wizard routes.
- `docs/API.md` — Regenerate the route reference for the new endpoints and their source route modules.
- `docs/openapi.json` — Regenerate the machine-readable OpenAPI path catalog alongside docs/API.md.
- `docs/ARCHITECTURE.md` — Rewritten on the documentation branch as the owner-facing map of the fork-added onboarding architecture, while preserving the upstream local-first constraints that still apply.

## Translation catalogs and translation policy

The feature adds many user-facing strings; a small number of translation corrections are generic and upstreamable.
- `api/src/catalogs/document-wording.json` — Correct unfinished English fallbacks in the Nepali receipt-designer wording catalog.
- `api/src/catalogs/wording-core.json` — Add the core English wording keys used by inventory onboarding, HSN/GST, SKU schemes, setup, labels and receiving pricing.
- `docs/TRANSLATING.md` — Record the machine-translation coverage pass, its review limits and the need for parameterized server messages.

## First-run setup wizard

Self-hosted first run: status discovery, idempotent wizard submission, catalog seeding and loopback-only bootstrap handling.
- `api/src/controllers/install.controller.js` — Add pre-setup status/catalog/bootstrap endpoints and orchestrate the idempotent first-run wizard install.
- `api/src/middleware/install.validation.js` — Map wizard-shaped shop/admin input onto the existing install contract and validate wizard-only fields.
- `api/src/repositories/install.repository.js` — Add user counting, first-branch lookup and the setup_submissions idempotency ledger used by the wizard.
- `api/src/routes/install.routes.js` — Expose the bounded pre-setup status/catalog/bootstrap routes and the protected wizard POST.
- `api/src/services/install.service.js` — Tolerate absent optional country/state values instead of throwing while normalizing installation input.
- `frontend/login.html` — Offer setup.html only when install/status says no user exists, and prefill the wizard-created username.
- `frontend/pages_html_map.json` — Register setup.html in the frontend page build map.
- `tests/public-routes.test.js` — Document and allowlist the three intentionally unauthenticated pre-setup install routes.

## Inventory onboarding dashboard guide

Optional guidance that points at the pages owning each physical inventory step; browser-local physical-check attestations are not synchronized.
- `api/src/controllers/dashboard.controller.js` — Return non-demo, branch-scoped inventory progress for items, suppliers, purchase orders and receivings in the setup checklist.
- `api/tests/unit/controllers/dashboard.controller.test.js` — Add regression coverage for non-demo inventory progress and supplier sharing scope in the checklist.
- `frontend/modules/dashboard.html` — Add the optional inventory-onboarding guide markup inside the existing setup checklist.
- `frontend/static/script/js/modules/js/dashboard.js` — Render the ordered inventory guide from live server state plus branch-keyed, browser-local physical-check progress.

## HSN master data and GST rate suggestions

Official HSN lookup and explicitly operator-applied GST rate suggestions on the item form.
- `frontend/modules/items_write.html` — Add the live region that displays the server-derived GST rate suggestion without applying it silently.
- `frontend/static/script/js/modules/js/items.js` — Replace the old static HSN lookup with debounced master search, rate suggestion rendering and blank/legacy-zero-tolerant HSN validation.

## Reviewed bulk catalogue intake and internal identifiers

Bulk Item Add becomes a reviewed, idempotent catalogue batch; internal barcode/SKU generation is opt-in and branch-scoped.
- `api/src/controllers/items.controller.js` — Add the permission-checked controller entry for reviewed item intake batches.
- `api/src/models/item.model.js` — Persist intake batch/row identity and identifier provenance on items.
- `api/src/models/setting.model.js` — Preserve the presence-gated internal-identifier policy when legacy settings writes carry it.
- `api/src/routes/items.routes.js` — Add only the internal-identifier settings routes and intake-batch route to the legacy item router.
- `api/src/utils/item-barcodes.js` — Make the license-scoped identifier write lock re-entrant within one composed intake write while independent writes still queue.
- `docs/ITEM_BARCODES.md` — Document internal barcode/SKU generation, provenance, synchronization and the reviewed intake contract.
- `docs/USER_GUIDE.md` — Document the optional inventory guide and the reviewed Bulk add workflow for operators.
- `frontend/modules/quick_items.html` — Add generation consent controls, intake column help and the expanded SKU/unit/tax/MRP/supplier grid columns.
- `frontend/modules/settings_write.html` — Add Inventory settings sections for item identifiers and SKU schemes, plus receiving pricing defaults.
- `frontend/static/script/js/core/command-palette.js` — Register Bulk add and purchase-intake wording in universal search as required for the new operator destinations.
- `frontend/static/script/js/modules/js/item-settings-report.js` — Add the Inventory settings UI for internal identifier policy and per-type SKU schemes.
- `frontend/static/script/js/modules/js/quick_items.js` — Rework the bulk grid around one validated idempotent intake batch, row review, optional generation and legacy-server fallback.
- `tests/quick-items.test.js` — Update DOM regression coverage for reviewed batch submission, paste column order, duplicate prevention and legacy fallback.

## Purchase intake and purchase-order hardening

Paste/scan supplier lines, review matches, then write catalog plus exactly one idempotent purchase order.
- `api/src/controllers/purchase-orders.controller.js` — Add item/receiving permission checks and preview/commit controllers for purchase intake.
- `api/src/repositories/purchase-order.repository.js` — Persist and look up intake batch ids for retry reuse, and move draft-order deletion through recycle_bin for synchronized deletion semantics.
- `api/src/routes/purchase-orders.routes.js` — Register intake preview/commit before the parameterized order route.
- `frontend/modules/purchaseOrders.html` — Add the supplier-line intake grid, review/commit controls and explicit generation choices to new purchase orders.

## SKU scheme route isolation

The SKU endpoints keep their existing /items URLs but no longer extend the hot legacy item router.
- `api/src/routes/index.js` — Mount HSN, setup and the isolated SKU router; the SKU mount deliberately precedes /items so fixed paths beat /:id.

## Receiving pricing and MRP enforcement

Price what arrived through explicit operator review, with server-side MRP enforcement and audit through the item write path.
- `api/src/controllers/receivings.controller.js` — Require item write permission whenever a receiving payload contains price_updates.
- `api/src/models/receiving.model.js` — Validate all pricing decisions before the receiving write and apply reviewed rows through the item price-update path afterwards.
- `api/src/repositories/item.repository.js` — Centralize margin arithmetic, enforce the MRP cap on item writes, support reviewed receiving price writes, carry intake provenance and expose variant/pricing fields needed by receiving.
- `frontend/modules/receivings_write.html` — Add the collapsed opt-in pricing panel and its margin controls to the receiving form.
- `frontend/static/script/js/modules/js/receiving_add.js` — Add the explicit reviewed pricing panel, variant-family expansion, price_updates payloads, purchase-intake wiring and label-designer entry point.
- `frontend/static/script/js/modules/js/settings.js` — Load, localize and save receiving price-suggestion defaults on the owning settings page.
- `frontend/static/style/css/modules/receiving.css` — Style the collapsed receiving pricing panel, numeric inputs and rows the operator changed.

## Sale business-date invariant

GitHub issue #19: sale wall-clock input must be interpreted once in the selling branch timezone, independently of the server timezone.
- `api/src/helpers/sale-business-date.js` — Own parsing of sale wall-clock input and exact-instant input once at the sale write boundary.
- `api/src/services/sale.service.js` — Replace server-timezone-dependent native Date parsing in the shared sale write path with the branch-aware sale business-date parser.
- `api/tests/unit/services/sale.service.test.js` — Add regression coverage for Add, Edit/payment round-trip, exact-instant input and restaurant settlement clock behavior.
- `api/tests/business-return.integration.cjs` — Assert returns do not move the original sale business date.

## Receiving-aware shelf labels

One label designer is reused for purchase/receiving selections instead of a bespoke purchase-order print sheet.
- `docs/shelf-label-printing.md` — Document supplied-entry label printing, quantity bases, missing-barcode exclusion and local-only print behavior.
- `frontend/modules/items.html` — Extend the shelf-label dialog markup and styling for supplied-entry context, quantity basis and visible exclusions.
- `frontend/static/script/js/core/shelf-labels.js` — Support caller-supplied print entries, explicit quantity bases, custom-copy tracking and visible exclusion of unbarcoded lines.
- `tests/shelf-labels-dom.test.js` — Add DOM regression coverage for supplied entries, quantity basis display and visible missing-barcode exclusion.
- `tests/shelf-labels.test.js` — Add unit coverage for quantity-basis validation and supplied-entry normalization.

## Sale-completion receipt truthfulness

Round-7 receipt corrections; the customer receipt tells the truth about payment, never leaks the unset-header sentinel, and always carries the sale's line items. Specification: `docs/specs/receipt-print.md` (`RCP-###`).
- `frontend/static/script/js/core/tender-receipt.js` — Render the completion-screen preview from the completed sale instead of the reset cart, and never print the `default` header/footer sentinel.
- `frontend/static/script/js/core/receipt-designer.js` — Print a truthful payment status (server status first, tendered/pending figures as fallback) and never print any payment status before the sale exists.
- `frontend/static/script/js/modules/js/sales_view.js` — Derive the payment status from tendered/pending figures when the server sends none, canonicalize the legacy misspelled stored status to the language-pack spelling, and show the A4 payment-status row on completed sales.
- `frontend/modules/sales_write.html` — Rename the completion preview card away from internal-report phrasing (`SALE SUMMARY`).

## Build wiring and synchronization metadata

Small upstream files whose edits wire the feature modules into the existing application or declare sync behavior.
- `api/src/sync/collections.json` — Classify purchase_orders, sku_schemes and item_types as branch-synced, explain setup_submissions as install-local and remove the stale purchase-order exclusion.
- `frontend/pages_css_js_map.json` — Bundle the identifier settings helper, shared margin-pricing helper, purchase intake module and setup wizard assets.

## UI language packs

Every file is listed explicitly. Most packs receive the same feature strings; exceptions call out coverage or quality-guard differences.
- `languages/_english.json` — Add the English source strings for inventory onboarding, wizard, HSN/GST, SKU, pricing and label workflows.
- `languages/ar.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/bg.json` — Add the reviewed intake translations but deliberately leave later wizard/SKU/pricing keys to English fallback after partial machine output failed quality guards.
- `languages/bn.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/bs.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/cs.json` — Add the reviewed intake translations but deliberately leave later wizard/SKU/pricing keys to English fallback after partial machine output failed quality guards.
- `languages/da.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/de.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/el.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/es.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/et.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/fa.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/fi.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/fr.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ga.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/gu.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/he.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/hi.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/hr.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/hu.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/id.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/is.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/it.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ja.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/kn.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ko.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/lt.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/lv.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/mk.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ml.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/mr.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ms.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/mt.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/nb.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ne.json` — Fill broad missing Nepali UI coverage in the documented machine pass, including the new onboarding feature strings.
- `languages/nl.json` — Fill new onboarding strings and additional missing Dutch coverage because this pack is completeness-tested.
- `languages/pa.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/pl.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/pt.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ro.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ru.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/si.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/sk.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/sl.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/sq.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/sr.json` — Add the available Serbian translations for the new onboarding workflow; keys already present were preserved.
- `languages/sv.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/sw.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ta.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/te.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/th.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/tl.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/tr.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/uk.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/ur.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/vi.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/zh-CN.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.
- `languages/zh-TW.json` — Add translations for the inventory onboarding, setup wizard, HSN/GST, SKU, pricing and shelf-label workflow strings.

## Server language packs

Server message catalogs mirror the new backend validation and workflow text.
- `languages/server/_english.json` — Add English source text for new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ar.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/bg.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/bn.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/bs.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/cs.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/da.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/de.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/el.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/es.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/et.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/fa.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/fi.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/fr.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ga.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/gu.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/he.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/hi.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/hr.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/hu.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/id.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/is.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/it.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ja.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/kn.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ko.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/lt.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/lv.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/mk.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ml.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/mr.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ms.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/mt.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/nb.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/nl.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/pa.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/pl.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/pt.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ro.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ru.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/si.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/sk.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/sl.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/sq.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/sr.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/sv.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/sw.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ta.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/te.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/th.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/tl.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/tr.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/uk.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/ur.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/vi.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/zh-CN.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.
- `languages/server/zh-TW.json` — Translate the new server-side intake, identifier, HSN, setup and validation messages.

## Hot-file assessment: what is inside the largest upstream edits

These three files carry most of the rebase risk. This is an assessment only; the extraction described here has **not** been attempted because moving the code now would risk behavior drift without improving runtime correctness.

### `api/src/repositories/item.repository.js` (+199/-25 at review time)

The diff is several distinct blocks:

1. **Shared margin arithmetic** — `_priceRuleViolation`, `_marginCompute` and `_validMargin` delegate to `api/src/helpers/margin-pricing.js` instead of keeping a second implementation in the repository. This part is already extracted and is upstreamable-generic.
2. **Receiving price writer** — `applyReceivingPrice` validates item id and tenant wall, normalizes selling/MRP, enforces the merged MRP cap, respects selling-price holds, writes through the item collection, records `price_history` through `logItemChanges`, nudges sync and returns business refusals rather than throwing. This is the cleanest future extraction candidate, but it currently depends on private repository seams (`_priceRuleViolation`, the shared collection/context conventions and the audit choke point), so a wrapper must preserve those exact behaviors.
3. **Intake provenance in `upsertItem`** — when, and only when, the intake service supplies `intakeBatchId` and `intakeRowKey` in context, item writes persist batch/row idempotency keys and sanitized identifier provenance. A future adapter could compose this metadata outside the repository, but only if the write stays atomic with item creation; a post-write patch would reopen the duplicate/retry race.
4. **MRP cap on create/edit** — creates reject selling price above MRP, while edits enforce the cap only when a price actually moves so historical violations do not make unrelated edits impossible. The rule itself can move into a price-policy helper, but the “legacy form posts every price field” distinction is behavioral and must be preserved.
5. **Batch stock-log suppression** — `suppressItemCreationStockLog` prevents a reviewed catalogue batch from writing opening-stock noise while ordinary item creation keeps its existing stock log. This is orchestration policy leaking through context; it could eventually be an explicit intake adapter option.
6. **Receiving autocomplete additions** — MRP, cost and variant-family fields are added to the receiving lookup/projection so the pricing panel can expand and price variant rows. These additive fields are small but conflict-prone because they sit inside large upstream queries.

Future extraction is plausible as a narrow `receiving-price-writer` service plus a price-policy helper, but it should be done as a separate pass with the existing receiving-pricing and item write tests run before and after. It should not be mixed into a rebase resolution.

### `frontend/static/script/js/modules/js/quick_items.js` (+477 at review time)

The diff turns a simple row-at-a-time grid into the browser half of the reviewed intake contract:

- grid/paste column order changes: quantity is removed because catalogue intake does not count stock, while barcode, SKU, unit, tax, MRP and supplier move behind “More columns”;
- random batch ids and stable row keys implement retry idempotency;
- branch-backed internal-identifier settings are refreshed through `PosnicIdentifierSettings`; generation is a fresh explicit choice and fills blanks only;
- client-side prevalidation names missing names, malformed numbers and duplicate barcode/SKU values before anything is sent;
- `saveAll` now posts one `items/intake-batches` batch, handles validation reviews returned with 4xx statuses, preserves the batch id across uncertain network outcomes and rotates it only after a definite answer;
- `handleBatchResponse` applies created/existing/rejected row outcomes back into the DOM;
- `saveAllLegacy` retains row-at-a-time behavior for mixed-version servers that return 404;
- clearing rows resets row keys, batch identity and generation consent.

Much of this could become a new `bulk-intake-grid.js` module, with `quick_items.js` reduced to page bootstrapping and legacy compatibility. The obstacle is not conceptual but mechanical: row DOM state, paste handling, status rendering, validation and fallback writes currently share the same closures. Extraction should first freeze behavior with the existing `tests/quick-items.test.js` DOM tests plus additional partial-failure/retry cases; otherwise the fallback and batch-id rules are easy to invert accidentally.

### `frontend/static/script/js/modules/js/receiving_add.js` (+423 at review time)

This file now contains several separable but interacting blocks:

1. **Receiving pricing namespace** — a mostly contiguous `PosnicPro.receivings.pricing` object tracks rows, branch margin defaults, dirty state, variant-family expansion, suggestions, rendering, operator edits and the final `price_updates` collection. This is the strongest extraction candidate because its state and rendering are already namespaced.
2. **Line-change hooks** — receiving line add/update/reset paths call `pricing.onLinesChanged()` or `pricing.reset()`. Those hooks have to remain at exact lifecycle points even if the implementation moves.
3. **Save integration** — add and update payloads collect pricing decisions, abort before transport on the courtesy MRP check, and suppress price updates for return actions. Server-side validation remains authoritative.
4. **Purchase-order label replacement** — the bespoke barcode print-sheet implementation is removed and the shared shelf-label designer is opened with authoritative priced items, ordered/received quantity basis and visible missing-barcode exclusion.
5. **Purchase-intake entry gating** — the intake panel is shown only on create forms for operators who can write both receiving and items, because commit creates catalog items plus exactly one new order.
6. **Event wiring** — panel toggles, margin input, per-row suggestion use, dirty tracking and advisory MRP errors live at the bottom of the file.

The pricing namespace can be moved to a feature module such as `receiving-pricing-panel.js` in a future pass, leaving only lifecycle hooks and payload composition here. The purchase-order label and intake wiring is less cleanly separable because the legacy file also owns the `purchaseorders` namespace. Extraction should use feature modules loaded through `pages_css_js_map.json`, not monkey-patching, and must test add/edit/return, variants, zero-cost lines and partial receipt quantities.

## Upstreamable-generic pieces

These pieces do not depend on the onboarding product design and should be offered upstream independently when possible:

- **Provision input normalization** — the `register_demo`/`business` normalization pattern is generic install robustness. The current fork point already contains the main normalization, so only any remaining optional-field hardening in `install.service.js` should be considered for a small upstream patch rather than duplicating the whole feature commit.
- **Margin-pricing helper** — `api/src/helpers/margin-pricing.js` is a pure shared calculation module used by server and browser. Its validation/suggestion arithmetic and tests are upstreamable without the receiving panel.
- **Translation corrections** — corrected Nepali receipt-designer strings, translation-policy documentation and the guard-driven decision not to ship partial/mojibake machine translations are generic. Bulk feature translations are not upstreamable as one block because most keys belong to fork-only UI.
- **Purchase-order deletion through recycle_bin** — the synchronized-deletion semantics are generic purchase-order hardening, although the immediate motivation came from intake. It can be proposed upstream with its own regression evidence.
- **Reentrant write-lock primitive** — the async-scope lock composition in `item-barcodes.js` is generic concurrency infrastructure, but upstreaming it needs a small reproducer independent of intake.

## Recommended ordering for future rebases

Rebase in small, independently testable layers. Do not replay today's integration merge commits as large behavior-changing conflict resolutions.

1. **Upstreamable/generic fixes first**: install input normalization, margin-pricing helper, translation corrections, recycle-bin deletion and lock primitive. Ideally these disappear from the fork because upstream accepts them.
2. **Contracts and research docs next**: benchmark/design contracts and service-boundary documentation. They should not change runtime behavior.
3. **Shared data and primitives**: business catalog seed data, HSN master/rate tables, internal identifier primitives, intake reference resolution, SKU scheme service and sync classification. Keep each collection decision with the feature that introduces it.
4. **Backend vertical slices** in dependency order: reviewed item intake batch, purchase intake preview/commit, receiving pricing validation/application, first-run wizard backend. Route files should be added rather than extending hot upstream routers where possible.
5. **Frontend vertical slices** after their backend counterpart: bulk grid, purchase intake, HSN typeahead, SKU settings UI, receiving pricing panel, shelf-label entry points, setup wizard and dashboard guide.
6. **Integration wiring last**: `routes/index.js`, page asset maps, universal search, settings-page markup and generated API docs. These files are conflict-prone and should contain only mechanical wiring.
7. **Translation source keys, then translation fills, then translation corrections/reverts**. Never mix machine-filled packs with handwritten corrections in one commit; the bg/cs quality-guard revert must remain visibly separate.
8. **Final hardening commits** after integration tests: consent, branch isolation, idempotency, security allowlists and documentation updates. Do not hide behavioral fixes inside merge conflict resolution.

## Commit-hygiene rules going forward

- Put new feature behavior in new services, helpers, route modules, frontend modules and tests. Touch upstream files only at a documented integration seam.
- Every remaining upstream edit must have a one-line justification in this document. If it cannot be justified, extract it or revert it.
- Do not add endpoints to `items.routes.js` merely because their public URL begins `/items`. The SKU endpoints are the example: `sku-schemes.routes.js` owns them and `routes/index.js` mounts that router before the legacy item router while preserving `/items/skuSchemes` and `/items/generate-sku`. Because the mount shares `/items` with self-authenticated kiosk/QR/mobile endpoints, the isolated router authenticates its three endpoints individually rather than using a router-wide guard.
- `api/src/routes/index.js` says it is generated, but no `generate-routes` script exists in this checkout. The practical established pattern used by `hsn.routes.js` and `setup.routes.js` is a deliberate manual import/mount; `api/scripts/generate-api-docs.js` reads those mounts to regenerate `docs/API.md` and `docs/openapi.json`.
- Keep URL compatibility unless there is a documented migration. Stable URLs avoid touching frontend callers and make route extraction behavior-neutral.
- Keep machine translation fills, handwritten corrections and quality-guard reverts in separate commits.
- Keep generated API docs and asset-map changes mechanical and separate from behavior where practical.
- Do not commit frontend build output. Upstream ignores `frontend/public/*`, tracks no files there, and this fork must match that exactly.
- Review sync in the same commit as any persisted field or write path. Update `api/src/sync/collections.json` with an explicit shared/local decision; do not leave new business data undecided.
- Register new navigable destinations and create actions in universal search in the same change.
- During conflict resolution, prefer reapplying the feature seam to the new upstream shape over copying the old upstream file wholesale. Record any upstream edit that cannot be isolated in the “concerns” section of the handoff.

## Files that remain difficult to isolate cleanly

- `api/src/repositories/item.repository.js` — the repository owns validation, audit, price holds, item creation and autocomplete projections; feature policy cannot be removed without a carefully designed public seam.
- `frontend/static/script/js/modules/js/quick_items.js` — grid DOM state, paste behavior, validation, fallback writes and idempotency currently share closures.
- `frontend/static/script/js/modules/js/receiving_add.js` — the same legacy file owns both receiving and purchase-order namespaces, so purchase-intake and label wiring cannot simply move without a larger frontend decomposition.
- `frontend/modules/settings_write.html` and `api/src/routes/index.js` — inherently central integration points; keep their edits small and mechanical.
- Language packs — broad key additions necessarily touch every pack. They are low semantic risk but high textual conflict volume.
