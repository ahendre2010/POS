const { body } = require('express-validator');
const { FIELD_LIMITS, ERROR_MESSAGES } = require('../constants/install.constants');
const { ObjectId } = require('mongodb');

/**
 * Validation middleware for installation
 * Applied to POST /install endpoint
 */
const validateInstallation = [
  body('register_companyname')
    .trim()
    .notEmpty()
    .withMessage(ERROR_MESSAGES.COMPANY_NAME_REQUIRED)
    .isLength({ min: FIELD_LIMITS.COMPANY_NAME_MIN, max: FIELD_LIMITS.COMPANY_NAME_MAX })
    .withMessage(ERROR_MESSAGES.COMPANY_NAME_LENGTH),

  body('register_username')
    .trim()
    .notEmpty()
    .withMessage(ERROR_MESSAGES.USERNAME_REQUIRED)
    .isLength({ min: FIELD_LIMITS.USERNAME_MIN, max: FIELD_LIMITS.USERNAME_MAX })
    .withMessage(
      `Username must be between ${FIELD_LIMITS.USERNAME_MIN} and ${FIELD_LIMITS.USERNAME_MAX} characters`
    ),

  body('register_useremail')
    .trim()
    .notEmpty()
    .withMessage(ERROR_MESSAGES.EMAIL_REQUIRED)
    .isEmail()
    .withMessage(ERROR_MESSAGES.VALID_EMAIL_REQUIRED)
    .isLength({ max: FIELD_LIMITS.EMAIL_MAX })
    .withMessage(`Email must not exceed ${FIELD_LIMITS.EMAIL_MAX} characters`),

  body('register_userphone')
    .optional()
    .trim()
    .isLength({ max: FIELD_LIMITS.PHONE_MAX })
    .withMessage(ERROR_MESSAGES.PHONE_LENGTH),

  // Either a plaintext password (the desktop install wizard) or an already
  // bcrypt-hashed one (a cloud signup, where the plaintext is never kept).
  body('register_userpassword')
    .if((_value, { req }) => !req.body.register_userpasswordhash)
    .notEmpty()
    .withMessage('Password is required')
    .isString()
    .withMessage('Password must be a string')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters')
    .bail()
    .custom((value) => typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= 72)
    .withMessage(
      'Password must not exceed 72 UTF-8 bytes; accented characters and symbols may use more than one byte'
    ),

  body('register_userpasswordhash')
    .optional()
    .matches(/^\$2[aby]?\$\d{2}\$[./A-Za-z0-9]{53}$/)
    .withMessage('register_userpasswordhash must be a bcrypt hash'),

  // Older provisioners do not send confirmation. When supplied by a setup
  // form, enforce exact equality server-side as well as in the renderer.
  body('register_password_confirm')
    .optional()
    .custom((value, { req }) => value === req.body.register_userpassword)
    .withMessage('Password confirmation does not match password'),

  body('register_license')
    .notEmpty()
    .withMessage('License ID is required')
    .custom((value) => {
      if (!ObjectId.isValid(value)) {
        throw new Error('Invalid license ID format');
      }
      return true;
    }),

  body('register_firstname').optional().trim(),
  body('register_lastname').optional().trim(),
  body('register_address').optional().trim(),
  body('register_fullnumber').optional().trim(),
  body('register_country').optional().trim(),
  body('register_countryid').optional().trim(),
  body('register_state').optional().trim(),
  body('register_timezone').optional().trim(),
  body('register_demo').optional(),
  body('businessType')
    .optional()
    .trim()
    .isIn([
      'icecream',
      'cafe',
      'bakery',
      'supermarket',
      'kirana',
      'grocery',
      'textile',
      'electrical',
      'hardware',
      '',
    ])
    .withMessage(
      'Business type must be one of: supermarket, textile, electrical, hardware, cafe, bakery, icecream'
    ),
];

/**
 * Validation middleware for cleanup operation
 * Applied to POST /install/cleanup endpoint
 */
const validateCleanup = [
  body('license_id')
    .notEmpty()
    .withMessage(ERROR_MESSAGES.LICENSE_ID_REQUIRED)
    .custom((value) => {
      if (!ObjectId.isValid(value)) {
        throw new Error('Invalid license ID format');
      }
      return true;
    }),
];

/**
 * Middleware to verify installation key and secret
 * Can be used as route middleware
 */
const verifyInstallationCredentials = (req, res, next) => {
  const config = require('../config/config');
  const key = req.body.key || req.headers['x-posnic-key'];
  const secret = req.body.secret || req.headers['x-posnic-secret'];

  // Unconfigured means closed. Without this an empty env would compare
  // undefined against undefined and let anyone through.
  if (!config.posnic_key || !config.posnic_secret) {
    console.warn('[install] refused: POSNIC_KEY/POSNIC_SECRET are not configured');
    return res.status(503).json({
      type: 'error',
      message: 'Installation is not configured on this server',
      data: null,
    });
  }

  if (key !== config.posnic_key || secret !== config.posnic_secret) {
    return res.status(401).json({
      type: 'error',
      message: ERROR_MESSAGES.UNAUTHORIZED,
      data: null,
    });
  }

  next();
};

