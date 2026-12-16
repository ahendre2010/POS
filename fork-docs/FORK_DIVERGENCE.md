# Fork divergence and rebase hygiene

This document is the inventory of upstream files modified by the posnic-customization fork. It exists so future rebases can tell deliberate integration seams from accidental upstream churn.

## Scope and method

- Upstream base: posnic release `a59ade053` (the commit `feature/posnic-customization` starts from).
- Inventory command: `git diff --name-status a59ade053..HEAD`, filtered to status `M`.
- Files newly added by the fork (services, controllers, route modules, tests, this document and the other fork docs) are not listed because they do not create upstream rebase conflicts.
- Only the business-catalog slice has landed so far; later port PRs append their own entries here in the same commit that touches the upstream file.
- `frontend/public` is ignored upstream and has zero tracked files on this branch, matching upstream exactly; no hashed build artifact is part of the divergence.

A one-line reason is intentionally terse. It answers "why does the fork need to touch this upstream file?", not the whole design; feature documentation and tests carry the detail.

## Business catalog, item types and catalog seeding

Data-only retail taxonomy, additive catalog seeding and branch item types owned by Inventory Settings. Specification: [specs/business-catalog.md](specs/business-catalog.md) (`BC-###`).

- `api/src/routes/index.js` — Mount the isolated `setup.routes.js` router at `/setup` for the catalog menu, seeding and item-type endpoints.
- `api/src/sync/collections.json` — Classify `item_types` and `sku_schemes` as `branch` lanes (the scheme collection is classified now because item-type deletion deactivates overrides; its owning engine arrives with the sku-schemes port).
- `frontend/modules/settings_write.html` — Add the Business catalog tab (seed tree, seeding action, branch item-type list with usage counts) to Inventory Settings; never a Features-card control.
- `frontend/static/script/js/modules/js/item-settings-report.js` — Render the catalog tree, post additive seed selections, invalidate the intake type cache after seeding/deletion, and drive the usage-guarded item-type delete UI.
- `frontend/pages_css_js_map.json` — Register `catalog-tree.css` in the built asset bundle.
- `languages/_english.json` and the shipped language packs — Add the catalog seeding, tree-badge and item-type-delete wording keys.
- `api/src/catalogs/wording-core.json` — Regenerated wording catalog carrying the new keys (mechanical output of `scripts/build-wording-catalog.js`).

## Commit-hygiene rules going forward

- Put new feature behavior in new services, helpers, route modules, frontend modules and tests. Touch upstream files only at a documented integration seam.
- Every remaining upstream edit must have a one-line justification in this document. If it cannot be justified, extract it or revert it.
- Keep machine translation fills, handwritten corrections and quality-guard reverts in separate commits.
- Do not commit frontend build output. Upstream ignores `frontend/public/*`, tracks no files there, and this fork must match that exactly.
- Review sync in the same commit as any persisted field or write path. Update `api/src/sync/collections.json` with an explicit shared/local decision; do not leave new business data undecided.
- Register new navigable destinations and create actions in universal search in the same change.
- During conflict resolution, prefer reapplying the feature seam to the new upstream shape over copying the old upstream file wholesale. Record any upstream edit that cannot be isolated in the "concerns" section of the handoff.
