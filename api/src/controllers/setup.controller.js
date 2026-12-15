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

function contextOf(req) {
  const user = req.user || {};
  return {
    branchId:
      req.tenantContext?.branchId ||
      user.branch_id ||
      (Array.isArray(user.branch_access) && user.branch_access[0]?.branch_id) ||
      null,
    branchName: req.tenantContext?.branchName || user.branch_name || '',
    licenseId: req.tenantContext?.licenseId || user.license || null,
    userName: user.username || user.email || '',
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
    const ctx = contextOf(req);
    if (req.db && ctx.licenseId) {
      const { ObjectId } = require('mongodb');
      const wall = {};
      if (ctx.licenseId) wall.license = new ObjectId(String(ctx.licenseId));
      if (ctx.branchId) wall.branch_id = new ObjectId(String(ctx.branchId));
      const rows = await req.db
        .collection('item_types')
        .find(
          { ...wall, subcategory_id: { $exists: true, $ne: '' }, del_status: { $nin: [1, '1', true] } },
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
      const branchNames = new Set((allTypeRows || []).map((r) => String(r.name || '').trim().toLowerCase()));
      for (const vertical of menu.verticals) {
        for (const sub of vertical.subcategories) {
          sub.seeded = seededSet.has(sub.id);
          if (sub.seeded) {
            const missing = (sub.itemTypes || []).filter(
              (t) => !branchNames.has(String(t.name || '').trim().toLowerCase())
            );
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
  const result = await businessCatalog.applyCatalog(db, selection, contextOf(req));
  if (!result.status) return fail(res, result.message);
  return ok(res, result, 'Catalog applied');
}

async function itemTypes(req, res) {
  const db = req.db;
  if (!db) return fail(res, 'Database unavailable', 503);
  const ctx = contextOf(req);
  const { ObjectId } = require('mongodb');
  const wall = {};
  if (ctx.licenseId) wall.license = new ObjectId(String(ctx.licenseId));
  if (ctx.branchId) wall.branch_id = new ObjectId(String(ctx.branchId));
  const rows = await db
    .collection('item_types')
    .find({ ...wall, del_status: { $nin: [1, '1', true] } }, { projection: { name: 1, code: 1, variant_fields: 1, sizes: 1, hsn: 1, gst_rule: 1, sku_scheme: 1, subcategory_id: 1, subcategory_label: 1, categories: 1 } })
    .sort({ name: 1 })
    .limit(500)
    .toArray();
  /* A scheme segment is an intake question even when the field is not a
     controlled variant master. Resolution is the generator's own order:
     item-type override, subcategory override, business default. The old
     embedded per-type catalog hint is deliberately not consulted here -
     migration 006 either promoted a genuinely different one into an explicit
     override or discarded it as a duplicate of the default. */
  const skuSchemes = require('../services/sku-schemes');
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
    schemes.push({ item_type: null, subcategory_id: null, template: skuSchemes.defaultTemplate(), active: true });
  }
  const effective = skuSchemes.effectiveTemplates(rows, schemes);
  const fieldsInScheme = (template) => {
    const fields = [];
    for (const match of String(template || '').matchAll(/\{([a-z]+)(?::\d+)?\}/g)) {
      if (!['type', 'seq'].includes(match[1]) && !fields.includes(match[1])) fields.push(match[1]);
    }
    return fields;
  };
  return ok(res, rows.map((r) => {
    const scheme = effective.get(String(r._id));
    const template = scheme ? scheme.template : '';
    const variantFields = Array.isArray(r.variant_fields) ? r.variant_fields : [];
    const attributeFields = [...new Set([...fieldsInScheme(template), ...variantFields])];
    return {
      ...r,
      _id: String(r._id),
      sku_scheme: template,
      sku_scheme_scope: scheme ? (scheme.item_type ? 'item-type' : scheme.subcategory_id ? 'subcategory' : 'default') : '',
      attribute_fields: attributeFields,
    };
  }));
}

module.exports = { catalogMenu, seedCatalog, itemTypes };
