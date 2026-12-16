# Sale business date specification

- **Requirement prefix:** `SBD-###`
- **Workflow:** [Spec-driven development workflow](../SPEC_WORKFLOW.md)
- **Audience:** owner/maintainer of this fork.
- **Primary files:**
  - `api/src/services/sale.service.js`
  - `api/src/helpers/sale-business-date.js`
  - `api/tests/unit/helpers/sale-business-date.test.js`
  - `api/tests/unit/services/sale.service.test.js`
  - `api/tests/business-return.integration.cjs`

## 1. Purpose and problem statement

A sale's `date` is the business timestamp of the sale moment in the selling branch's timezone. MongoDB stores a `Date` as one UTC instant; the branch timezone is therefore required whenever an operator-facing date/time without an offset is read or written. That conversion must happen exactly once and must be identical on every sale write path.

Upstream GitHub issue #19 shows a completed sale whose original `created_date` was the expected night-time sale moment while the edited `date` moved forward by exactly the Asia/Calcutta offset. The sale disappeared from the correct day's sales history. The write paths involved are upstream-owned sale-write machinery, so the correction must be narrow and preserve existing sale, payment, stock, restaurant, and return behavior. This specification closes the loop on upstream issue #19 in ported form (tracked here as issue #38): the fix is intentionally minimal and upstreamable as a bugfix.

## 2. Requirements

### Status summary

| ID        | Requirement                                                                 | Status     | Verification |
| --------- | --------------------------------------------------------------------------- | ---------- | ------------ |
| `SBD-001` | Branch-timezone sale business date is written once on every sale write path | `verified` | See §5.5     |

---

### `SBD-001`: Branch-timezone sale business date is written once on every sale write path

- **Status:** `verified` — this is the ported resolution of upstream issue #19.
- **Requirement:** Every sale write path that accepts or preserves a business date must produce the same stored UTC instant for the same branch-local sale moment, independent of the server process timezone and independent of the browser timezone. Operator-facing date/time strings that carry no offset are branch-local wall time. ISO/RFC timestamps carrying an explicit offset or `Z` are already instants and must not be reinterpreted as branch wall time. Editing an existing sale and completing payment must not repeatedly apply the branch offset.
- **Acceptance criteria:**
  - Add/save of a paid sale in a non-UTC branch stores `date` and `created_date` as the same instant represented by the submitted branch-local wall time.
  - Edit of an existing sale preserves the intended business instant; loading and saving it without changing the visible date is lossless.
  - Payment completion of an initially unpaid, held, parked, KOT, or table-order sale uses the same parsing invariant and does not shift the business date by the branch offset. Restaurant settlement behavior that intentionally records settlement time remains unchanged.
  - Full and partial returns do not move the original sale's business date except through the existing documented sale-edit semantics.
  - A sale before midnight and a sale after 18:30 UTC in an Asia/Calcutta branch (the midnight-crossing cases) appear in sales history on the branch-local calendar day on which the sale occurred.
  - Automated coverage runs the same assertions with the Node process in at least two different `TZ` values, one different from the branch timezone, and passes unchanged.
  - Browser verification completes a sale end to end including payment in a non-UTC branch and confirms the night-time sale appears in sales history for the correct branch-local day.
- **Verification:** §5.5

## 3. Non-goals

- Do not redesign sale numbering, payment state, restaurant settlement semantics, stock movement timestamps, or return accounting.
- Do not make the server timezone part of the correctness invariant.
- Do not silently rewrite historical sales with a migration that guesses direction. Existing databases may contain both correct instants and offset-shifted instants, and the correct repair direction depends on evidence such as `created_date`, `updated_date`, register entries, receipt text, and operator knowledge.

## 4. Historical data repair guidance

No automatic migration is supplied. The observed live evidence proves one deterministic candidate class, not a database-wide rule:

