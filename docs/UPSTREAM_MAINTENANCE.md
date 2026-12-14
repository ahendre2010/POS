# Upstream maintenance strategy for the inventory-onboarding fork

This fork sits on a moving Posnic codebase. Treat upstream maintenance as a release engineering activity, not as an occasional `git pull`. The goal is to keep three facts true at all times:

1. the exact upstream base is recorded;
2. every upstream file the fork touches is listed in `docs/FORK_DIVERGENCE.md`;
3. every synchronized collection and public API contract has an intentional rollout owner.

## Current upstream shape

Facts verified while reviewing this branch:

- Upstream repository: `Posnic/POS` (use the maintainer clone's normal `upstream` remote URL).
- There is no `upstream/master` ref.
- `upstream/main` is `389484f708b94d9c12a6596f2253f0ab97808e7b` (`Merge pull request #1697 ...`, 2026-12-13). It is exactly this fork's recorded base and exact merge-base with the fork HEAD.
- `upstream/develop` is `df6770fe48e88771dedf1dd12f1ee1f0bc31caf0` (2026-12-11).
- `upstream/main` and `upstream/develop` have diverged. Their merge-base is `620c091085dc909fe1713206d168a0671479844f`; develop has 225 commits not in main, while main has 187 commits not in develop.
- Therefore **do not blindly rebase onto develop**. Track `main` as the release line, track `develop` as the integration forecast, and explicitly reconcile both.

## Branch model

Recommended branches:

- `upstream-main` / `upstream-develop`: untouched remote-tracking refs only.
- `integration/inventory-onboarding`: long-lived fork integration branch. Never force-push it once shared.
- `release/inventory-onboarding-x.y`: release candidates cut from integration.
- `review/*`, `fix/*`, `feature/*`: short-lived topic branches. These may be rebased before merging.
- `upstream-probe/YYYYMM`: disposable branch used to test the next upstream convergence.

Do not rebase a shared integration branch in place. If a patch-stack rebase is needed, create a new integration candidate branch, rebase there, verify, and merge or fast-forward only when the old branch has no shared downstream consumers.

## Per-release convergence workflow

Run this when upstream publishes a release worth adopting, and at least monthly while the fork is active.

### 1. Freeze the evidence

```sh
git fetch upstream --prune
git rev-parse upstream/main upstream/develop
git merge-base upstream/main upstream/develop
git merge-base HEAD upstream/main
git diff --name-status upstream/main...HEAD > /tmp/fork-delta.txt
```

Record the resulting commits in the release notes and in `docs/FORK_DIVERGENCE.md`. Do not rely on branch names: upstream force-push or branch deletion would erase the evidence.

### 2. Refresh the divergence manifest before touching code

Compare the manifest to reality:

```sh
git diff --name-status <old-upstream-base>..HEAD
```

Every modified upstream-owned file must appear in `docs/FORK_DIVERGENCE.md` with the reason the fork touches it. Generated files and translation files are part of the inventory even when the merge strategy is “regenerate”.

Current warning: during this review the manifest said 167 modified files but the delta contained 170; it omitted `api/src/constants/runtime.constants.js`, `api/src/db/migrations/index.js`, and `api/tests/unit/repositories/purchase-order.repository.test.js`. Fix that as part of the next maintenance pass.

### 3. Produce an upstream-impact inventory

For both lines:

```sh
MB=$(git merge-base upstream/main upstream/develop)
git diff --name-status "$MB"..upstream/main    > /tmp/upstream-main-delta.txt
git diff --name-status "$MB"..upstream/develop > /tmp/upstream-develop-delta.txt
```

Intersect those with the fork manifest. Classify each upstream change as:

- **adopt now** - release fix or security fix;
- **adopt after feature reconciliation** - touches fork-owned behavior;
- **watch** - development work not yet on main;
- **upstream candidate** - fork behavior that should move upstream;
- **fork-only** - deliberate product divergence.

### 4. Build a probe before rebasing the real stack

Create a throwaway probe:

```sh
git switch -c upstream-probe/YYYYMM <integration-tip>
git rebase --onto upstream/main <old-upstream-base> upstream-probe/YYYYMM
```

If the fork has already adopted prior upstream commits, use the actual prior base, not the original fork point. Do not use `--force` on a shared branch.

For large divergent stacks, a merge-based integration branch is safer than repeated rebases:

```sh
git switch -c upstream-probe/YYYYMM <integration-tip>
git merge upstream/main
```

Choose one strategy per release and write it down. Rebase gives a readable patch stack; merge preserves shared history and is less destructive. Because this fork is broad and long-lived, the default recommendation is **merge upstream into a new integration candidate**, while keeping small topic branches rebaseable.

### 5. Resolve in dependency order

When conflicts appear, resolve in this order so behavior decisions come before generated output:

1. **Data/schema/sync contracts**: `api/src/sync/collections.json`, runtime constants, migrations, models and repository write shapes.
2. **Backend domain seams**: item repository/model, purchase-order repository, receiving model/controller, install service/repository.
3. **Fork service layer**: intake batches, purchase intake, SKU schemes, catalog seeding, receiving pricing, HSN.
4. **Routes/controllers/permissions**: fixed-route ordering, auth gates, permission matrix assumptions.
5. **Frontend shell and owning pages**: item form, quick items, purchase order, receiving, settings, dashboard, shelf labels.
6. **Universal search and settings aliases**: `command-palette.js` and `data-search-aliases` after route decisions are final.
7. **Tests**: adapt contract tests before accepting either side wholesale.
8. **Translations**: take upstream structure, reapply fork keys, regenerate and validate; never hand-resolve hundreds of language hunks semantically.
9. **Generated docs/assets**: regenerate API docs/openapi and frontend bundles through their owning tools.

### 6. Run the verification gates locally

Minimum fork-specific gates after every convergence:

```sh
node --test tests/purchase-intake.test.js tests/purchase-intake-sku.test.js \
  tests/quick-items.test.js tests/bulk-item-intake.test.js \
  tests/receiving-pricing.test.js tests/receiving-pricing-threshold.test.js \
  tests/setup-wizard.test.js tests/catalog-seeding-settings.test.js \
  tests/item-hsn-typeahead.test.js tests/setup-inventory-onboarding.test.js \
  tests/setup-item-types-attributes.test.js tests/shelf-labels.test.js \
  tests/shelf-labels-dom.test.js

cd api
node --test tests/purchase-intake.integration.cjs \
  tests/item-intake-batches.integration.cjs tests/sku-schemes.integration.cjs \
  tests/sku-scheme-migration.integration.cjs tests/business-catalog.integration.cjs \
  tests/install-wizard.integration.cjs tests/install-wizard-resume.integration.cjs \
  tests/install-lock.integration.cjs tests/receiving-pricing.integration.cjs \
  tests/hsn-codes.integration.cjs tests/item-intake-route.cjs \
  tests/sku-schemes-route.cjs

node --experimental-vm-modules node_modules/jest/bin/jest.js \
  -c jest.ci.config.js tests/unit/repositories/purchase-order.repository.test.js \
  --runInBand --detectOpenHandles --forceExit
```

Then run repository-wide route/i18n/sync checks relevant to the files touched, `npm run check:attribution`, and `git diff --check`. Jest tests must be run with Jest; `node --test` correctly fails on Jest mocks.

### 7. Migration namespace is a fork compatibility concern

Upstream currently owns the low numeric migration range (`001`-`004` at the reviewed base). The fork's `005-sku-scheme-backstops` occupies the next upstream-looking number. Before the fork is released, move fork-only migrations into a reserved high range (for example `9xx`) or another documented fork namespace so an upstream `005` cannot collide with it. If databases have already applied the current ID, never rewrite that shipped ledger entry; keep it and document the divergence instead. Coordinate `API_SCHEMA_VERSION` during every merge rather than letting both trees assign the same integer different meanings.

### 8. Sync rollout is a release gate

`api/src/sync/collections.json` is only the POS-side declaration. Before release, verify the private Gateway and sync-agent lanes in their owning components and the actual installer/agent rollout order. In this public checkout those components are absent, so a release claim must say **POS-side classification verified; Gateway/agent delivery unverified** until evidence exists.

Special rules for this fork:

- `sku_scheme_counters`, `setup_submissions` and `install_state` must remain local-only.
- `sku_schemes`, `item_types` and `purchase_orders` are branch-scoped synchronized lanes.
- `items`, `categories`, `variants`, `receivings`, `price_history` and `branches` reuse existing lanes; verify field passthrough rather than adding duplicate lanes.
- Catalog seeding is not yet safe as independent offline multi-installation work: name-based local idempotency can synchronize duplicate categories/variants/item types. Choose and implement the authority/convergence model before claiming that workflow complete.
- Deletes must use the established `recycle_bin` tombstone shape or deletion propagation will silently fail.

## Conflict hotspots

| Hotspot | Why it conflicts | Resolution strategy |
| --- | --- | --- |
| `api/src/repositories/item.repository.js` | Upstream actively changes item writes/search/pricing; fork adds intake provenance, MRP cap, receiving price writes and margin helper delegation. | Never accept one side wholesale. Reapply small fork invariants one at a time, then run item/intake/receiving integration tests. Consider extracting fork write policy into smaller services before further growth. |
| `api/src/models/receiving.model.js` + `frontend/static/script/js/modules/js/receiving_add.js` | Upstream purchasing/stock work and fork pricing panel/labels both live in large legacy files. | Reconcile server contract first (`price_updates`, branch walls, save ordering), then client rendering. Watch upstream stock-entry and purchasing branches closely. |
| `frontend/static/script/js/modules/js/quick_items.js` + `frontend/modules/quick_items.html` | Upstream owns the legacy quick/bulk grid; fork rewrites save semantics to reviewed batch intake and changes columns/stock behavior. | Treat fork behavior as dominant until upstream ships a batch contract. Manually port upstream UI fixes. Long term isolate fork bulk code from upstream quick-add code. |
| `frontend/static/script/js/modules/js/items.js` + `frontend/modules/items_write.html` | Upstream item editor v2 work and fork HSN/GST typeahead overlap. | Port HSN as a small component/helper rather than reapplying broad page hunks. Validate tax-group behavior in both HSN and default modes. |
| `api/src/services/install.service.js`, install controller/repository/routes | Upstream self-hosting installer hardening and fork wizard/lock both touch first-run security. | Security first: compare lock, credential and proxy handling line by line. Never let convenience reintroduce credential disclosure or duplicate installs. |
| `api/src/controllers/dashboard.controller.js`, dashboard assets | Both upstream and fork extend setup guidance. | Keep the fork's demo-data filtering and physical-step honesty; port upstream checklist changes as data shape additions. |
| `frontend/static/script/js/core/shelf-labels.js`, `frontend/modules/items.html` | Upstream label work is active; fork adds injected entries, quantity bases and exclusions. | Preserve helper-level contracts first (`normalizeLabelEntries`, quantity bases), then reconcile UI. Run DOM tests. |
| `frontend/modules/settings_write.html`, `settings.js`, `item-settings-report.js` | Settings structure upstream changes often; fork adds inventory tabs/sections. | Settings belong in the owning module page, never Features cards. Reapply section ownership and search aliases after structural merges. |
| `api/src/routes/index.js`, `items.routes.js`, new route files | Upstream route ordering changes can silently shadow fixed endpoints. | Keep SKU routes isolated and test fixed paths before `/:id` after every route merge. |
| `api/src/sync/collections.json` | Both sides add collections; wrong scope is a data-loss/privacy issue. | Manual three-way review. Never auto-resolve. Update Gateway/agent evidence in release notes. |
| `frontend/static/script/js/core/command-palette.js` | Universal search entries are syntax-fragile and upstream adds destinations. | Re-run search coverage; register every new/renamed fork destination and exact settings section. |
| `languages/*`, server wording catalogs | Massive mechanical churn on both sides. | Prefer regeneration/fill scripts over manual conflict resolution; verify placeholders and run translation tests. |
| `docs/openapi.json`, `docs/API.md`, `README.md` | Generated/reference docs drift every release. | Regenerate from the owning script after code is final; do not hand-merge generated JSON. |

## quick_items convergence analysis

### Current upstream behavior

At the inspected refs, `upstream/main` and `upstream/develop` have identical quick-item bulk behavior. Upstream columns are:

```text
name, selling_price, company_price, quantity, barcode, category
```

The upstream grid posts each row directly to `POST /api/items` one at a time. Quantity is part of item creation/opening-stock behavior. There is no batch id, row key, review phase, server-side all-or-nothing validation, internal barcode/SKU generation, or retry-safe identity.

No difference in `quick_items.js` or `quick_items.html` was found between `upstream/main` and `upstream/develop`. A check of recent upstream branches (top 60 by commit date) found no branch carrying a quick-items diff relative to its merge-base with `upstream/main`. The older item-v2 and shelf-label branches also do not change quick items. So, despite upstream being active in item creation, purchasing, receiving and labels, **the fetched refs do not currently show an emerging upstream bulk-add contract**.

### Fork behavior

The fork changes the semantics, not just the screen:

- columns are `name, selling_price, company_price, barcode, category, sku, unit, tax, mrp_price, supplier`;
- the reviewed batch removes quantity/opening stock from this path;
- rows go through `POST /api/items/intake-batches` with `batch_id` and `row_key`;
- validation is all-or-nothing for ordinary validation failures;
- optional internal barcode/SKU generation is explicit and settings-gated;
- retry reuses prior rows instead of duplicating them;
- fallback row-at-a-time writes exist only for talking to an older server and are visibly weaker.

### Consequence

This is not a normal UI conflict. If upstream later ships bulk creation, compare contracts in this order:

1. Does upstream write stock during catalog import? If yes, do not silently mix it with the fork's catalog-only rule.
2. Does upstream have batch/row idempotency? If not, keep the fork endpoint or upstream the endpoint design first.
3. Does upstream support generated internal SKU/barcode provenance? If not, the fork still needs its metadata and generation policy.
4. Does upstream support review-before-write and named partial failure? If not, replacing the fork UI with upstream UI would be a product regression.
5. Can the legacy quick-add single-item path remain upstream-aligned while bulk paste becomes a separate fork module? That split would reduce future conflicts.

Best convergence path: upstream the batch contract and invariants, not the current 1,074-line browser file. If upstream adopts a different API, write an adapter at the browser boundary rather than reabsorbing row-at-a-time semantics.

## What to upstream as PRs versus keep in the fork

### Strong upstream candidates

These are generally useful, small enough to explain, and not tied to this fork's retail taxonomy:

1. **Bootstrap credential hardening** - trusted-proxy/loopback reasoning and tests, after fixing the unique-local IPv6 mistake noted in the findings report.
2. **Atomic install lease** - after adding ownership tokens/conditional release.
3. **Server-side MRP cap and shared margin arithmetic** - small domain invariant with client/server parity.
4. **Correct purchase-order recycle-bin tombstoning** - only after changing the implementation to the established `BaseModel.deletedDocumentBackup` shape.
5. **HSN/SAC search and conservative GST suggestion endpoints** - useful for Indian users if upstream accepts the committed reference-data maintenance burden.
6. **Translation correctness improvements** - where they are genuine corrections rather than fork-feature wording.
7. **Route-order regression tests** for fixed item subroutes versus `/:id`.

### Possible upstream candidates after product discussion

- reviewed bulk item intake API and batch/row idempotency;
- internal identifier generation and provenance;
- receiving-time price review;
- shelf-label injected-entry contract;
- setup checklist inventory progress queries.

These change product semantics and deserve design review upstream before a PR.

### Keep fork-only for now

- the retail vertical taxonomy and default SKU templates;
- first-run business-category wizard as currently shaped;
- SKU template scheme system if upstream does not want that complexity;
- purchase-intake supplier-line review workflow;
- dashboard scan-back/print-test attestations;
- any deployment-specific rollout or private sync-agent compatibility logic.

## Versioning and branch protection recommendations

### Versioning

- Never publish fork artifacts under an unqualified upstream version. Use a visible fork prerelease/build suffix such as `<upstream-version>-onboarding.<n>` and record the exact upstream base commit in the release notes.
- Tag releases with a fork namespace or prefix, for example `inventory-onboarding/v<upstream-version>-fork.<n>`, so upstream tags and fork tags cannot be confused.
- Every release note must state: upstream base commit, fork commit, sync protocol/API schema versions, Gateway/agent versions verified, and known sync gaps.
- If only POS is released but Gateway/agent lanes are not yet deployed, mark the release as compatible only for single-installation/local use or explicitly document delayed synchronization. Do not imply multi-till behavior.

### Branch protection

Protect the long-lived integration and release branches:

- require pull requests and at least one human review;
- forbid force pushes and branch deletion;
- require relevant local/status checks where already configured; do not expand CI solely for this fork without authorization;
- require conversation resolution for security, sync and permission review comments;
- keep linear-history enforcement off if the chosen strategy is merge-based upstream integration; turn it on only if the team truly maintains a rebase-only patch stack.

### Operational cadence

- Weekly: fetch upstream and update a one-line watch note for hot files.
- Monthly or per upstream release: run the full convergence workflow.
- Immediately: adopt upstream security fixes touching install/auth/item write/receiving/stock.
- After every convergence: refresh `docs/FORK_DIVERGENCE.md`, `docs/FORK_MODULES.md`, API schema notes and sync rollout evidence in the same commit.
