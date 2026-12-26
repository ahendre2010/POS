# Receiving pricing overlay specification

- **Requirement prefix:** `RP-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/services/receiving-pricing.js`
  - `api/src/helpers/margin-pricing.js`
  - `api/src/models/receiving.model.js`
  - `api/src/controllers/receivings.controller.js`
  - `api/src/repositories/item.repository.js`
  - `frontend/static/script/js/modules/js/receiving_add.js`
  - Pricing panel markup in `frontend/modules/receivings_write.html`; purchase-order receive pricing rows in `frontend/modules/purchaseOrders.html`
  - `frontend/pages_css_js_map.json` — ships `../api/src/helpers/margin-pricing.js` verbatim into the browser bundle
  - Settings controls in `frontend/modules/settings_write.html` and `frontend/static/script/js/modules/js/settings.js`

## 1. Purpose and problem statement

Supplier invoices often reveal a new cost at the moment stock is counted at the door. The receiving pricing overlay lets an operator review cost, current selling price, MRP, and a margin/markup-based suggestion while receiving goods, decide row by row, and write reviewed price changes after the receiving write succeeds.

The central invariant is **silence is not consent**: a collapsed or untouched pricing panel writes nothing, and undecided rows are never sent in `price_updates`.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                                   | Status     | Verification                                                                                         |
| -------- | --------------------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------- |
| `RP-001` | Explicit operator consent (`dirty` rows only) — untouched panel writes nothing                | `verified` | `tests/receiving-pricing.test.js`                                                                    |
| `RP-002` | Single shared margin/markup arithmetic between server and browser                             | `verified` | `api/tests/receiving-pricing.integration.cjs`, `tests/receiving-pricing.test.js`                     |
| `RP-003` | Blank MRP means "not decided" and never overwrites existing MRP with zero                     | `verified` | `tests/receiving-pricing.test.js`, `api/tests/receiving-pricing.integration.cjs`                     |
| `RP-004` | Before-write MRP cap validation (`selling_price <= mrp_price`) and detached PO-line guard     | `verified` | `api/tests/receiving-pricing.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`          |
| `RP-005` | After-write per-row price apply with honest `price_results` reporting and `Receiving` history | `verified` | `api/tests/receiving-pricing.integration.cjs`                                                        |
| `RP-006` | Permission gate (receiving write + item write for prices) and branch isolation                | `verified` | `api/tests/receiving-pricing.integration.cjs`, DOM ACL coverage in `tests/receiving-pricing.test.js` |
| `RP-007` | Receiving quantity realism and purchase-order over-receive guards                             | `verified` | `api/tests/qa-round5-guards.integration.cjs`                                                         |
| `RP-008` | Inventory Settings margin/mode/rounding defaults feeding the price suggestion                 | `verified` | `tests/receiving-pricing.test.js`                                                                    |

---

### `RP-001`: Explicit operator consent (`dirty` rows only) — untouched panel writes nothing

- **Status:** `verified`
- **Requirement:** Opening or ignoring the pricing panel writes no prices; only rows explicitly edited or accepted by the operator enter `price_updates`, and only the exact fields the operator edited are written.
- **Acceptance criteria:**
  - A row becomes `dirty` only on manual edit or clicking the panel-level apply-suggestions action; selling-price and MRP consent are tracked independently.
  - Dirty rows survive line rebuilds keyed by item id so quantity edits do not discard decisions.
- **Verification:** `tests/receiving-pricing.test.js`; browser verification on the port build (§5.7) captured an untouched PO receiving payload with `price_updates: []`.

### `RP-002`: Single shared margin/markup arithmetic between server and browser

- **Status:** `verified`
- **Requirement:** Client and server execute the exact same `api/src/helpers/margin-pricing.js` file verbatim so suggestions never drift.
- **Acceptance criteria:**
  - Margin mode uses `cost / (1 - margin/100)` (invalid for `margin >= 100`); markup mode uses `cost * (1 + margin/100)`; negative or nonfinite margins are invalid. Blank rounding leaves the suggested **selling price** at exact POS cent precision using exact decimal half-cent rounding; a positive result too small to represent as one cent produces no suggestion rather than a destructive zero. When a branch configures a rounding step, only the suggested selling price rounds upward to that step; staff can still type any valid unrounded selling price manually.
  - Zero or negative cost returns `null` (no suggestion, never zero).
