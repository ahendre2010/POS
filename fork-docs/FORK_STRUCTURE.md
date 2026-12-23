# Fork folder structure and design patterns

Standing decision (owner-confirmed 2026-12-16): **mirror the upstream posnic-pos layout exactly for all code; keep fork-only documentation in its own separated docs structure.** The goal is minimum upstream-merge friction: when upstream adds a file, it lands where we would put ours; when upstream changes a file we touched, the divergence is exactly one file, already listed in [FORK_DIVERGENCE.md](FORK_DIVERGENCE.md).

## 1. Code placement — upstream mirror rules

| What                                              | Where it goes                                                                         | Rule                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| API services                                      | `api/src/services/<feature>.js` or `<feature>-<part>.js`                              | One service per cohesive capability; upstream naming is lowercase-hyphenated                                                       |
| API controllers                                   | `api/src/controllers/<feature>.controller.js`                                         | Only when upstream has no controller for the surface; prefer extending the owning upstream controller for upstream-owned resources |
| API routes                                        | `api/src/routes/<feature>.routes.js`                                                  | New route files only for new resources; upstream-owned resources extend their existing route files                                 |
| Models/repositories/helpers/middleware/validators | Same-named upstream directories                                                       | Never invent new top-level directories under `api/src`                                                                             |
| Reference data                                    | `api/src/data/`                                                                       | JSON reference tables (catalog, GST rates, HSN) live here, matching upstream's existing data directory                             |
| Migrations                                        | `api/src/db/migrations/`                                                              | Never reuse upstream migration numbers                                                                                             |
| Frontend module screens                           | `frontend/static/script/js/modules/js/<module>.js` + `frontend/modules/<module>.html` | Exactly where upstream keeps module screens                                                                                        |
| Frontend shared machinery                         | `frontend/static/script/js/core/`                                                     | Only cross-module machinery; module-specific logic stays in the module file                                                        |
| Frontend styles                                   | `frontend/static/style/css/modules/`                                                  | One stylesheet per module surface, matching upstream's css layout                                                                  |
| Scripts                                           | `scripts/`                                                                            | Operator-invoked utilities (imports, repairs), matching upstream                                                                   |
| Tests                                             | `api/tests/` and repo-root `tests/`                                                   | Same layout upstream uses for the same test kind                                                                                   |

**No parallel `fork/`, `custom/`, or `addons/` directories anywhere in the code tree.** A file that cannot live in the upstream layout is a design smell — reconsider the design, not the layout.

## 2. Fork-only documentation — separated docs structure

Upstream has no spec-driven workflow, so our requirements documentation does not mimic upstream files. It lives entirely under `docs/`:

| Path                           | Content                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| `fork-docs/specs/<feature>.md` | Requirement specs — the source of truth, one per feature area, layout per SPEC_WORKFLOW.md §4 |
| `fork-docs/SPEC_WORKFLOW.md`   | The spec-driven process itself                                                                |
| `fork-docs/FORK_MODULES.md`    | Module registry — what the fork adds, per module                                              |
| `fork-docs/FORK_DIVERGENCE.md` | Every upstream-owned file the fork modifies, and why                                          |
| `fork-docs/FORK_STRUCTURE.md`  | This document                                                                                 |
| `docs/ARCHITECTURE.md`         | Module map and flow diagrams of the added features                                            |
| `fork-docs/research/`          | Benchmark and design research that informed requirements                                      |

Feature documentation that documents behavior for operators stays in `docs/` with the upstream docs, since upstream uses `docs/` for exactly that.

## 3. Standard design patterns (use these, invent nothing new)

- **Layered architecture as upstream practices it**: routes → controllers → services → repositories/models. HTTP concerns never cross into services; persistence never crosses into controllers.
- **Service-object pattern** for feature logic: one stateless module per capability exporting async functions, matching upstream services.
- **Template-method / strategy** where behavior varies by configuration (SKU template rendering, scheme resolution) — the existing sku-template engine is the reference implementation.
- **Migration ledger pattern** for schema changes: numbered, idempotent, never rewritten after release.
- **Additive seeding pattern**: seed operations dedupe by stable keys and never delete operator data.
- **Spec-driven change pattern**: requirement → spec confirmation → implementation → verification, per SPEC_WORKFLOW.md §6.
- Frontend follows upstream's jQuery module pattern. Do not introduce new frameworks, build steps, or module systems.

## 4. Rules of thumb when porting or adding code

1. Before placing a new file, find the upstream file most similar in kind and put yours beside it.
2. Prefer extending an upstream-owned file over shadowing it — and record every such extension in FORK_DIVERGENCE.md in the same commit.
3. A feature's files should be enumerable in one FORK_MODULES.md section; if they sprawl, the feature boundary is wrong.
4. Shared logic extracted for reuse (e.g. intake-type-engine) earns its own file at the same level as its consumers, never a utility dumping ground.
