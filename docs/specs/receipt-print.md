# Receipt and print output specification

- **Requirement prefix:** `RCP-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `frontend/static/script/js/core/receipt-data.js`
  - `frontend/static/script/js/core/tender-receipt.js`
  - `frontend/static/script/js/core/receipt-designer.js`
  - `frontend/static/script/js/core/print-settings.js`
  - `frontend/static/script/js/modules/js/sales_view.js`
  - `frontend/modules/sales_write.html` (sale-completion tender screen)

## 1. Purpose and problem statement

The receipt is the shop's document handed to the customer. Whatever the
operator sees internally, the printed/previewed customer receipt must be
truthful about payment, must carry the sale's line items, and must not leak
internal sentinel values or internal-report phrasing.

Core invariants:

1. **Truthful payment status.** A receipt printed after payment states the
   payment status truthfully: fully paid sales say `PAID` with the tender
   type(s); partially paid sales say so with the balance due; credit/unpaid
   sales never claim to be paid.
2. **No internal sentinels on paper.** Database default sentinel values
   (such as the literal string `default` used for an unset custom header)
   are internal and must never appear in customer-facing output.
3. **Items and totals agree.** A receipt whose line-item rows are empty
   while the grand total is nonzero is a broken receipt; preview and print
   must read items from the same sale the total comes from.
4. **Operator customization is respected.** A shop that typed its own
   heading or header text keeps it; these requirements govern only defaults
   and internal leakage.

## 2. Requirements

### Status summary

| ID        | Requirement                                                                          | Status     | Verification                                                                                                   |
| --------- | ------------------------------------------------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------- |
| `RCP-001` | Truthful payment status (PAID / partial / credit) and tender type printed            | `verified` | `tests/receipt-completion.test.js`; browser-verified full and partial completions                              |
| `RCP-002` | Internal sentinel `default` never printed on customer receipts                       | `verified` | `tests/receipt-completion.test.js` sentinel test; browser-verified previews and prints                         |
| `RCP-003` | Receipt document title is customer-appropriate, not internal-report phrasing         | `verified` | Browser-verified completion preview/prints carry `TAX INVOICE`/`RECEIPT`; card renamed to `Sale print preview` |
| `RCP-004` | Completion-preview line items and totals agree with the sale                         | `verified` | `tests/receipt-completion.test.js` completion test; browser-verified full and partial completions              |
| `RCP-005` | Completion-screen print actions surface a printable receipt and never close the flow | `verified` | `tests/receipt-print-actions.test.js`; browser-verified headed completion prints                               |

---

### `RCP-001`: Truthful payment status and tender type on the receipt

- **Status:** `verified`
- **Requirement:** When a receipt is printed or previewed after payment is
  completed, the customer-facing receipt states the payment status
  truthfully and names the tender type(s) used. This is a spec update
  requested by the user: a fully paid sale's receipt must say `PAID`.
- **Acceptance criteria:**
  - A sale paid in full prints/preview-renders a visible `PAID` status and
    the tender type (e.g. Cash, Card, UPI) with the tendered amount(s).
  - A partially paid sale does **not** say `PAID`; it shows the amount
    tendered and the balance due.
  - A credit/unpaid sale does **not** say `PAID`; it shows the credit or
    due state truthfully.
  - A receipt rendered while payment is still being collected (before
    saving) does not invent a paid status.
  - The status appears in both thermal and sheet (A4) outputs, in the
    designer path and, where the legacy template has a payment-status slot,
    in the legacy template path.
- **Verification:** `node --test tests/receipt-completion.test.js` (designer
  paid/partial/credit/legacy-spelling/pre-payment cases); browser evidence on
  port 3122 / `PosnicPro_port_receipt`: a fully paid completion printed
  `Payment Cash` + `Payment Status Paid` on the preview and the print
  surface, a partial completion printed `Payments/Credits`, `Balance Due`
  and `Payment Status Partially Paid`, and the pre-payment cart preview
  printed no payment rows at all.

### `RCP-002`: Internal sentinel `default` never printed

- **Status:** `verified`
- **Requirement:** The branch record's unset-header sentinel (the literal
  string `default` in `header_print`) is an internal value. It must never
  appear in the receipt preview or any printed output. Internal selector
  labels in settings UI may keep it.
- **Acceptance criteria:**
  - A branch whose `header_print` is exactly `default` produces a receipt
    with no `default` text anywhere in the completion-screen preview,
    thermal print output, or A4 print output.
  - A branch with a real custom header still prints that header verbatim.
  - The footer sentinel, if any, is treated identically.
- **Verification:** `node --test tests/receipt-completion.test.js` sentinel
  test (empty output for `default`, verbatim output for a real header, both
  layouts); browser evidence: no `default` text in any preview or print of the
  test branch whose `header_print` is the sentinel.

### `RCP-003`: Customer-appropriate receipt document title

- **Status:** `verified`
- **Requirement:** The customer receipt carries customer-appropriate
  document phrasing (e.g. `Tax invoice`, `Bill`, `Receipt` according to the
  sale state and tax registration), never internal-report phrasing such as
  `SALE SUMMARY`. An operator-chosen custom heading is respected.
- **Acceptance criteria:**
  - Neither the completion-screen preview nor any printed output shows
    `SALE SUMMARY` as part of the receipt document itself.
  - The operator-facing completion screen may keep its own card headings;
    this requirement governs only the receipt document.
  - A custom heading the operator configured in the receipt designer is
    printed unchanged.
- **Verification:** browser evidence on port 3122 / `PosnicPro_port_receipt`
  (a GST-off shop): the completion-screen document carries the
  customer-appropriate title for the sale state and tax registration (`BILL`
  while payment is being collected, `RECEIPT` on the completed sale), the
  card above it reads `Sale print preview`, and no printed or previewed
  output contains `SALE SUMMARY`. Operator designer headings are rendered
  unchanged (covered by the unchanged `tests/receipt-designer.test.js`
  suite).

### `RCP-004`: Completion-preview line items agree with totals

- **Status:** `verified`
- **Requirement:** The sale-completion screen receipt preview shows every
  line item of the sale with its quantity, rate and amount, and the
  item-derived figures (total quantity, sub total) agree with the grand
  total. An empty item table beside a nonzero grand total is a defect.
- **Acceptance criteria:**
  - After adding two or more items to the cart and opening the tender
    screen, the preview lists each item with correct quantity and amount.
  - Total quantity and sub total in the preview match the cart.
  - The same holds in the actual thermal and A4 print outputs of the
    completed sale.
- **Verification:** `node --test tests/receipt-completion.test.js` completion
  test; browser evidence: the completion preview of the browser-verified
  sale lists every line item with correct quantity and amount, and the root
  cause (rendering the emptied live cart instead of the completed sale) is
  covered by the live-cart test in the same file.

### `RCP-005`: Completion-screen print actions surface a printable receipt and never close the flow

- **Status:** `verified`
- **Requirement:** (Defect-driven, GitHub issue #37.) The **Print receipt**,
  **Thermal** and **A4** actions on the sale-completion panel must always
  produce a printable surface - the browser print dialog carrying the receipt
  document in the browser, or the printer pipeline on desktop - and must never
  silently no-op. Printing is one of several things the operator may still do
  on the completion panel (reprint, SMS, WhatsApp, close), so invoking it must
  not close the completion flow or navigate the till back to New Sale as a
  side effect. The panel closes only through the operator's own close/new-sale
  action or the uninterrupted auto-close countdown that the print click itself
  already holds.
- **Acceptance criteria:**
  - Clicking **Print receipt** on the completion panel invokes the receipt
    document render and the browser `print()` surface exactly once per click,
    with the completed sale's content.
  - Clicking **Thermal** or **A4** does the same in the chosen paper layout,
    overriding nothing permanently.
  - After any print action completes, fails, or is cancelled, the completion
    panel is still open with the sale preview visible; the auto-close countdown
    is not restarted by the print.
  - No print invocation can deadlock later print actions: whatever happens in
    the print surface (dialog cancelled, `afterprint` never fired, render
    error), a subsequent click on any print action prints again.
  - A failed print surfaces an operator-visible error rather than silence.
- **Verification:** `node --test tests/receipt-print-actions.test.js` (the
  missing-afterprint deadlock settles and later prints are not swallowed;
  workspace-preserving prints never invoke `afterPrint` while ordinary prints
  keep the upstream reset; the completion-panel wiring is pinned); browser
  evidence on port 3122 / `PosnicPro_port_receipt` (Chrome headless, where the
  print surface is non-blocking): Print receipt, Thermal and A4 each invoked
  the print surface with the completed sale's document, `afterPrint` was never
  invoked for the completion prints, the completion panel stayed open well past
  the auto-close countdown, and after the deadlock-breaking fallback window a
  subsequent click on any print action printed again rather than being
  swallowed.

---

## 3. Non-goals

- Redesigning the receipt template system or migrating shops between
  legacy templates and the receipt designer.
- Changing operator-facing card headings on the completion screen beyond
  what `RCP-003` requires for the receipt document itself.
- Purchase-side or kitchen print output, except where the shared extractor
  (`receipt-data.js`) is corrected.

## 4. Open questions

- Whether the legacy-template print path should be retired in favour of
  the designer everywhere; out of scope for this slice.

## 5. As-built reference

Implemented on `issue/37-receipt-print`:

- `frontend/static/script/js/core/tender-receipt.js` - the completion screen
  (the `#newsalespage` state) fetches the sale that just completed and renders
  THAT, instead of the live cart that `cartOrderSubmit` had already emptied;
  this was the root cause of the empty line items beside a correct grand
  total. The live-cart preview while payment is still being collected is
  unchanged. The `default` header/footer sentinel maps to empty output in
  both the legacy document and the designer.