- **Verification:** `api/tests/receiving-pricing.integration.cjs`, `tests/receiving-pricing.test.js`

### `RP-003`: Blank price decisions mean "not decided" and never overwrite existing prices with zero

- **Status:** `verified`
- **Requirement:** Omitting or leaving selling price or MRP blank in a pricing row preserves the item's existing catalog value rather than writing `0`; applying suggestions must never mark or modify MRP.
- **Acceptance criteria:**
  - Blank selling price and blank MRP are omitted from `price_updates` and untouched by `applyReceivingPrice`.
  - Applying a suggestion writes only the suggested selling price (exact at cent precision when rounding is blank, or upward-rounded to a configured step); an existing MRP value and its dirty/consent state remain unchanged. Defined current selling/MRP values appear as normal dark input values; when no selling price is defined, the calculated suggestion appears only as grey placeholder text in the same Selling column. Clearing a defined input restores the catalog value when the operator leaves the field, because blank remains a keep-current decision rather than a deletion request; while editing, the cleared field stays empty so the next keystrokes can replace the price uninterrupted.
- **Verification:** `tests/receiving-pricing.test.js`, `api/tests/receiving-pricing.integration.cjs`

### `RP-004`: Before-write MRP cap validation (`selling_price <= mrp_price`) and detached PO-line guard

- **Status:** `verified`
- **Requirement:** Server validates `price_updates` against live catalog records before writing stock: selling above MRP blocks the whole save, and PO receivings refuse price updates for zero-quantity/deferred lines.
- **Acceptance criteria:**
  - Merged `selling_price > mrp_price` rejects the save before any receiving or item write.
  - When `source_po_id` is set, every `price_updates` item must have `quantity > 0` on the submitted receiving or the save is refused.
- **Verification:** `api/tests/receiving-pricing.integration.cjs`, `api/tests/qa-round5-guards.integration.cjs`

### `RP-005`: After-write per-row price apply with honest `price_results` reporting and `Receiving` history

- **Status:** `verified`
- **Requirement:** Validated price updates apply per row after the receiving write via `item.repository.applyReceivingPrice`, logging `Receiving` price history and returning per-row `price_results` including any race/hold refusals.
- **Acceptance criteria:**
  - Each row in `price_results` reports `{ item_id, item_name, applied, held, message }`.
  - A late price hold or race is reported honestly without silently dropping it.
- **Verification:** `api/tests/receiving-pricing.integration.cjs`

### `RP-006`: Permission gate (receiving write + item write for prices) and branch isolation

- **Status:** `verified`
- **Requirement:** Bare receiving requires receiving write; a non-empty `price_updates` array additionally requires item write (HTTP 403 otherwise) and must only update items accessible to the active branch.
- **Acceptance criteria:**
  - Non-empty `price_updates` without item write returns 403 (`Updating item prices requires item write permission`).
  - Foreign-branch items cannot be updated even when `branch_access` is empty/missing; non-empty `branch_access` is canonical and legacy `branch_id` is only a fallback when canonical access is absent or empty.
  - Operators without item-write permission do not see the browser pricing editor.
- **Verification:** `api/tests/receiving-pricing.integration.cjs`, DOM ACL coverage in `tests/receiving-pricing.test.js`

### `RP-007`: Receiving quantity realism and purchase-order over-receive guards

