const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const skuSchemes = require('../services/sku-schemes');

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
router.post('/generate-sku', protect, preferenceHandler(skuSchemes.generate));

module.exports = router;