- `frontend/static/script/js/core/receipt-designer.js` - completed sales
  print a payment-status line: the server's stored `payment_status` when
  present (canonicalized through the language pack, including the legacy
  misspelling `Partialy Paid`), otherwise derived from
  `payment_pending`/`partial_balance`/`partial_check`. No payment rows print
  before the sale exists. The print document settles whether or not
  `afterprint` ever fires inside the sandboxed print frame: the print promise
  previously hung forever when `afterprint` never came, and the active-sale
  guard then swallowed every later print click in silence. Chromium's
  blocking print dialog settles a beat after `print()` returns; non-blocking
  browsers keep the `afterprint` path with a long deadlock-breaking fallback.
- `frontend/static/script/js/modules/js/sales_view.js` - the legacy template
  path applies the same truthfulness: no invented `Paid` for undefined
  status, figures-derived fallback, canonical spelling, and the A4
  payment-status row is shown for every completed sale. Boolean
  `partial_check` values are normalized to the template's string contract.
  `printSale` accepts print options and hands them to the designer print.
- `frontend/static/script/js/modules/js/sales.js` - the completion panel's
  Print receipt, Thermal and A4 actions pass `preserveWorkspace`: printing
  never closes the completion flow, so the preview, reprint buttons and
  send actions remain available until the operator closes the panel or the
  uninterrupted countdown ends. Auto-print on completion keeps the upstream
  reset behavior.
- `frontend/modules/sales_write.html` - the completion preview card reads
  `Sale print preview` instead of `SALE SUMMARY`.
- `languages/_english.json` - the now unreferenced `lang_sale_summary_2`
  key is dropped (the i18n coverage suite fails on keys nothing references);
  `api/src/catalogs/wording-core.json` and
  `api/src/catalogs/document-wording.json` are regenerated mechanically by
  `scripts/build-wording-catalog.js`, which is what carries the payment-status
  wording into the document catalog the print path resolves.

Regression coverage: `tests/receipt-completion.test.js` (9 tests, all named
with the requirement they verify) and `tests/receipt-print-actions.test.js`
(3 tests pinning the `RCP-005` print behavior).
