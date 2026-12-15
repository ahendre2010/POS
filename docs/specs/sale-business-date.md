# Sale business date specification

- **Requirement prefix:** `SBD-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/services/sale.service.js`
  - `api/src/helpers/sale-business-date.js`
  - `frontend/static/script/js/core/PosnicPro.js`
  - `frontend/static/script/js/modules/js/sales.js`
  - `api/tests/unit/helpers/sale-business-date.test.js`
  - `api/tests/unit/services/sale-date-timezone.test.js`

## 1. Purpose and problem statement

A sale's `date` is the business timestamp of the sale moment in the selling branch's timezone. MongoDB stores a `Date` as one UTC instant; the branch timezone is therefore required whenever an operator-facing date/time without an offset is read or written. That conversion must happen exactly once and must be identical on every sale write path.

GitHub issue #19 shows a completed sale whose original `created_date` was the expected night-time sale moment while the edited `date` moved forward by exactly the Asia/Calcutta offset. The sale disappeared from the correct day's sales history. The write paths involved are upstream-owned sale-write machinery, so the correction must be narrow and preserve existing sale, payment, stock, restaurant, and return behavior.

## 2. Requirements

### Status summary

| ID       | Requirement                                                                 | Status | Verification |
| -------- | --------------------------------------------------------------------------- | ------ | ------------ |
| `SBD-001` | Branch-timezone sale business date is written once on every sale write path | `open` | TBD (open)   |

---

### `SBD-001`: Branch-timezone sale business date is written once on every sale write path

- **Status:** `open`
- **Requirement:** Every sale write path that accepts or preserves a business date must produce the same stored UTC instant for the same branch-local sale moment, independent of the server process timezone and independent of the browser timezone. Operator-facing date/time strings that carry no offset are branch-local wall time. ISO/RFC timestamps carrying an explicit offset or `Z` are already instants and must not be reinterpreted as branch wall time. Editing an existing sale and completing payment must not repeatedly apply the branch offset.
- **Acceptance criteria:**
  - Add/save of a paid sale in a non-UTC branch stores `date` and `created_date` as the same instant represented by the submitted branch-local wall time.
  - Edit of an existing sale preserves the intended business instant; loading and saving it without changing the visible date is lossless.
  - Payment completion of an initially unpaid, held, parked, KOT, or table-order sale uses the same parsing invariant and does not shift the business date by the branch offset. Restaurant settlement behavior that intentionally records settlement time remains unchanged.
  - Full and partial returns do not move the original sale's business date except through the existing documented sale-edit semantics.
  - A sale before midnight and a sale after 18:30 UTC in an Asia/Calcutta branch (the midnight-crossing cases) appear in sales history on the branch-local calendar day on which the sale occurred.
  - Automated coverage runs the same assertions with the Node process in at least two different `TZ` values, one different from the branch timezone, and passes unchanged.
  - Browser verification completes a sale end to end including payment in a non-UTC branch and confirms the night-time sale appears in sales history for the correct branch-local day.
- **Verification:** TBD (open)

## 3. Non-goals

- Do not redesign sale numbering, payment state, restaurant settlement semantics, stock movement timestamps, or return accounting.
- Do not make the server timezone part of the correctness invariant.
- Do not silently rewrite historical sales with a migration that guesses direction. Existing databases may contain both correct instants and offset-shifted instants, and the correct repair direction depends on evidence such as `created_date`, `updated_date`, register entries, receipt text, and operator knowledge.

## 4. Open questions

- None for the write invariant. Historical repair is operator-assisted rather than automatic: if records are deterministically shifted, an explicitly run repair script may compare the affected `date` with independent evidence and write only operator-selected or rule-proven rows. Any such script must print a dry-run plan first and must never infer direction solely from the branch offset.

## 5. As-built reference

Currently unimplemented; this requirement records the defect in GitHub issue #19 before implementation. The as-built contract, test pointers, and repair guidance are updated with the implementation.
