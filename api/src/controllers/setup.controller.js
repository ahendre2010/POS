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
  return ok(res, businessCatalog.listVerticals());
}

async function seedCatalog(req, res) {
  if (!matrix.checkPermission('settings', 'write', req.user)) {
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
  return ok(res, rows.map((r) => ({ ...r, _id: String(r._id) })));
}

module.exports = { catalogMenu, seedCatalog, itemTypes };
