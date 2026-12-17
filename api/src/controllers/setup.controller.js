'use strict';

/*
 * Business-catalog onboarding endpoints: the vertical menu, the idempotent
 * seed application, and the branch's item types. The first-run wizard uses
 * the same seed application internally - there is one way to seed, whether
 * the caller is a new shop in the wizard or an existing shop adding a
 * vertical from settings.
 */

const businessCatalog = require('../services/business-catalog');
const BaseController = require('./base.controller');
const matrix = new BaseController();

/*
 * SKU-scheme resolution seam. The full scheme engine (explicit overrides,
 * effective template resolution, sequence lanes) arrives with the later
 * sku-schemes port. Until it lands, every type presents the catalog default
 * template virtually as the business default - read-only, exactly like the
 * full endpoint's fallback path. See fork-docs/specs/business-catalog.md open
 * questions.
 */
let skuSchemesService = null;
try {
  skuSchemesService = require('../services/sku-schemes');
} catch (error) {
  skuSchemesService = null;
}

function contextOf(req) {
  const user = req.user || {};
  return {
    branchId:
      req.tenantContext?.branchId ||
      user.branch_id ||
      (Array.isArray(user.branch_access) && user.branch_access[0]?.branch_id) ||
      null,
    branchName: req.tenantContext?.branchName || user.branch_name || '',
    licenseId: req.tenantContext?.licenseId || user.license || user.license_id || null,
    userName: user.username || user.email || '',
  };
}

function validCatalogContext(req) {
  /* Catalog rows are tenant-and-branch data. A malformed or absent scope must
     refuse the operation: silently dropping either half of the wall is how a
     branch read becomes another license's read. */
  const { ObjectId } = require('mongodb');
  const ctx = contextOf(req);
  const branchText = ctx.branchId == null ? '' : String(ctx.branchId);
  const licenseText = ctx.licenseId == null ? '' : String(ctx.licenseId);
  if (!ObjectId.isValid(branchText) || !ObjectId.isValid(licenseText)) return null;
  return { ...ctx, branchId: branchText, licenseId: licenseText };
}

function scopeWall(ctx) {
  const { ObjectId } = require('mongodb');
  return {
    license: new ObjectId(String(ctx.licenseId)),
    branch_id: new ObjectId(String(ctx.branchId)),
  };
}

const fail = (res, message, code = 400) =>
  res.status(code).json({ type: 'error', message, data: null });
const ok = (res, data, message = 'OK') => res.json({ type: 'success', message, data });

async function catalogMenu(req, res) {
  const menu = businessCatalog.listVerticals();
  /* Annotate each subcategory with whether THIS branch already carries its
     seed, so the settings page can render "already seeded" honestly instead
     of letting a shop guess. Seed provenance is the subcategory id the
     seeder writes onto every item type it creates. */
  try {
    const ctx = validCatalogContext(req);
    if (req.db && ctx) {
      const wall = scopeWall(ctx);
      const rows = await req.db
        .collection('item_types')
        .find(
          {
            ...wall,
            subcategory_id: { $exists: true, $ne: '' },
            del_status: { $nin: [1, '1', true] },
          },
          { projection: { name: 1, subcategory_id: 1 } }
        )
        .toArray();
      const seededSet = new Set((rows || []).map((r) => String(r.subcategory_id)));
      /* A seeded subcategory is only DONE when it carries every type the
         catalog now lists for it. Catalogs grow: a vertical seeded last year
         can have additions in a newer catalog version, and reseeding is how
         the shop picks them up - additive, existing types untouched. The
         tree needs to tell 'fully seeded, nothing to do' apart from 'seeded,
         but there is something new to pick up', because only the second is
         worth an operator's click. */
      /* Seeding deduplicates types by name across the whole branch - a Kurta
         is one row no matter how many catalog subcategories list it - so a
         type that already exists anywhere counts as present here. Grouping
         by the subcategory that happened to seed it first reported phantom
         "new types" for every cross-listed duplicate, and no amount of
         reseeding could ever clear the badge. */
      const allTypeRows = await req.db
        .collection('item_types')
        .find({ ...wall, del_status: { $nin: [1, '1', true] } }, { projection: { name: 1 } })
        .toArray();
      const branchNames = new Set(
        (allTypeRows || []).map((r) =>
          String(r.name || '')
            .trim()
            .toLowerCase()
        )
      );
      for (const vertical of menu.verticals) {
        for (const sub of vertical.subcategories) {
          const missing = (sub.itemTypes || []).filter(
            (t) =>
              !branchNames.has(
                String(t.name || '')
                  .trim()
                  .toLowerCase()
              )
          );
          /* Provenance is one signal, not the definition of completion. A
             branch that already carried every catalog type before applying the
             seed creates zero rows and therefore has no freshly written
             subcategory_id provenance; the application still completed and the
             tree must not invite an endless no-op retry. Presence remains
             branch-wide because shared type names intentionally seed once. */
          sub.seeded = seededSet.has(sub.id) || ((sub.itemTypes || []).length > 0 && missing.length === 0);
          if (sub.seeded) {
            sub.newTypeCount = missing.length;
            sub.newTypesAvailable = missing.length > 0;
          }
        }
      }
    }
  } catch (error) {
    /* The menu itself is static reference data; a missing annotation must
       never take it down. */
  }
  return ok(res, menu);
}