- **Status:** `verified`
- **Requirement:** Receiving creation, quantity-correcting edits, and partial-receive events reject malformed/negative quantities and refuse positive PO receiving quantities exceeding the PO's remaining outstanding quantity.
- **Acceptance criteria:**
  - Blank, nonfinite, or negative quantity fails before write (`Enter a valid non-negative quantity.`).
  - Over-receiving a PO line on create, edit, or partial receive fails before write naming the attempted quantity, item name, and allowed outstanding quantity. Voided receivings do not consume outstanding quantity, voiding a PO-linked receipt immediately recomputes the PO mirror, and the mirror counts physically received quantities rather than merely the face quantity of an open document. A PO-linked goods receipt is a physical receipt event and must remain `Received`; reopening it is rejected because voiding is the correction path. A nonempty malformed `source_po_id` rejects before write; valid links are trimmed/case-canonicalized before persistence and comparison. An existing receipt's purchase-order link is immutable: correct a wrong linkage by voiding and receiving again rather than moving the document between orders. A close-short receipt keeps cancelled remainder quantities as physical facts: metadata edits must not resurrect them, reopening is rejected in favor of void-and-correct, and exact line composition (item order, item identity and quantity, including zero-quantity rows) is immutable. A nonterminal PO whose active received quantity returns to zero returns from `partial` to `ordered`; terminal `closed`/`cancelled` states never reopen.
- **Verification:** `api/tests/qa-round5-guards.integration.cjs`

### `RP-008`: Inventory Settings margin/mode/rounding defaults feeding the price suggestion

- **Status:** `verified`
- **Requirement:** The suggestion defaults (margin value, margin/markup mode, and optional rounding step) live in Inventory Settings (not a Features card) so each branch configures its own pricing posture.
- **Acceptance criteria:**
  - `receiving_default_margin` (0-999 or blank), `receiving_margin_mode` (`margin` | `markup`), and `receiving_price_rounding_step` (blank or a cent-precision amount of at least 0.01) live in Inventory Settings and persist on `branches` with presence-gated writes, so an explicit blank survives partial saves; invalid values reject the save rather than clamping.
  - The pricing panel lazily reads the current branch document when the local settings cache has not been populated, then caches margin/mode and rounding step for offline use; an operator-touched margin/mode is never overwritten by that late load. Blank margin means no automatic suggestion value; blank rounding means no retail rounding. Browser-native malformed numeric input blocks the settings save rather than serializing as blank. Existing branch documents without the new field are equivalent to blank, so no migration or backfill is required. Every `general_settings` rebuild preserves those cached values.
- **Verification:** `tests/receiving-pricing.test.js`, `tests/universal-search.test.js`

## 3. Non-goals

- Stock receiving and price updates are **not** wrapped in a single multi-collection database transaction; validation runs before write and apply runs after write with explicit `price_results`.
- Receiving pricing does **not** clear an existing MRP when MRP is left blank.
- The margin helper does **not** implement tax-inclusive price cascades, supplier-specific pricing rules, or country-specific cash-rounding law. Rounding is entirely opt-in through the branch's explicit step.

## 4. Open questions

1. **Large-receipt lookup batching:** The browser currently issues per-line item lookups plus variant-family lookups; should this batch into a single bulk lookup endpoint?

---

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch._

### 5.1 UX flow

Implemented in `frontend/static/script/js/modules/js/receiving_add.js`. The same panel is mounted into ordinary receiving and the purchase-order receive overlay. Opening it loads live item data (expanding variant families in ordinary receiving, deduplicated by item), reads Inventory Settings defaults, and tracks selling/MRP consent independently. The upstream-style Selling and MRP columns carry the price logic without a separate Suggested column. Defined catalog prices appear as normal dark input values; for an item with no positive selling price, the calculated suggestion appears as grey placeholder text in the Selling input. Clearing a defined input restores the catalog value when the operator leaves the field, making keep-current visible without interrupting replacement typing. Applying suggestions is still an explicit action: the suggested selling value becomes a dark input value and a save decision, while MRP is never suggested or marked dirty. Dirty rows show a visible `Will be saved` badge that is added or removed immediately as the operator types or clears a decision. Browser-native incomplete numeric input (`validity.badInput`, such as `25e`) remains dirty and blocks save instead of being mistaken for a cleared decision. Cancelling the receiving form resets the pricing panel with the rest of the draft. PO receives include only positive-quantity lines, omit deferred zero-quantity lines, and restart with fresh pricing decisions for each overlay opening; opening a receiving edit likewise starts without decisions drafted against another document. On save, only explicitly dirty fields enter `price_updates`. Catalog item names are HTML-escaped in receiving lines, pricing validation, and server/pricing alert paths.

