# Spec-driven development workflow

This fork follows spec-driven development. Specifications in [specs/](specs/) are the authoritative source of truth for what each onboarding feature must do, what it deliberately does not do, and what is actually built and verified today.

## 1. Core rules

1. **Specs lead implementation.** Every new capability or behavior change is written into its owning spec as an `open` requirement with testable acceptance criteria _before_ implementation begins.
2. **Requirements and as-built details stay separate.** Normative requirements (what/why and acceptance criteria) live in `## 2. Requirements`. Implementation details (endpoints, schemas, file paths, known limitations) live in `## 5. As-built reference`. Never blur a planned requirement into the as-built reference, and never pretend an unverified implementation is verified.
3. **Every requirement has a stable ID.** IDs are never renumbered or reused after a requirement is retired or superseded.
4. **Commits reference requirement IDs.** Implementation and test commits cite the requirement ID(s) they implement or verify (for example, `Implements BC-002` or `Verifies BC-007`).
5. **QA maps to acceptance criteria.** Automated tests and manual QA passes verify requirements against their written acceptance criteria. A requirement moves to `verified` only when every acceptance criterion has passing test or recorded QA evidence.
6. **Specs update in the same commit as behavior changes.** Changing code behavior without updating the owning spec (and [FORK_MODULES.md](FORK_MODULES.md) / [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md) where applicable) leaves the change incomplete.

## 2. Spec registry and requirement ID prefixes

Each feature spec owns a short uppercase prefix followed by a three-digit zero-padded number:

| Prefix    | Spec file                                                  | Feature area                                                     |
| --------- | ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `BC-###`  | [specs/business-catalog.md](specs/business-catalog.md)     | Business catalog taxonomy, seeding, and item types               |
| `SKU-###` | [specs/sku-schemes.md](specs/sku-schemes.md)               | SKU schemes and internal identifiers                             |
| `SW-###`  | [specs/startup-wizard.md](specs/startup-wizard.md)         | First-run install wizard and install lock                        |
| `PI-###`  | [specs/purchase-intake.md](specs/purchase-intake.md)       | Purchase intake and supplier-line review                         |
| `RP-###`  | [specs/receiving-pricing.md](specs/receiving-pricing.md)   | Receiving pricing, margin helper, MRP cap and GST threshold hint |
| `BA-###`  | [specs/bulk-item-add.md](specs/bulk-item-add.md)           | Bulk item intake grid and internal identifiers                   |
| `HSN-###` | [specs/hsn-gst.md](specs/hsn-gst.md)                       | Offline HSN/SAC directory and conservative GST suggestions       |
| `RCP-###` | [specs/receipt-print.md](specs/receipt-print.md)           | Sale-completion receipt truthfulness and print actions           |
| `SBD-###` | [specs/sale-business-date.md](specs/sale-business-date.md) | Branch-timezone sale business date on every sale write path      |

Further prefixes are minted in this table as new feature specs land.

When a requirement spans two user surfaces, mint an ID in each affected spec and cross-reference them so each spec remains self-contained for review and QA.

## 3. Requirement status lifecycle

Every requirement carries exactly one status:

| Status        | Meaning                                                                                                      | Transition rule                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `open`        | Approved requirement not yet implemented.                                                                    | Written before coding starts.                                                                |
| `implemented` | Code exists on the branch, but one or more acceptance criteria lack test/QA verification.                    | Set in the implementation commit; note what remains unverified.                              |
| `verified`    | Code exists and every acceptance criterion is backed by passing automated tests and/or recorded QA evidence. | Set when tests/QA pass; cite the exact test file(s) or QA round in the `Verification` field. |
| `deferred`    | Deliberately parked out of current scope.                                                                    | Keeps its ID and rationale so it is not accidentally reinvented.                             |
| `superseded`  | Replaced by a newer requirement.                                                                             | Link the replacement ID; never delete or reuse the old ID.                                   |

Status honesty rules:

- Do not mark a requirement `verified` based on code inspection alone.
- If a known defect breaks an acceptance criterion, keep the requirement `implemented` (or note the gap explicitly) and link the limitation in `## 5. As-built reference`.
- Do not list `open` requirements inside `## 5. As-built reference`.

## 4. Standard spec layout

Every file in `fork-docs/specs/` follows the same five-section layout:

