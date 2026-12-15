const express = require('express');
const router = express.Router();
const installController = require('../controllers/install.controller');
const {
  validateInstallation,
  validateCleanup,
  validateWizard,
  mapWizardPayload,
  verifyInstallationCredentials,
} = require('../middleware/install.validation');

/**
 * GET /api/install/status - first-run check for the login page.
 * Unauthenticated on purpose, and deliberately uninformative: the count and
 * the derived yes/no are the whole answer. See the controller.
 */
router.get('/status', (req, res) => installController.status(req, res));

/**
 * GET /api/install/catalog - the business-category menu, unauthenticated so
 * the wizard can read it before any account exists. Static reference data;
 * the decision is recorded on the controller method.
 */
router.get('/catalog', (req, res) => installController.catalog(req, res));

/**
 * GET /api/install/bootstrap-credentials - loopback-only, pre-setup-only
 * handout of this machine's install key/secret so the locally served
 * setup.html can submit. See the controller for the reasoning.
 */
router.get('/bootstrap-credentials', (req, res) =>
  installController.bootstrapCredentials(req, res)
);

/**
 * POST /api/install/wizard - one idempotent first-run submit: shop profile,
 * admin account, business categories and print design in a single call.
 * Same key/secret protection as /install/add, then the wizard mapping, then
 * exactly the validation chains /install/add uses.
 */
router.post(
  '/wizard',
  verifyInstallationCredentials,
  mapWizardPayload,
  validateWizard,
  validateInstallation,
  (req, res) => installController.wizard(req, res)
);

/**
 * POST /api/install/add - Install new Posnic account
 * Creates user, branch, default customer/supplier, taxes, and optionally demo data
 * Requires posnic_key and posnic_secret for authorization
 */
router.post('/add', verifyInstallationCredentials, validateInstallation, (req, res) =>
  installController.add(req, res)
);

// Alias for backward compatibility
router.post('/', verifyInstallationCredentials, validateInstallation, (req, res) =>
  installController.add(req, res)
);

/**
 * POST /api/install/cleanup - Cleanup all data by license ID
 * Removes all records from all collections for the specified license
 * Requires posnic_key and posnic_secret for authorization
 */
router.post('/cleanup', verifyInstallationCredentials, validateCleanup, (req, res) =>
  installController.cleanup(req, res)
);

module.exports = router;