### 5.2 Request and response contract

Optional `price_updates` array (max 500 rows) on receiving create/update:

```json
"price_updates": [
  { "item_id": "665f0d…", "selling_price": 32.5, "mrp_price": 35 }
]
```

Each row must decide `selling_price`, `mrp_price`, or both (rounded to 2 decimals; unrelated keys stripped by `cleanRows`). Blank/null fields are undecided omissions, never zero. Duplicate, malformed, deleted-item, foreign-branch, receipt-unrelated and over-limit rows reject the save; variant-family siblings of received items remain eligible. Create responses carry `data.price_results`; update responses preserve the legacy numeric `data` modified count and add top-level `price_results`. Rows report at least `{ item_id, item_name, status, changed, applied, held, message }`.

### 5.3 Validation, guards, and apply phases

- `receiving.model.js` enforces quantity validation (`Enter a valid non-negative quantity.`), malformed/immutable PO-link validation, create/edit/partial-receive PO over-receive guards (`Cannot receive <qty> of <name> - only <allowed> is outstanding on this purchase order...`), the PO-linked `Received` invariant, and the detached PO-line guard (`Price updates can only be saved for purchase-order lines being received now.`). `po-receive-bridge` recomputes fulfilment from active receipts using explicit partial `qty_received` when present, face quantity only for fully received documents, and zero for open documents. Repeated PO lines for the same item carry stable positional `po_line_index` metadata on receiving lines so keyed receipts fulfil the exact ordered line, preserve its agreed cost, and cannot exceed that line’s remaining quantity even when the combined item total still has outstanding quantity elsewhere. Older keyless receipts remain one physical receipt pool allocated in line order, while outstanding quantity is still computed from the combined ordered quantity rather than double-counting each duplicate line. Fractional fulfilment uses a narrow floating-point tolerance, and browser purchase-order quantity displays clean that noise without changing stored values. Date-only expected-delivery values round-trip as calendar dates rather than branch-time instants. Legacy mark-received and receiving status transitions rehydrate stored line `tax`/`igst_tax`/`cgst_tax`/`sgst_tax` into the write path's `item_tax`/`gst` aliases before recalculation, preserving both tax rate and component amounts.
- Route validation rejects malformed rows before the controller; `receiving-pricing.validate()` then checks row shape, decided fields, ObjectIds, duplicates, live undeleted license items, fail-closed branch scope, numeric types, finite nonnegative numbers, receipt/variant-family membership, and merged `selling_price <= mrp_price`.
- `receiving-pricing.apply()` runs post-write through `item.repository.applyReceivingPrice`, re-checking tenant/branch scope, MRP cap and price-hold guards, writing decided fields, logging `Receiving` price history, nudging sync, and surfacing partial failures to the operator.

### 5.4 Permissions, settings, and sync classification

- Bare receiving: receiving write. Non-empty `price_updates`: also requires item write (403 otherwise); the browser editor carries the item/write ACL marker.
- Settings on `branches` (`global` lane): `receiving_default_margin`, `receiving_margin_mode`, `receiving_price_rounding_step`.
- No new collection: `items`, `price_history`, and `receivings` use their existing `branch` lanes. The pricing settings persist on the already synchronized branch document, so no new settings lane is required. `po_line_index` is positional line metadata inside the already-synchronized `receivings.items` documents, not a new collection or independent write lane, so no sync classification change is required.

### 5.5 Known limitations