async function seedCatalog(req, res) {
  if (!matrix.checkPermission('branch', 'write', req.user)) {
    return fail(res, 'You do not have permission to seed the business catalog', 403);
  }
  const selection = Array.isArray(req.body?.subcategories) ? req.body.subcategories : [];
  if (!selection.length) return fail(res, 'Choose at least one business subcategory');
  const db = req.db;
  if (!db) return fail(res, 'Database unavailable', 503);
  const ctx = validCatalogContext(req);
  if (!ctx) return fail(res, 'A valid branch and license context is required', 403);
  const result = await businessCatalog.applyCatalog(db, selection, ctx);
  if (!result.status) return fail(res, result.message);
  return ok(res, result, 'Catalog applied');
}

/*
 * BC-008 usage counting. Items do not carry a stored item-type reference on
 * legacy rows, so a reference is counted two ways, deliberately erring on
 * the over-counting side - a delete guard must never undercount:
 *
 *   1. an explicit `item_type` / `item_type_id` field matching the type id
 *      or name (rows written by type-aware intake paths);
 *   2. the established leading-name-token inference the legacy SKU repair
 *      already uses: intake names items "<Type> <brand> <attributes>", so a
 *      name starting with the type name plus a word boundary references it.
 *
 * Matching is case-insensitive exact-prefix with a [\s-/] boundary, so
 * "Bralette X" never counts against "Bra".
 */
function usageQueryForType(type, wall) {
  const itemBarcodes = require('../utils/item-barcodes');
  const escapedName = String(type.name || '')
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const id = String(type._id);
  const references = [];
  for (const field of ['item_type', 'item_type_id']) {
    references.push({ [field]: { $in: [type._id, id] } });
    if (escapedName) references.push({ [field]: { $regex: `^${escapedName}$`, $options: 'i' } });
  }
  if (escapedName) {
    references.push({ name: { $regex: `^${escapedName}([\\s\\-/].*)?$`, $options: 'i' } });
  }
  const query = { del_status: { $nin: [1, '1', true] } };
  if (wall.license) query.license = wall.license;
  query.$and = [itemBarcodes.branchScope(wall.branch_id), { $or: references }];
  return query;
}

async function usageCountsByType(db, wall, types) {
  /* Ask MongoDB for exact counts instead of materializing the branch's item
     collection and multiplying it by every type. There is deliberately no
     result cap: a delete guard that stops at 100,000 rows would undercount
     exactly the large catalogs most likely to depend on it. Each count uses
     the same branch_access scope as item barcode/SKU conflict checks. */
  const entries = await Promise.all(
    types.map(async (type) => [
      String(type._id),
      await db.collection('items').countDocuments(usageQueryForType(type, wall)),
    ])
  );
  return new Map(entries);
}

