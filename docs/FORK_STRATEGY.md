# Fork strategy

This is the operating plan for the retail-onboarding fork. It is deliberately plainer and shorter than [UPSTREAM_MAINTENANCE.md](UPSTREAM_MAINTENANCE.md); that file remains the detailed engineering reference and evidence log.

The goal is not “diverge as little as possible” in the abstract. The goal is to keep a useful fork understandable enough that its owner can merge upstream fixes, test the result, demo it and maintain it without archaeology.

## 1. How changes flow

The concrete branch topology on GitHub:

| Branch | Role | Lifespan |
|---|---|---|
| `issue/<n>-<slug>` | One GitHub issue's worth of work, spec-first, user-confirmed | Days; deleted after merge |
| `feature/posnic-customization` | The fork's default branch — starts from the latest upstream posnic release, receives changes ONLY through reviewed pull requests, releases tagged from it | Permanent, protected, never force-pushed |
| `fork/retail-integration` | Transitional accumulation branch holding all pre-pipeline work; ported piecemeal into posnic-customization via PRs | Lives only until fully ported, then deleted |
| `master`, `develop` | Track upstream posnic-pos only — never carry fork customization commits | Synced with upstream |

Normal flow:

```text
issue branch           reviewed at PR granularity — this is the human review unit
     │  spec first (user-confirmed) + implementation + verification, one PR per issue
     ▼
feature/posnic-customization   default working branch, QA-verified, never diff-reviewed as a whole
     │  milestone promotion: full QA cycle green
     ▼
develop                milestone merge + release tag inventory-onboarding/v<upstream>-fork.N
```

The operating rules that keep this humanly possible:

1. **Humans review issue PRs, never integration-vs-develop diffs.** An issue branch is one spec's worth of work — a few files of real logic, tests, spec updates, translation filler. That is reviewable in one sitting using the six questions in §9. The integration line is trusted because each piece was reviewed going in and QA verified the merge; its total diff against upstream only grows forever and measuring it tells you nothing.
2. **Milestone promotions, not continuous sync, to `develop`.** When integration passes a full QA cycle, merge it into `develop` as one milestone whose commit message is the round summary, and tag it per §8. `develop` then reads as a short sequence of understandable milestones instead of hundreds of interleaved commits — that log is what a maintainer reads to answer "what does this fork do".
3. **Merged branches are deleted immediately** — locally, remotely, and their worktrees removed. The workspace should contain exactly two checkouts: the pristine upstream-tracking clone and the integration checkout. Anything else is scar tissue.
4. Do not commit half-tested work directly to integration. Integration is the place where work should be believable.
5. Do not force-push the shared integration branch. If a cleaner patch stack is needed, create a fresh candidate branch and merge it only after verification.

## 2. The two registries are part of the code

### `docs/FORK_MODULES.md` is mandatory

Rule: **whenever a module changes, update its module section in the same commit.**

“Module change” includes behavior, API contract, permissions, sync classification, tests, rollout notes, limitations, ownership or file list changes. Do not leave this as a separate history lesson to be repaired later. If a fix is too small to deserve a paragraph, a one-line status/test/limitation correction is still required when facts changed.

### `docs/FORK_DIVERGENCE.md` is mandatory

Rule: **whenever an upstream-owned file is modified, added to, or no longer needs a fork patch, update the divergence entry in the same commit.**

This file is the rebase map. Without it every upstream merge becomes a guessing game. Include generated files when they matter, but resolve generated outputs through their owning generators rather than hand-editing conflict chunks.

### Specs are the source of truth

This fork follows [SPEC_WORKFLOW.md](SPEC_WORKFLOW.md). Requirements are written into [specs/](specs/) as `open` items with stable IDs and acceptance criteria _before_ implementation begins, commits reference requirement IDs, QA maps to acceptance criteria, and the spec's status and as-built reference update in the same commit as behavior changes. Do not document unbuilt behavior inside an as-built section.

## 3. Upstream tracking model

The fork is based on upstream Posnic `main` at:

```text
389484f708b94d9c12a6596f2253f0ab97808e7b
```

Important facts:

- upstream `main` and upstream `develop` have diverged;
- `main` is the release line;
- `develop` is a forecast of what may be coming, not a safe automatic target.

Therefore:

- track `main` for releases and security fixes;
- inspect `develop` monthly so future conflicts are not a surprise;
- never blindly rebase the fork onto `develop`.

Keep exact commit ids in maintenance notes. Branch names can move or disappear; commit ids do not.

## 4. Merge-based convergence is the default

For this broad long-lived fork, prefer merging upstream into a disposable integration candidate rather than repeatedly rebasing the whole fork in place.

Recommended drill:

```sh
git fetch upstream --prune
git rev-parse upstream/main upstream/develop
git merge-base HEAD upstream/main

git switch -c upstream-probe/YYYYMM <integration-tip>
git merge upstream/main
```

Use a rebase only for small topic branches that have not been shared. A full fork rebase can produce a beautiful patch stack and a broken product; merge preserves evidence and is easier to recover.

Write down which strategy was used for each convergence.

## 5. Upstream convergence drill checklist

Run this for every upstream release adopted, and at least monthly while the fork is active.

### A. Freeze facts

- fetch upstream;
- record `upstream/main`, `upstream/develop`, merge bases and the fork tip;
- produce the upstream/fork changed-file lists;
- update maintenance notes with exact hashes.

### B. Refresh the divergence inventory

Before resolving conflicts, compare reality with [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md). Any upstream-owned file changed by the fork but missing from the inventory is a defect in the process, not just missing documentation.