- Non-transactional across `receivings` and `items`: a crash between the two phases can save stock without some/all reviewed price writes; per-row `price_results` report ordinary post-write refusals, but there is no crash recovery journal.
- Receiving creation still has no end-to-end idempotency key. In-flight double submission is guarded in the browser and price re-application itself is a no-op when unchanged, but an uncertain network retry can duplicate the receiving/stock write. This is a pre-existing receiving-write limitation outside the pricing slice.
- Price concurrency is last-writer-wins apart from the selling-price hold predicate; field-level consent reduces accidental overwrites but does not implement optimistic concurrency.
- PO over-receive validation reads current active receipts before the write but is not a cross-collection concurrency lock; simultaneous independent receipts can still race. Edits infer the stored `source_po_id` when the payload omits it, including the post-write PO mirror re-sync.
- PO mirror writes are deliberately fire-safe so a mirror failure never rejects the physical receipt. A failed mirror write has no retry journal and remains stale until a later linked receive/edit/void/status write recomputes it.
- Existing linked open/partial records are not backfilled or rewritten by this slice. They keep their physical facts; the partial-receive and status paths now enforce branch isolation and outstanding quantity before mutation and recompute the mirror after mutation. Because the stacked purchase-order linkage is not yet a released migration boundary, no blanket mirror backfill is included here.
- `below_cost` exists in `margin-pricing.js`, but receiving validation blocks only `exceeds_mrp`.
- Browser item detail/family lookup is per line rather than batched.

### 5.6 Tests

- `api/tests/receiving-pricing.integration.cjs` — validation-before-write, MRP cap, permissions, receipt/variant membership, branch/deletion filtering, apply-after-write, result reporting.
- `api/tests/qa-round5-guards.integration.cjs` — negative/realistic quantities, malformed/canonical/immutable PO-link guards, create/edit/unordered-line over-receive guards, close-short exact-composition/status immutability and duplicate-line physical distribution preservation, PO-linked reopening refusal, malformed/negative partial-receive quantity rejection, partial-receive branch isolation, legacy partial-receive resync/ceiling enforcement, void-then-correct PO fulfilment, detached price-update guards, edit-time PO-link inference, omitted-link Kenya cost/inclusive-tax fidelity, keyed duplicate-line persistence/allocation, metadata-edit key preservation, per-line over-receipt rejection, and impossible or type-coercible purchase-order line-index rejection.
- `tests/receiving-pricing.test.js` — DOM behavior: untouched writes nothing, suggestions, field-level dirty rows, blank MRP omission, variant deduplication, edit-context reset, lazy branch-default loading, exact-cent suggestions when rounding is blank and branch-configured upward rounded selling suggestions, upstream-column grey/dark price presentation and readable theme-aware contrast, blank-keeps-current semantics, the live `Will be saved` decision badge, persistent live MRP-cap advisory behavior, settings/search placement and ACL markup, incomplete numeric input rejection and visible/editably preserved incomplete inputs across pricing renders, cancel/reset disarmament, date-only west-of-UTC display, and HTML escaping of pricing alerts/receiving line item names.
- `tests/purchase-order-receive.test.js` — PO overlay mounting, deferred lines, exact payload consent, stale-state reset and before-POST validation, duplicate-line indexes/costs in the receiving payload, and clean fractional quantity display.
- `tests/universal-search.test.js` — exact-control discovery and restricted-user hiding for the new settings.
- `api/tests/unit/controllers/receivings.controller.test.js` — stored-link edit resync, mark-received/status mirror resync, and tax-rate/component rehydration when confirming a receipt or transitioning receiving status.
- `api/tests/unit/services/po-receive-bridge.test.js` — fulfilment synchronization, including repeated PO lines, exact keyed duplicate-line allocation/outstanding quantities, legacy keyless fallback, and fractional close precision.
- `api/tests/unit/models/receiving.model.test.js` — date-only expected-delivery serialization west of UTC.

### 5.7 Browser verification on the issue branch

Verified in Chromium against an isolated memory-backed MongoDB instance (`posnic_pr32_final`) and disposable application port `39217`. The broad browser regression passed 17/17 core checks and 10/10 hardening checks, covering untouched/consented pricing writes, blank-field omission, client and crafted-server validation failures, variant-family expansion, price-hold partial failure, settings validation/search, ordinary and purchase-order receiving, stale-state reset, offline settings fallback, interruption before write with retry, permissions, void-and-correct recovery, and exact replay. A targeted omitted-source PO-edit regression passed 4/4.

