'use strict';
const accountAuthority = require('../utils/account-authority');

/*
 * Purchase orders (PO_LIFECYCLE_DESIGN.md). ACL: the receiving permission -
 * POs belong to purchasing, and a shop that can record receipts can plan
 * them. Reads need receiving.read, anything that changes a PO needs
 * receiving.write. Stock is never touched here - see the repository header.
 */

const PurchaseOrderRepository = require('../repositories/purchase-order.repository');

const repository = new PurchaseOrderRepository();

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
    userId: user._id || null,
    userName: user.username || user.email || '',
  };
}

function can(req, perm) {
  const user = req.user;
  if (perm === 'write' && Object.hasOwn(user?.access?.pos || {}, 'purchase_order_write')) {
    return (
      accountAuthority.moduleAdminType(String(user.usertype || user.role || '').toLowerCase()) ||
      (user.access.receiving?.write === true && user.access.pos.purchase_order_write === true)
    );
  }
  return user?.access?.receiving?.[perm] !== false;
}

const fail = (res, message, code = 400) =>
  res.status(code).json({ type: 'error', message, data: null });
const ok = (res, data, message) => res.json({ type: 'success', message, data });

/* Purchase intake writes CATALOG items as well as the order, so receiving
   write alone is not enough: the same item.write matrix rule as itemsImport
   applies, resolved through the shared base-controller seam rather than a
   hand-rolled access read (a missing grant is not consent). */
const itemMatrix = new (require('./base.controller'))();
function canWriteItems(req) {
  return itemMatrix.checkPermission('item', 'write', req.user);
}
/* Intake is new surface, so it does not inherit the legacy `!== false`
   reading of the receiving grant: an undefined permission is not consent
   here even though the older purchase-order endpoints still read it that
   way. */
function canWriteReceiving(req) {
  /* Mirror the ordinary purchase-order write rule: an explicit
     access.pos.purchase_order_write override narrows intake exactly as it
     narrows ordinary order writes, but BOTH receiving.write and the override
     must be true - missing keys are never consent, and the module-admin
     bypass matches `can` above. Without the override the receiving.write
     matrix decides. */
  const user = req.user;
  if (Object.hasOwn(user?.access?.pos || {}, 'purchase_order_write')) {
    return (
      accountAuthority.moduleAdminType(String(user.usertype || user.role || '').toLowerCase()) ||
      (user.access.receiving?.write === true && user.access.pos.purchase_order_write === true)
    );
  }
  return itemMatrix.checkPermission('receiving', 'write', req.user);
}

module.exports = {
  async create(req, res) {
    try {
      if (!can(req, 'write')) return fail(res, 'Unauthorized access', 403);
      const r = await repository.upsertOrder(req.body || {}, '', contextOf(req));
      return r.status ? ok(res, r.data, r.message) : fail(res, r.message);
    } catch (error) {
      console.error('Error in purchase-orders create:', error);
      return fail(res, error.message, 500);
    }
  },

  async update(req, res) {
    try {
      if (!can(req, 'write')) return fail(res, 'Unauthorized access', 403);
      const r = await repository.upsertOrder(req.body || {}, req.params.id, contextOf(req));
      return r.status ? ok(res, r.data, r.message) : fail(res, r.message);
    } catch (error) {
      console.error('Error in purchase-orders update:', error);
      return fail(res, error.message, 500);
    }
  },

  async history(req, res) {
    if (!can(req, 'read')) return fail(res, 'Unauthorized access', 403);
    const context = contextOf(req);
    if (!context.branchId || !context.licenseId) return fail(res, 'Branch access required', 403);
    try {
      const data = await require('../services/purchase-history')(req.db, context, req.query);
      return ok(res, data, 'Purchase history');
    } catch (error) {
      return fail(res, error.message);
    }
  },

  async list(req, res) {
    try {
      if (!can(req, 'read')) return fail(res, 'Unauthorized access', 403);
      const r = await repository.listOrders(
        {
          page: req.query.page,
          limit: req.query.limit,
          status: req.query.status,
          supplierId: req.query.supplier_id,
        },
        contextOf(req)
      );
      return r.status ? ok(res, r.data, r.message) : fail(res, r.message);
    } catch (error) {
      console.error('Error in purchase-orders list:', error);
      return fail(res, error.message, 500);
    }
  },

  async getById(req, res) {
    try {
      if (!can(req, 'read')) return fail(res, 'Unauthorized access', 403);
      const r = await repository.getOrder(req.params.id, contextOf(req));
      return r.status ? ok(res, r.data, r.message) : fail(res, r.message, 404);
    } catch (error) {
      console.error('Error in purchase-orders getById:', error);
      return fail(res, error.message, 500);
    }
  },

  async transition(req, res) {
    try {
      if (!can(req, 'write')) return fail(res, 'Unauthorized access', 403);
      const r = await repository.transition(req.params.id, req.body?.action, contextOf(req));
      return r.status ? ok(res, r.data, r.message) : fail(res, r.message);
    } catch (error) {
      console.error('Error in purchase-orders transition:', error);
      return fail(res, error.message, 500);
    }
  },

  /*
   * Purchase intake (fork-docs/research/inventory-onboarding-design.md): paste or
   * scan a supplier's lines, review what is new versus existing, then write
   * catalog + exactly one order in a single idempotent batch. Preview never
   * writes; commit demands the preview's review_token back.
   */
  async intakePreview(req, res) {
    try {
      if (!canWriteReceiving(req) || !canWriteItems(req))
        return fail(res, 'Unauthorized access', 403);
      const context = contextOf(req);
      if (!context.branchId || !context.licenseId) return fail(res, 'Branch access required', 403);
      const intake = require('../services/purchase-intake');
      const result = await intake.preview(req.db, req.body || {}, context);
      if (!result.ok) return fail(res, result.error);
      const { canonical, ...review } = result;
      return ok(res, review, 'Review the rows before anything is written.');
    } catch (error) {
      console.error('Error in purchase-orders intakePreview:', error);
      return fail(res, error.message, 500);
    }
  },

  async intakeCommit(req, res) {
    try {
      if (!canWriteReceiving(req) || !canWriteItems(req))
        return fail(res, 'Unauthorized access', 403);
      const context = contextOf(req);
      if (!context.branchId || !context.licenseId) return fail(res, 'Branch access required', 403);
      const intake = require('../services/purchase-intake');
      const result = await intake.commit(req.db, req.body || {}, context);
      if (!result.ok) {
        const code = result.code === 'review-mismatch' ? 409 : 400;
        return res.status(code).json({ type: 'error', message: result.error, data: result });
      }
      return ok(res, result, 'Purchase intake committed.');
    } catch (error) {
      console.error('Error in purchase-orders intakeCommit:', error);
      return fail(res, error.message, 500);
    }
  },

  async remove(req, res) {
    try {
      if (!can(req, 'write')) return fail(res, 'Unauthorized access', 403);
      const r = await repository.deleteOrder(req.params.id, contextOf(req));
      return r.status ? ok(res, r.data, r.message) : fail(res, r.message);
    } catch (error) {
      console.error('Error in purchase-orders remove:', error);
      return fail(res, error.message, 500);
    }
  },
};