async function itemTypes(req, res) {
  if (!matrix.checkPermission('branch', 'read', req.user)) {
    return fail(res, 'You do not have permission to read item types', 403);
  }
  const db = req.db;
  if (!db) return fail(res, 'Database unavailable', 503);
  const ctx = validCatalogContext(req);
  if (!ctx) return fail(res, 'A valid branch and license context is required', 403);
  const wall = scopeWall(ctx);
  const rows = await db
    .collection('item_types')
    .find(
      { ...wall, del_status: { $nin: [1, '1', true] } },
      {
        projection: {
          name: 1,
          code: 1,
          variant_fields: 1,
          sizes: 1,
          hsn: 1,
          gst_rule: 1,
          sku_scheme: 1,
          subcategory_id: 1,
          subcategory_label: 1,
          categories: 1,
        },
      }
    )
    .sort({ name: 1 })
    .limit(500)
    .toArray();
  /* The usage count is what the operator reads before choosing Delete:
     zero means safe, anything else is the reason the row stays. */
  const usageCounts = await usageCountsByType(db, wall, rows);
  /* A scheme segment is an intake question even when the field is not a
     controlled variant master. Resolution is the generator's own order:
     item-type override, subcategory override, business default. The old
     embedded per-type catalog hint is deliberately not consulted here -
     migration 006 either promoted a genuinely different one into an explicit
     override or discarded it as a duplicate of the default. */
  let effective;
  if (skuSchemesService) {
    const schemes = await db
      .collection('sku_schemes')
      .find(wall, { projection: { item_type: 1, subcategory_id: 1, template: 1, active: 1 } })
      .limit(1000)
      .toArray();
    /* A read endpoint must not lazily write configuration. Before the wizard
       or migration has materialized the default row, present the catalog
       fallback virtually; the first actual generation still owns creating the
       persistent scheme under its write lock. */
    if (!schemes.some((scheme) => !scheme.item_type && !scheme.subcategory_id)) {
      schemes.push({
        item_type: null,
        subcategory_id: null,
        template: skuSchemesService.defaultTemplate(),
        active: true,
      });
    }
    effective = skuSchemesService.effectiveTemplates(rows, schemes);
  } else {
    /* Catalog-only seam: no scheme engine on this installation yet, so every
       type presents the catalog default template virtually as the business
       default. Nothing is written. */
    const fallback = businessCatalog.catalog().defaultSkuScheme || '';
    effective = new Map(
      rows.map((row) => [
        String(row._id),
        { item_type: null, subcategory_id: null, template: fallback, active: true },
      ])
    );
  }
  const fieldsInScheme = (template) => {
    const fields = [];
    for (const match of String(template || '').matchAll(/\{([a-z]+)(?::\d+)?\}/g)) {
      if (!['type', 'seq'].includes(match[1]) && !fields.includes(match[1])) fields.push(match[1]);
    }
    return fields;
  };
  return ok(
    res,
    rows.map((r) => {
      const scheme = effective.get(String(r._id));
      const template = scheme ? scheme.template : '';
      const variantFields = Array.isArray(r.variant_fields) ? r.variant_fields : [];
      const attributeFields = [...new Set([...fieldsInScheme(template), ...variantFields])];
      return {
        ...r,
        _id: String(r._id),
        sku_scheme: template,
        sku_scheme_scope: scheme
          ? scheme.item_type
            ? 'item-type'
            : scheme.subcategory_id
              ? 'subcategory'
              : 'default'
          : '',
        attribute_fields: attributeFields,
        usage_count: usageCounts.get(String(r._id)) || 0,
      };
    })
  );
}

/*
 * BC-008: delete an item type only when zero active items reference it. The
 * count is re-checked inside the shared write lock - the same ordering item
 * writes observe - so a type cannot vanish under a row being committed at
 * the same moment. Deletion is the established tombstone (`del_status: 1`)
 * so sync propagates it cleanly, and a type-specific SKU override is
 * deactivated rather than deleted: the lane high-water mark it minted SKUs
 * from must never rewind, and a re-added type can reactivate cleanly.
 */
async function deleteItemType(req, res) {
  if (!matrix.checkPermission('branch', 'write', req.user)) {
    return fail(res, 'You do not have permission to delete item types', 403);
  }
  const db = req.db;
  if (!db) return fail(res, 'Database unavailable', 503);
  const ctx = validCatalogContext(req);
  if (!ctx) return fail(res, 'A valid branch and license context is required', 403);
  const { ObjectId } = require('mongodb');
  if (!ObjectId.isValid(String(req.params && req.params.id))) {
    return fail(res, 'Choose a valid item type to delete');
  }
  const id = new ObjectId(String(req.params.id));
  const wall = scopeWall(ctx);
  const itemBarcodes = require('../utils/item-barcodes');
  const result = await itemBarcodes.withWriteLock(
    { licenseId: ctx.licenseId, branchId: ctx.branchId },
    async () => {
      const type = await db.collection('item_types').findOne({
        _id: id,
        ...wall,
        del_status: { $nin: [1, '1', true] },
      });
      if (!type) return { status: 404, message: 'The item type was not found in this branch.' };
      const counts = await usageCountsByType(db, wall, [type]);
      const usage = counts.get(String(type._id)) || 0;
      if (usage > 0) {
        return {
          status: 409,
          usage_count: usage,
          message:
            `"${type.name}" is used by ${usage} item${usage === 1 ? '' : 's'} in this branch and cannot be deleted. ` +
            'Move or delete those items first - an in-use type is never removed.',
        };
      }
      await db
        .collection('item_types')
        .updateOne(
          { _id: id },
          { $set: { del_status: 1, deleted_date: new Date(), updated_date: new Date(), deleted_by: ctx.userName || '', updated_by: ctx.userName || '' } }
        );
      const override = await db
        .collection('sku_schemes')
        .updateMany(
          { ...wall, item_type: String(id), active: { $ne: false } },
          { $set: { active: false, updated_date: new Date(), deactivated_by: 'item-type-delete' } }
        );
      return {
        status: 200,
        removed: { _id: String(type._id), name: type.name || '', usage_count: 0 },
        overrides_deactivated: (override && override.modifiedCount) || 0,
      };
    }
  );
  if (result.status === 200) {
    return ok(res, result, `Item type deleted.`);
  }
  return fail(res, result.message, result.status);
}

module.exports = { catalogMenu, seedCatalog, itemTypes, deleteItemType };