After the first backend hardening phase, the API was restarted and a targeted browser regression passed 11/11: positive ordinary pricing smoke, visible PO creation/receipt, edit-time over-receive rejection before write, legitimate omitted-source edit resyncing the PO, PO-linked reopening rejection before stock reversal, malformed-link rejection, immutable-link rejection, void/corrective re-receive recovery, legacy mark-received/PATCH mirror resync, legacy partial-receive outstanding enforcement/resync, and active-branch isolation. After the final canonicalization, close-short and partial-quantity hardening, the API was restarted again and a targeted current-tree browser regression passed 12/12: positive ordinary pricing smoke, padded-uppercase canonical link persistence/equivalence and PO mirror counting, malformed-link create/update rejection, close-short metadata preservation plus quantity/zero-line/duplicate-split/reopen rejection, atomic malformed/negative partial-receive rejection, and valid positive partial receive. A final duplicate-row close-short browser delta passed 2/2, including positional preservation of uneven `qty_received` distribution `[0,2]` during a metadata edit plus positive pricing smoke. A final omitted-link Kenya financial browser delta passed 4/4, covering purchase-unit cost and inclusive-tax fidelity for omitted-source edits carrying either `purchase_unit_cost` or only `item_price`, plus positive pricing smoke. Legacy migration fixtures were seeded directly in Mongo; server-driven negative paths were called through authenticated browser context when no visible surface exists. A legacy mismatched partial document whose face quantity differs from explicit `qty_received` is covered by browser-context endpoint evidence plus integration/unit tests.

Historical evidence from the superseded currency-aware retail-rounding revision: a broad Chromium/database regression against the rebased branch verified blank-keeps-current placeholders, INR cost `20` + margin `10%` suggesting selling `25` rather than exact `22.22`, exact ₹5 multiples remaining unchanged, per-row and bulk suggestion agreement, selling-only suggestion writes, no invented MRP, manual cent-level selling override `23.45`, deliberate MRP editing, validation failures for invalid margin/negative selling/above-MRP input, retry after validation failure, reload before save, current-table quantity/cost refresh, zero-cost behavior, and restricted-user hiding/API refusal. That run exposed one visible defect: the old check-icon save indicator did not update live when decisions were typed or cleared. After the indicator fix, a focused Chromium/database regression on commit `f376113b8` passed 6/6: the rebuilt bundle was live, no-MRP placeholders read `Current: None`, manual selling/MRP entry immediately showed visible `Will be saved` text without focus loss, clearing either decision removed the badge and omitted the row, the rounded INR selling suggestion remained `25` with MRP untouched, and the final save/database/history contained only the deliberate MRP write. Evidence is under `/tmp/pos-pr32-test/evidence/f376-willsave-badge/`; the user reproduction `RID-YD6J-000001` was preserved.

Historical evidence from that superseded currency-aware revision: after release review exposed currency-label parsing and live-advisory edge cases, a final Chromium smoke regression on commit `5fe526710` passed 4/4: the rebuilt bundle was live, INR rounding/MRP consent/badge behavior remained correct, an above-MRP warning naming one row remained visible while another row was edited validly and cleared only when the violating row was fixed, and browser-loaded currency parsing resolved Posnic `XOF`/`XPF` labels to their ISO codes. Evidence is under `/tmp/pos-pr32-test/evidence/5fe-pricing-smoke/`. After the advisory scope correction, a final Chromium validation on commit `2692bd26a` passed 4/4: pending-write above-MRP warnings persisted across unrelated valid edits, and untouched catalog violations stayed silent because blank rows are not pending writes.

