const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const skuSchemes = require('../services/sku-schemes');
const identifierRepair = require('../services/identifier-repair');
const internalIdentifierSettings = require('../services/internal-identifier-settings');
const { context, allowed, fail } = require('../utils/branch-access');

const repairHandler = (fn) => async (req, res, next) => {
  try {
    if (!req.user || !allowed(req.user, 'item', 'write')) {
      fail('Item write permission is required to repair identifiers.', 403);
    }
    const c = await context(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const data = await fn(
      req.db,
      {
        branchId: c.branchId,
        licenseId: c.license,
        userName: (req.user && (req.user.username || req.user.email)) || '',
      },
      body
    );
    if (data && data.error) {
      return res.status(data.code === 'generation-disabled' ? 403 : 400).json({
        type: 'error',
        message: data.error,
        data: { code: data.code || 'repair-refused' },
      });
    }
    return res.json({ type: 'success', data });
  } catch (error) {
    next(error);
  }
};

/*
 * Fixed paths must precede the legacy `/items/:id` route. Authentication is
 * per endpoint because public kiosk/QR item routes share this mount.
 */

const preferenceHandler = (fn) => async (req, res, next) => {
  try {
    res.json({ type: 'success', data: await fn(req) });
  } catch (error) {
    next(error);
  }
};

router.get('/skuSchemes', protect, preferenceHandler(skuSchemes.list));
router.post('/skuSchemes', protect, preferenceHandler(skuSchemes.create));
router.put('/skuSchemes/:id', protect, preferenceHandler(skuSchemes.update));
router.delete('/skuSchemes/:id', protect, preferenceHandler(skuSchemes.remove));
router.post('/generate-sku', protect, preferenceHandler(skuSchemes.generate));
router.get(
  '/internalIdentifierSettings',
  protect,
  preferenceHandler(internalIdentifierSettings.read)
);
const dryRunRepair = (db, ctx) => identifierRepair.relabelLegacySkus(db, ctx, { confirm: false });
const confirmRepair = (db, ctx, body) =>
  identifierRepair.relabelLegacySkus(db, ctx, {
    confirm: body.confirm === true,
    decisions: body.decisions,
  });

router.post(
  '/generate-barcodes',
  protect,
  repairHandler((db, ctx, body) => identifierRepair.generateMissingBarcodes(db, ctx, body.item_ids))
);
router.get('/repair-legacy-skus', protect, repairHandler(dryRunRepair));
router.post('/repair-legacy-skus', protect, repairHandler(confirmRepair));

module.exports = router;