1. identify candidate sales where an independent original timestamp is known to be correct (for example `created_date`, a register entry, receipt reprint text, or operator-verified sale time);
2. compare that evidence with the later `date` and branch timezone;
3. only where the evidence proves the edit added exactly one branch offset, repair by subtracting that same offset from `date` (and, when the row's audit fields were overwritten by the same write, the corresponding business audit field according to the operator-approved plan);
4. export a backup and print a dry-run plan before any write.

Do not infer direction solely because `date` is the branch offset away from `created_date`. A sale originally written through the defective parser can already be shifted in the opposite direction, and subtracting the branch offset again would corrupt it. The single live example is enough to guide operator-selected repair, not enough to prove every similar-looking row. For that reason this change intentionally ships documentation rather than a guessing migration or script.

## 5. As-built reference

_Everything below describes the currently implemented behavior on this branch._

### 5.1 Write contract

`api/src/helpers/sale-business-date.js` is the single parsing boundary used by `processSale`:

- missing, `Date`, moment, and numeric inputs remain exact instants (`missing` means the server's current time, as before);
- ISO/RFC strings with `Z`, an explicit numeric offset, or an explicit GMT/UTC zone pass through as exact instants;
- operator wall-clock strings without an offset are parsed strictly in the selling branch timezone;
- accepted wall-clock forms include the sale date picker (`YYYY/MM/DD hh:mm A`), the sale-detail representation (`MM/DD/YYYY hh:mm pm`), date-only forms, 24-hour forms, and ISO-shaped local forms without an offset;
- invalid input is rejected as `Invalid sale date.` rather than silently written;
- an unknown branch timezone falls back deterministically to UTC rather than depending on the host.

`processSale` resolves the zone from `context.branchSettings.time_zone` (with legacy `timezone`/`context.timeZone` fallbacks) and uses the parsed instant once for both insert and update data.

### 5.2 Write paths

- **Add/Hold:** the browser submits `#time-format` as branch wall time, for example `2026/12/15 11:35 PM`; it is converted once in the branch zone.
- **Edit/payment completion:** the controller intentionally uses process `Edit` for an update of an existing sale, including payment completion after a first save. The sale-detail GET already renders `date` as branch wall time. The browser historically round-trips that text unchanged, so no frontend conversion is required; the server now interprets it in the branch zone rather than the server zone.
- **KOT/table-order settlement:** `restaurant-sale-time.js` deals in exact `Date` instants. Its intentional settlement semantics remain: unpaid restaurant settlement moves `date` to settlement time and writes `settled_at`, while preserving `order_date`; non-settlement edits preserve the existing sale date. `new Date(restaurantTime.date)` in `sale.service.js` copies that exact instant and is not the double-conversion source.
- **Return:** return processing writes return/refund/register timestamps with `new Date()` but does not rewrite the original sale `date`; regression coverage asserts that the original invoice instant is unchanged.

### 5.3 Root cause of upstream issue #19

The corrupting write was the update path `PUT /sales/:id` → `processSale(..., 'Edit', ...)`. Payment completion after an initial save uses this same path, which is why the affected row carried process `Edit` rather than a distinct payment process.

Before this fix, `sale.service.js` executed `new Date(data.date)`. The till submits a branch-local wall-clock string without an offset. JavaScript interprets that string in the Node process timezone. When the Node process was effectively UTC and the branch was Asia/Calcutta, `2026/12/15 11:35 PM` was stored as `2026-12-15T23:35:00Z` instead of the correct `2026-12-15T18:05:00Z` — exactly +5:30. The first save can be correct when its payload omitted `date` or carried an exact instant, while the later edit/payment payload carried the wall-clock string, which explains why the original `created_date` could be correct and the edited `date` shifted exactly once. The defect is not machine-specific: any server/browser/branch timezone combination can expose it because the input's timezone was implicit.

### 5.4 Sync decision

No new collection or persisted field is introduced. `sales` is already classified as a branch-synchronized collection in `api/src/sync/collections.json`, and the existing document lane carries `date`, `created_date`, `updated_date`, `settled_at`, and `order_date`. This correction changes how one existing field is written, so no POS/Gateway/sync-agent lane change is needed. The private Gateway and sync-agent are outside this checkout; there is no new sync behavior for them to implement.

### 5.5 Verification evidence

Automated, run with the Node process in `America/New_York` while the branch under test is `Asia/Calcutta`:

- `TZ=America/New_York npx jest tests/unit/helpers/sale-business-date.test.js --runInBand` — 7/7 passed, including midnight-boundary, explicit-instant, RFC-zone, API-detail wall-clock, and server-`TZ` mutation coverage. Repeated with `TZ=UTC` — 7/7 passed unchanged.
- `TZ=America/New_York npx jest tests/unit/services/sale.service.test.js --runInBand -t 'branch wall time|ISO instant|offset shift|settlement clock'` — 4/4 selected tests passed: Add, exact ISO write, Edit/payment round-trip, and KOT settlement semantics.
- `TZ=America/New_York node --test tests/business-return.integration.cjs` — 8/8 passed; the shared return fixture now asserts the original sale business date does not move.

Browser end-to-end evidence on the isolated port instance (`127.0.0.1:3124`, database `PosnicPro_port_saledate`):

- API server timezone: UTC; browser timezone: America/New_York; branch timezone: Asia/Calcutta.
- A sale was entered at branch wall time `2026/12/15 11:35 PM` and completed with Cash payment.
- Stored Mongo values after Add were `date = created_date = updated_date = 2026-12-15T18:05:00.000Z`, the correct UTC instant for 23:35 in Asia/Calcutta.
- The sale was reopened and saved through the edit/payment completion path (process `Edit`); stored `date`, `created_date`, and `updated_date` remained `2026-12-15T18:05:00.000Z` — no second application of the branch offset.
- Sales History displayed the completed sale as `15/12/2026 11:35 PM`, the correct branch-local night-time day.

### 5.6 Known limits

- The sale-history preset/date-range machinery is outside this write-path fix. This verification proves the stored business instant and rendered sale history day; it does not redesign every reporting boundary.
- Other modules sharing generic date helpers were deliberately not changed. Their write paths have not been brought under this sale-specific invariant.
- No automatic repair migration is supplied; see §4.