After the 2026-12-25 rebase/review fixes, a fresh Chromium/database regression in a separate disposable instance (`posnic_pr32_reviewfix`, port `39218`; the manual `39217` environment was not consumed) covered incomplete selling/MRP input blocking and retry, cancel/reset disarmament, west-of-UTC expected-date display, duplicate-PO-line fulfilment, markup-named items, the then-current INR rounding, MRP consent, manual cent pricing, above-MRP validation, restricted-user UI/API refusal, and browser page errors. The first run passed those paths but exposed two defects: confirmation preserved tax rate/totals while zeroing stored CGST/SGST component amounts, and receiving-line insertion still interpreted catalog item markup even though pricing/server alerts were escaped. Both were fixed. A focused rebuilt-bundle retest passed 5/5: line Tax ₹36 and `cgst_tax`/`sgst_tax` 18/18 survived confirmation, footer totals remained correct, the markup item rendered as inert text without firing its handler, pricing/server alerts stayed textual, the then-current INR rule still suggested selling 25 for cost 20 + margin 10% with MRP untouched, and no browser page errors occurred. Evidence is under `/tmp/pos-pr32-test/evidence/reviewfix-browser-final/` and `/tmp/pos-pr32-test/evidence/reviewfix-followup-48b-50bc/`.

After the second review round, a focused Chromium/database regression on commits through `00d72dba3` passed 5/5: receiving only the second duplicate line sent `po_line_index: 1` at its agreed cost, the mirror became `[0,3]`, reopening offered only the first line outstanding at its own cost, final fulfilment became `[2,3]` with distinct receipt costs preserved, fractional `0.3 + 0.6` fulfilment closed exactly with zero outstanding, and legacy keyless receipts still allocated once in line order. A quick rebuilt-bundle check on `be2127b5d` then verified browser aggregate quantities display `0.9/0.9` and `Received 0.9 of 0.9` rather than floating-point noise while line quantities remain `0.3`/`0.6`. Evidence is under `/tmp/pos-pr32-test/evidence/po-line-identity-fractional/` and `/tmp/pos-pr32-test/evidence/be2127-fractional-format/`.

A final rebuilt-bundle Chromium/database regression on commits through `97880a1eb` passed 3/3: after receiving 0.1 of a 0.3 line, the displayed remaining maximum 0.2 was accepted rather than rejected because the raw remainder was `0.19999999999999998`; final mirror/status were `0.3`/closed with stock +0.3. In ordinary receiving pricing, physically typed incomplete MRP input `25e` produced browser-native `badInput`; a margin-triggered pricing rerender preserved that invalid decision, save visibly failed with `enter a valid MRP`, and no receiving, price-history, selling, or MRP write occurred. A final UX regression on `6a08b0dbd` then passed 2/2: physically typed incomplete MRP `25e` remained visible and editable through margin and suggest-prices renders, correcting it to 46 recovered validation, and the deliberate valid save wrote the intended selling/MRP update. Evidence is under `/tmp/pos-pr32-test/evidence/final-fractional-mrp-rerender/` and `/tmp/pos-pr32-test/evidence/final-incomplete-input-ux/`.

For the current opt-in rounding revision on commit `7a1127454`, a rebuilt-bundle Chromium/database regression in the isolated `39218/49218` environment passed 8/8: Inventory Settings showed the inline `No rounding` placeholder with no explanatory text below the input; blank rounding suggested exact selling `22.22` for cost `20` + margin `10%`; configured step `1` suggested whole-unit `23`; configured step `5` suggested exactly `100` for cost `3.30` + margin `96.7%`; clearing the step back to blank persisted and ordinary navigation revalidated the exact `22.22` behavior without a browser reload; manual selling `23.45` saved exactly with only `selling_price` in the payload while MRP stayed `50`; and no browser pageerrors or failed settings/receiving requests occurred. The visible edit-cost pencil was not used because it immediately persists `company_price`; draft cost setup was script-assisted and labeled as setup. Evidence is under `/tmp/pos-pr32-test/evidence/no-retail-rounding-delta/` with recording `/home/ubuntu/screencasts/rec-7d97897d-5c6f-4941-a60c-898feedf82c8/rec-7d97897d-5c6f-4941-a60c-898feedf82c8-edited.mp4`.

