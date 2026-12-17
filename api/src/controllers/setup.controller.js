'use strict';

/*
 * Business-catalog onboarding endpoints: the vertical menu, the idempotent
 * seed application, and the branch's item types. The first-run wizard uses
 * the same seed application internally - there is one way to seed, whether
 * the caller is a new shop in the wizard or an existing shop adding a
 * vertical from settings.
 *
 * Controllers own authentication/context translation only. Catalog mutation
 * belongs to services/business-catalog.js, while item-type persistence and
 * lifecycle orchestration belong to the item-type repository and service.
 */

const { ObjectId } = require('mongodb');
const businessCatalog = require('../services/business-catalog');
const itemTypesService = require('../services/item-types.service');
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
    licenseId: req.tenantContext?.licenseId || user.license || user.license_id || null,
    userName: user.username || user.email || '',
  };
}

function validCatalogContext(req) {
  /* Catalog rows are tenant-and-branch data. A malformed or absent scope must
     refuse the operation: silently dropping either half of the wall is how a
     branch read becomes another license's read. */
  const ctx = contextOf(req);
  const branchText = ctx.branchId == null ? '' : String(ctx.branchId);
  const licenseText = ctx.licenseId == null ? '' : String(ctx.licenseId);
  if (!ObjectId.isValid(branchText) || !ObjectId.isValid(licenseText)) return null;
  return { ...ctx, branchId: branchText, licenseId: licenseText };
}

function scopeWall(ctx) {
  return {
    license: new ObjectId(String(ctx.licenseId)),
    branch_id: new ObjectId(String(ctx.branchId)),
  };
}

const fail = (res, message, code = 400) =>
  res.status(code).json({ type: 'error', message, data: null });
const ok = (res, data, message = 'OK') => res.json({ type: 'success', message, data });

async function catalogMenu(req, res) {
  /* The static taxonomy is reference data and remains available even when a
     legacy session cannot supply branch context. Branch-owned annotations are
     added only behind a complete valid scope; otherwise they are omitted
     rather than produced by a widened query. */
  try {
    const ctx = validCatalogContext(req);
    if (req.db && ctx && matrix.checkPermission('branch', 'read', req.user)) {
      return ok(res, await businessCatalog.menuForBranch(req.db, scopeWall(ctx)));
    }
  } catch (error) {
    /* A missing annotation must never take the static reference menu down. */
  }
  return ok(res, businessCatalog.listVerticals());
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
  /* Catalog seeding is the write path that introduces item types after the
     startup migration has already run. Materialize the branch default scheme
     here rather than letting a later GET perform a checkpoint-visible write. */
  await require('../services/sku-schemes').seedSchemes(db, ctx);
  return ok(res, result, 'Catalog applied');
}

async function itemTypes(req, res) {
  if (!matrix.checkPermission('branch', 'read', req.user)) {
    return fail(res, 'You do not have permission to read item types', 403);
  }
  const db = req.db;
  if (!db) return fail(res, 'Database unavailable', 503);
  const ctx = validCatalogContext(req);
  if (!ctx) return fail(res, 'A valid branch and license context is required', 403);
  return ok(res, await itemTypesService.list(db, scopeWall(ctx)));
}

async function deleteItemType(req, res) {
  if (!matrix.checkPermission('branch', 'write', req.user)) {
    return fail(res, 'You do not have permission to delete item types', 403);
  }
  const db = req.db;
  if (!db) return fail(res, 'Database unavailable', 503);
  const ctx = validCatalogContext(req);
  if (!ctx) return fail(res, 'A valid branch and license context is required', 403);
  if (!ObjectId.isValid(String(req.params && req.params.id))) {
    return fail(res, 'Choose a valid item type to delete');
  }
  const result = await itemTypesService.remove(
    db,
    scopeWall(ctx),
    ctx,
    new ObjectId(String(req.params.id))
  );
  if (result.status === 200) {
    return ok(res, result, 'Item type deleted.');
  }
  return fail(res, result.message, result.status);
}

module.exports = { catalogMenu, seedCatalog, itemTypes, deleteItemType };