### C. Classify upstream changes

For each upstream change touching a fork hotspot, classify it:

- **adopt now** — security/release fix;
- **adopt after reconciliation** — overlaps fork behavior;
- **watch** — develop-only or not yet relevant;
- **upstream candidate** — fork behavior that should move upstream;
- **fork-only** — deliberate product divergence.

### D. Build and reconcile a probe

Do the merge on `upstream-probe/YYYYMM`, never directly on the real integration branch.

Resolve in dependency order:

1. schema, migrations, sync collections, persisted field names;
2. backend write seams: item, purchase order, receiving, install;
3. fork services: intake, batching, schemes, catalog, pricing, HSN;
4. routes, controllers and permission checks;
5. owning frontend pages;
6. universal search entries/settings aliases;
7. tests;
8. translations;
9. generated API/reference documentation and assets.

Never auto-resolve `api/src/sync/collections.json`. It is a privacy/data-loss boundary.

### E. Run fork gates locally

At minimum, run the focused DOM tests and API integration tests listed in [UPSTREAM_MAINTENANCE.md](UPSTREAM_MAINTENANCE.md) for the modules touched. Add broad route/i18n/sync checks when those areas move. Run:

```sh
npm run check:attribution
git diff --check
```

Use Jest for Jest tests and `node --test` for node tests; they are not interchangeable.

### F. Promote only after evidence

When the probe is clean, merge/fast-forward it into integration according to the branch-sharing reality. Record:

- exact upstream base adopted;
- conflicts/hotspots resolved;
- tests run;
- remaining unverified behavior;
- sync/Gateway/agent evidence or explicit lack of it.

## 6. Migration and schema-version discipline

`API_SCHEMA_VERSION` is currently 8 because the fork ships database migrations `005`–`007`.

Rules:

- never reuse an upstream migration number for a different migration;
- never rewrite a migration id already applied by any database;
- before a public fork release, move or namespace fork-only migrations so a future upstream `005`/`006` cannot collide semantically;
- coordinate `API_SCHEMA_VERSION` manually during every merge;
- test migrations against dirty legacy-shaped data, not only a clean fixture.

If a collision is discovered after databases have run the fork migration, keep the old ledger entry and document the divergence; do not erase history.

## 7. What to upstream versus keep fork-only

### Strong upstream PR candidates

Small, generally useful fixes with low product divergence:

- bootstrap-credential trusted-proxy/loopback hardening, after fixing the current IPv6 ULA overreach;
- install lease ownership/conditional release;
- correct purchase-order recycle-bin tombstone shape;
- server-side MRP cap and shared margin arithmetic;
- route-order regression tests for fixed `/items` subroutes;
- genuine translation correctness fixes;
- possibly HSN/SAC search with conservative sourced GST suggestions, if upstream accepts reference-data maintenance.

### Possible upstream product discussions

These are useful but change product semantics, so discuss before opening large PRs:

- review-before-write bulk item batch contract;
- internal generated SKU/barcode provenance;
- receiving-time price review;
- shelf-label injected-entry contract;
- catalog-only onboarding semantics.

The right thing to upstream is the contract and invariants, not necessarily this fork's large legacy-shaped browser files.

### Keep fork-only for now

- retail vertical taxonomy and default SKU templates;
- first-run business-category wizard as currently shaped;
- SKU scheme/sequence-lane system unless upstream explicitly wants the complexity;
- purchase-intake supplier-line review workflow;
- dashboard scan-back/print-test attestation flow;
- deployment-specific rollout and private sync-agent compatibility logic.

## 8. Versioning and release discipline

Never publish a fork artifact under an unqualified upstream version number. It must be obvious that it is a fork build and which upstream base it contains.

Recommended shape:

```text
<upstream-version>-onboarding.<n>
```

Tag in a fork namespace, for example:

```text
inventory-onboarding/v<upstream-version>-fork.<n>
```

Every release note must state:

- exact upstream base commit;
- exact fork commit;
- `API_SCHEMA_VERSION` and migration notes;
- POS sync classification status;
- Gateway/sync-agent versions verified, or the explicit statement that they are unverified;
- whether multi-till/cloud synchronization is actually supported;
- known limitations that affect operation.

If only POS-side work is verified, describe the build as local/single-installation ready at most. Do not imply synchronized multi-till readiness.

## 9. Branch protection and review habits

When push/hosting is available, protect integration and fork main:

- require pull requests and human review;
- forbid force-push and deletion;
- require relevant existing checks only; do not expand CI just because this fork exists;
- require security/sync/permission review threads to be resolved;
- do not enforce linear history if the chosen upstream strategy is merge-based.

Reviews should specifically ask:

1. What upstream files did this touch?
2. Did `FORK_DIVERGENCE.md` change with them?
3. What module facts changed?
4. Did `FORK_MODULES.md` and the specs change with them?
5. What data syncs, what stays local, and why?
6. What test now proves the behavior?

## 10. Cadence

- **Weekly:** fetch upstream; scan hotspot files; write one short watch note if anything moved.
- **Monthly or on upstream release:** run the full convergence drill.
- **Immediately:** adopt upstream security fixes touching install/auth/item write/receiving/stock.
- **After every convergence:** update divergence, modules, schema notes, specs and sync evidence in the same commit.

## 11. The practical rule of thumb

A change is finished only when the next maintainer can answer without reading the diff:

- what it does;
- where it lives;
- what upstream seam it touches;
- what data it writes and syncs;
- how to test it;
- what is still knowingly broken or unverified.

If those answers are missing, the code may be merged but the fork maintenance work is not done.