After the exact-cent review fixes on commit `0cd85bc25`, a rebuilt-bundle Chromium/database regression in the isolated `39218/49218` environment passed 8/8: pricing copy no longer promised unconditional or currency-based rounding; blank margin mode suggested `22.22` for cost `20` + margin `10%`; blank markup mode suggested `1.28` for cost `1.02` + margin `25%`; blank markup mode with internal draft cost `0.004` + margin `10%` produced no actionable zero suggestion; opt-in step `0.01` suggested `0.01` for that sub-cent case; step `5` still produced exactly `100` for cost `3.30` + margin `96.7%`; MRP stayed untouched; and no receiving/item/company-price write or browser pageerror occurred. Cost setup was script-assisted draft row setup because the visible edit-cost control immediately persists `company_price`. Evidence is under `/tmp/pos-pr32-test/evidence/review-fixes-exact-cent/` with recording `/home/ubuntu/screencasts/rec-2df213b6-5b0e-4259-8730-49c63bb7c223/rec-2df213b6-5b0e-4259-8730-49c63bb7c223-edited.mp4`.

For the current upstream-column UX revision implemented in commits `b702979b3` and `0292b7a39`, a rebuilt-bundle Chromium/database regression in the isolated `39218/49218` environment passed 8/8: exact headings were `Items / Qty / Cost / Selling / MRP` with no separate `Suggested`, `New selling price`, or `New MRP (optional)` column; defined selling `23.45` and MRP `50` rendered as dark input values without becoming pending writes; an undefined-selling item showed calculated `22.22` as the grey numeric Selling placeholder; clicking `Suggest prices` converted it to dark `22.22`, showed `Will be saved`, and saved only `selling_price`; incomplete `1e` blocked save without a POST and corrected manual `23.45` retried successfully; clearing defined selling/MRP restored catalog `23.45`/`50` on leaving the field, removed the badge, and saved `price_updates: []`; and corrected authenticated restricted replay remained 403 with no write. The first visual contrast pass exposed that POS's global faint `::placeholder !important` rule still overrode the module color. After the cascade fix, a focused rebuilt-browser retest passed 4/4: the placeholder computed to active theme-muted `rgb(101, 109, 118)` at opacity `0.75`, accepted input text computed dark `rgb(31, 35, 40)`, luminance separation was `73.4384`, and columns/acceptance/MRP behavior remained unchanged. Evidence is under `/tmp/pos-pr32-test/evidence/pricing-column-ux/` and `/tmp/pos-pr32-test/evidence/pricing-css-visual-fix/` with recordings `/home/ubuntu/screencasts/rec-9f88fb10-3b73-444a-b494-0ee43b741a7c/rec-9f88fb10-3b73-444a-b494-0ee43b741a7c-edited.mp4` and `/home/ubuntu/screencasts/rec-fd7cd729-6451-42fd-8982-f1e5800799c1/rec-fd7cd729-6451-42fd-8982-f1e5800799c1-edited.mp4`. A review-driven keyboard regression on commit `6fb0a51c3` then passed 4/4: Ctrl+A/Backspace left a cleared defined selling input empty while focused, replacement typing produced exactly `24.45` rather than concatenating into the restored catalog value, clearing again and leaving the field restored `23.45` with no badge, the saved payload was `price_updates: []`, and grey/dark columns/MRP behavior did not regress. Evidence is under `/tmp/pos-pr32-test/evidence/clear-edit-focus-regression/` with recording `/home/ubuntu/screencasts/rec-8c1b97d3-a065-4891-962f-07a902b60243/rec-8c1b97d3-a065-4891-962f-07a902b60243-edited.mp4`.

The exact-replay probe confirmed the documented residual receiving-write limitation: two verbatim identical POSTs can both succeed and duplicate stock because receiving creation has no end-to-end idempotency key. Deterministic post-write/response-loss uncertainty, simultaneous over-receive races, PO-linked close-short metadata/mirror interaction, concurrent partial receives, multiple accessible branches, multiple distinct purchase orders in the visible UI, branch isolation of the legacy mark-received/PATCH endpoints specifically, purchase-order embedded receive pricing in the configurable-rounding revision, variant-family browser expansion in the configurable-rounding revision, and sync propagation to another installation were not browser-tested.
