const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const skuSchemes = require('../services/sku-schemes');
const identifierRepair = require('../services/identifier-repair');
const internalIdentifierSettings = require('../services/internal-identifier-settings');
const { context, allowed, fail } = require('../utils/branch-access');

/*
 * Repair generation for items that already exist (see
 * services/identifier-repair): explicit, operator-invoked, item-write
 * acts. Like scheme generation they never run automatically and never
 * rewrite an identifier an item already carries.
 */
const repairHandler = (fn) => async (req, res, next) => {
  try {
    if (!req.user || !allowed(req.user, 'item', 'write')) {
      fail('Item write permission is required to repair identifiers.', 403);
    }
    const c = await context(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json({
      type: 'success',
      data: await fn(
        req.db,
        {
          branchId: c.branchId,
          licenseId: c.license,
          userName: (req.user && (req.user.username || req.user.email)) || '',
        },
        body
      ),
    });
  } catch (error) {
    next(error);
  }
};

/*
 * Scheme-driven SKU generation (retail-onboarding design §3). The schemes
 * are branch configuration - read by item operators, written by settings
 * administrators; generation itself is an item-write act that only ever
 * SUGGESTS a value for a blank field and writes nothing.
 *
 * This router is mounted at /items immediately before the legacy item router
 * so the public URL contract is unchanged while the hot upstream file stays
 * small. Its fixed paths must therefore win over items.routes.js's '/:id'.
 * Authentication is endpoint-specific rather than router.use(protect): this
 * shared /items mount also sees kiosk, QR and mobile storefront requests on
 * its way to the legacy router, and a router-wide guard would make those
 * public self-authenticated endpoints impossible to reach.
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
router.put(
  '/internalIdentifierSettings',
  protect,
  preferenceHandler(internalIdentifierSettings.save)
);
router.post(
  '/generate-barcodes',
  protect,
  repairHandler((db, ctx, body) => identifierRepair.generateMissingBarcodes(db, ctx, body.item_ids))
);
router.post(
  '/repair-legacy-skus',
  protect,
  repairHandler((db, ctx, body) =>
    identifierRepair.relabelLegacySkus(db, ctx, {
      confirm: body.confirm === true,
      decisions: body.decisions,
    })
  )
);

module.exports = router;