1. **Header** — spec ID prefix, audience, primary implementation files, and links to related docs.
2. **`## 1. Purpose and problem statement`** — what problem the feature solves, core invariants, and user value.
3. **`## 2. Requirements`** — a summary status table (`ID | Requirement | Status | Verification`) followed by one `### <ID>: <Title>` block per requirement containing:
   - **Status:** `open` | `implemented` | `verified` | `deferred` | `superseded`
   - **Requirement:** concise what/why statement
   - **Acceptance criteria:** concrete, checkable conditions
   - **Verification:** test files or `TBD (open)`
4. **`## 3. Non-goals`** — explicit boundaries of what the feature must not do.
5. **`## 4. Open questions`** — unresolved product, architecture, or operational questions requiring a decision.
6. **`## 5. As-built reference`** — truthful description of the currently shipped UX flow, HTTP/service contracts, data model, permissions, sync classification, known limitations, and test pointers.

## 5. Change checklist

Before opening or merging a feature or bug-fix branch:

1. **Before coding:** add or update the requirement(s) in `fork-docs/specs/<feature>.md` with status `open` and clear acceptance criteria.
2. **During coding:** reference the requirement ID(s) in commit messages.
3. **With the implementation commit:**
   - move completed requirements to `implemented` (or `verified` if automated tests cover every acceptance criterion);
   - update `## 5. As-built reference` in the same spec so contracts, endpoints, and limitations match the code;
   - update [FORK_MODULES.md](FORK_MODULES.md) if module ownership, routes, data, tests, or limitations changed;
   - update [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md) if any upstream-owned file was added or modified.
4. **During QA:** check each acceptance criterion against the running app and test suite, record the verification pointer in the spec, and promote passing requirements to `verified`.
5. **Local verification before pushing:** run the relevant unit/DOM/integration tests, `node --test tests/docs-links.test.js`, `npm run check:attribution`, and `git diff --check`.

## 6. Issue-driven change pipeline (the standing git workflow)

Every modification to this fork — feature, defect, refactor — follows the same pipeline. No exceptions for "small" changes: the issue and spec update are cheap, and they are what keeps the fork comprehensible.

```text
GitHub issue → spec update → USER CONFIRMS SPEC → implement → manual verification → PR review → merge
```

1. **Open a GitHub issue first.** One issue per requirement. Before creating a new one, search open issues: if an existing issue resembles the requirement, modify that issue instead of duplicating it. The issue body names the requirement ID(s) once minted.
2. **Create the issue branch** from `feature/posnic-customization`, named `issue/<number>-<short-slug>`.
3. **The spec update lands first, in its own commit.** The issue branch's first commit adds or updates the requirement in the owning spec (status `open`, acceptance criteria, non-goals where relevant) — before any implementation code exists.
4. **Confirm the spec with the user before implementing.** The agent pauses and asks the user whether the written spec matches the requirement. Implementation starts only after confirmation. Corrections amend the spec commit; they are normal and cheap at this stage.
5. **Implement** against the confirmed spec, referencing the requirement ID and the issue (for example `Implements BC-002 (#20)`) in commit messages.
6. **Manual verification** of the changed flows in a real browser — not only automated tests — with the evidence recorded in the spec's Verification field.
7. **Open the PR into `feature/posnic-customization`.** PRs merge sequentially: one issue branch merges, the customization branch is regression-checked, then the next PR goes in. Parallel PRs that both touch shared machinery (language packs, universal search registration) are reconciled at merge time, never by weakening either change.
8. **PR review** checks the port against its spec's acceptance criteria and the divergence registry. Merge closes the issue automatically (use `Closes #<n>` in the PR body).

Branch roles under this pipeline:

- `master` and `develop` track upstream posnic-pos only — they never carry fork customization commits.
- `feature/posnic-customization` starts from the latest upstream posnic release and contains ONLY changes that arrive through pull requests — never direct commits. It is the fork's default branch and the release line.
- `fork/retail-integration` is the transitional accumulation branch holding all pre-pipeline work. It lives only until every change in it has been ported into `feature/posnic-customization` through reviewed PRs; then it is deleted. New work is never based on it once its porting is complete.
- Issue branches are short-lived, based on `feature/posnic-customization` (or on `fork/retail-integration` only while a dependency is still unported), and deleted after merge.
