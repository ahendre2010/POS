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
      const seeded = await req.db
        .collection('item_types')
        .distinct('subcategory_id', { ...wall, subcategory_id: { $exists: true, $ne: '' }, del_status: { $nin: [1, '1', true] } });
      const seededSet = new Set((seeded || []).map((s) => String(s)));
      for (const vertical of menu.verticals) {
        for (const sub of vertical.subcategories) {
          sub.seeded = seededSet.has(sub.id);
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
    .find({ ...wall, del_status: { $nin: [1, '1', true] } }, { projection: { name: 1, code: 1, variant_fields: 1, sizes: 1, hsn: 1, gst_rule: 1, sku_scheme: 1, subcategory_label: 1, categories: 1 } })
    .sort({ name: 1 })
    .limit(500)
    .toArray();
  /* A scheme segment is an intake question even when the field is not a
     controlled variant master. Existing shops seeded before brand appeared
     in variant_fields therefore still expose it here, derived from the
     type's scheme (or the branch scheme when one has already been saved).
     This is read-time presentation, not a migration or a rewrite of the
     shop's catalog. */
  const schemes = await db
    .collection('sku_schemes')
    .find({ ...wall, active: { $ne: false } }, { projection: { item_type: 1, template: 1 } })
    .limit(500)
    .toArray();
  const schemeByType = new Map(schemes.map((scheme) => [String(scheme.item_type || ''), scheme.template]));
  const fieldsInScheme = (template) => {
    const fields = [];
    for (const match of String(template || '').matchAll(/\{([a-z]+)(?::\d+)?\}/g)) {
      if (!['type', 'seq'].includes(match[1]) && !fields.includes(match[1])) fields.push(match[1]);
    }
    return fields;
  };
  return ok(res, rows.map((r) => {
    const template = schemeByType.get(String(r._id)) || r.sku_scheme || schemeByType.get('') || '';
    const variantFields = Array.isArray(r.variant_fields) ? r.variant_fields : [];
    const attributeFields = [...new Set([...fieldsInScheme(template), ...variantFields])];
    return { ...r, _id: String(r._id), sku_scheme: template || r.sku_scheme, attribute_fields: attributeFields };
  }));
}

module.exports = { catalogMenu, seedCatalog, itemTypes };