/**
 * Map the first-run wizard payload onto the install shape.
 *
 * The wizard speaks in the operator's words - shop, admin, categories - and
 * the install service speaks in register_* fields. Translating here, in the
 * middleware, means the wizard is checked by exactly the same chains that
 * guard /install/add: one password rule, one email rule, one place a limit
 * lives. A second validator drifting from the first is how setup ends up
 * accepting what login rejects.
 */
const mapWizardPayload = (req, _res, next) => {
  const body = req.body || {};
  const shop = body.shop || {};
  const admin = body.admin || {};

  /* The license is the shop's own identity. A self-hosted first run has no
     license server to ask, so the server mints one; the wizard never sends it. */
  const { ObjectId: WizardObjectId } = require('mongodb');
  req.body = {
    ...body,
    register_license: body.register_license || String(new WizardObjectId()),
    register_companyname: typeof shop.name === 'string' ? shop.name : '',
    register_address: typeof shop.address === 'string' ? shop.address : '',
    register_fullnumber: typeof shop.phone === 'string' ? shop.phone : '',
    register_userphone: typeof shop.phone === 'string' ? shop.phone : '',
    register_country: typeof shop.country === 'string' ? shop.country : '',
    register_countryid: typeof shop.country_id === 'string' ? shop.country_id : '',
    register_state: typeof shop.state === 'string' ? shop.state : '',
    register_city: typeof shop.city === 'string' ? shop.city : '',
    register_currency: typeof shop.currency === 'string' ? shop.currency : '',
    register_timezone: typeof shop.timezone === 'string' ? shop.timezone : '',
    register_username: typeof admin.username === 'string' ? admin.username : '',
    register_useremail: typeof admin.email === 'string' ? admin.email : '',
    register_userpassword: typeof admin.password === 'string' ? admin.password : undefined,
    register_password_confirm:
      typeof admin.password_confirm === 'string' ? admin.password_confirm : undefined,
    register_firstname: typeof admin.firstname === 'string' ? admin.firstname : '',
    register_lastname: typeof admin.lastname === 'string' ? admin.lastname : '',
    /* The catalog seed is the wizard's starter data; demo packs stay opt-in
       through the legacy install path. */
    register_demo: false,
    businessType: '',
  };
  next();
};

/**
 * Wizard-specific validation, run before validateInstallation. The install
 * chains check the mapped register_* fields; these check what only the
 * wizard carries.
 */
const validateWizard = [
  body('setup_id')
    .isString()
    .withMessage('setup_id is required')
    .trim()
    .isLength({ min: 8, max: 128 })
    .withMessage('setup_id must be between 8 and 128 characters'),

  body('businessCategories')
    .isArray({ min: 1 })
    .withMessage('Choose at least one business category'),
  body('businessCategories.*')
    .isString()
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Business category ids must be short strings'),

  body('printDesign').optional({ nullable: true }).isObject(),
  body('printDesign.paper')
    .optional()
    .isIn(['thermal', 'a4'])
    .withMessage('printDesign.paper must be thermal or a4'),
  body('printDesign.header').optional().isString().isLength({ max: 500 }),
  body('printDesign.footer').optional().isString().isLength({ max: 500 }),

  /* GSTIN is optional and never blocks: the cap here is a payload-shape
     guard, not a format rule. The wizard service normalises what it can and
     quietly drops what does not look like a GSTIN, because a typo in an
     optional tax field must never cost somebody their whole setup submit. */
  body('shop.gstin')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 32 })
    .withMessage('shop.gstin must be a short string'),

  /* One business-level SKU default plus optional subcategory exceptions.
     Unlike the GSTIN these ARE blocking: a template that cannot produce
     unique SKUs seeds broken schemes into a brand-new shop, and the operator
     is right there on the step that edits them - naming the problem is a
     correction, not a dead end. */
  body('skuSchemeDefault')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 120 })
    .withMessage('The business SKU scheme must be a short string')
    .bail()
    .custom((template) => {
      if (!String(template || '').trim()) return true;
      const { validateTemplate } = require('../services/sku-template');
      const result = validateTemplate(template);
      if (!result.ok) throw new Error(`Business SKU scheme: ${result.errors.join(' ')}`);
      return true;
    }),
  body('skuSchemeOverrides').optional({ nullable: true }).isObject(),
  body('skuSchemeOverrides.*')
    .isString()
    .isLength({ max: 120 })
    .withMessage('SKU scheme templates must be short strings')
    .bail()
    .custom((template, { path }) => {
      const { validateTemplate } = require('../services/sku-template');
      const result = validateTemplate(template);
      if (!result.ok) {
        const key = String(path || '').replace(/^skuSchemeOverrides\.?/, '') || 'template';
        throw new Error(`SKU scheme for ${key}: ${result.errors.join(' ')}`);
      }
      return true;
    }),
];

module.exports = {
  validateInstallation,
  validateCleanup,
  validateWizard,
  mapWizardPayload,
  verifyInstallationCredentials,
};
