// src/controllers/install.controller.js
const BaseController = require('./base.controller');
const InstallService = require('../services/install.service');
const InstallWizardService = require('../services/install-wizard.service');
const businessCatalog = require('../services/business-catalog');
const { validationResult } = require('express-validator');
const { HTTP_STATUS, ERROR_MESSAGES } = require('../constants/install.constants');

/**
 * Install Controller
 * Handles HTTP requests for installation operations
 * Uses service layer for business logic
 */
class InstallController extends BaseController {
  constructor() {
    super();
    this.service = new InstallService();
  }

  /**
   * Add/Install new Posnic account
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async add(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      console.log('🎯 Controller received req.body:', {
        register_demo: req.body.register_demo,
        businessType: req.body.businessType,
        register_demo_type: typeof req.body.register_demo,
        db_username: req.body.db_username,
        db_password: req.body.db_password ? '[REDACTED]' : undefined,
      });

      // Validate request (validation middleware should have run)
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const readableErrors = errors
          .array()
          .map((err) => `${err.param}: ${err.msg}`)
          .join(', ');
        return this.sendError(res, ERROR_MESSAGES.VALIDATION_ERROR, HTTP_STATUS.BAD_REQUEST, {
          errors: errors.array(),
          readable: readableErrors,
        });
      }

      // Call service to process installation
      const response = await this.service.processInstallation(req.body);

      if (response.status === true) {
        return this.sendResponse(res, response.data, response.message, HTTP_STATUS.OK);
      } else {
        return this.sendError(res, response.message, HTTP_STATUS.BAD_REQUEST, response.data);
      }
    } catch (error) {
      console.error('Error in InstallController.add:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }

  /**
   * Cleanup all data by license ID
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async cleanup(req, res) {
    try {
      // Validate request (validation middleware should have run)
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const readableErrors = errors
          .array()
          .map((err) => `${err.param}: ${err.msg}`)
          .join(', ');
        return this.sendError(res, ERROR_MESSAGES.VALIDATION_ERROR, HTTP_STATUS.BAD_REQUEST, {
          errors: errors.array(),
          readable: readableErrors,
        });
      }

      const { license_id } = req.body;

      // Call service to cleanup data
      const response = await this.service.cleanupByLicense(license_id);

      if (response.status === true) {
        return this.sendResponse(res, response.data, response.message, HTTP_STATUS.OK);
      } else {
        return this.sendError(res, response.message, HTTP_STATUS.BAD_REQUEST, response.data);
      }
    } catch (error) {
      console.error('Error in InstallController.cleanup:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }

  /**
   * GET /api/install/status - is there anything to sign into yet?
   *
   * Unauthenticated by design: the login page asks it before anybody has an
   * account to authenticate with. That is exactly why it answers only the
   * count and the derived yes/no - no shop name, no version, no user list,
   * nothing a passer-by could use. needsSetup is the whole point; users is
   * there so a deployment check can tell "never set up" from "set up".
   */
  async status(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      const users = await new InstallWizardService().userCount().catch(() => 0);
      return res.status(HTTP_STATUS.OK).json({
        type: 'success',
        message: 'OK',
        data: { users, needsSetup: users === 0 },
      });
    } catch (error) {
      console.error('Error in InstallController.status:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }

  /**
   * GET /api/install/catalog - the business-category menu for the wizard.
   *
   * DECISION, recorded because the authenticated /api/setup/catalog already
   * exists: the wizard runs before there is an account to authenticate with,
   * so the menu is served here without a login. What it serves is static
   * reference data - the same taxonomy committed in this repository - so
   * nothing is exposed that a reader of the source does not already have.
   * Seeding, the operation that writes, stays behind the wizard endpoint's
   * key/secret and its once-only refusal.
   */
  async catalog(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      return res.status(HTTP_STATUS.OK).json({
        type: 'success',
        message: 'OK',
        data: businessCatalog.listVerticals(),
      });
    } catch (error) {
      console.error('Error in InstallController.catalog:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }

  /**
   * GET /api/install/bootstrap-credentials - how the wizard page proves it is
   * this machine's own setup.
   *
   * POST /install/wizard keeps exactly the key/secret protection of
   * /install/add. The browser page cannot know the pair - it was generated
   * into api/.env (self-hosted) or userData (desktop) precisely so that no
   * copy of the source carries it - so the locally served wizard has to be
   * told it. This endpoint is how, under both of these conditions together:
   *
   *   1. the request comes from the machine itself (loopback), and
   *   2. no user account exists yet.
   *
   * Before setup there is nothing on the server to protect - the pair guards
   * the install endpoints, which themselves can only create the first shop -
   * and after setup this endpoint refuses and the pair dies with the wizard.
   * A browser on another machine of the network gets a refusal and the
   * wizard falls back to asking for the key and secret, the way a remote
   * operator would use them against /install/add itself.
   */
  async bootstrapCredentials(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      /*
       * The peer address, never req.ip. In production app.js sets
       * `trust proxy: 1` so nginx's X-Forwarded-For can mark a session as
       * HTTPS - which also means req.ip is whatever the X-Forwarded-For
       * header claims, and a remote caller sending `X-Forwarded-For:
       * 127.0.0.1` would read as loopback and walk away with the install
       * key/secret and the first-run wizard. req.socket.remoteAddress is
       * the address of the actual TCP peer; a header cannot forge it.
       *
       * One hole remains in a proxied deployment: nginx itself IS a
       * loopback peer, so every request it forwards arrives with a loopback
       * socket address. That is what the x-forwarded-for refusal below is
       * for. A request carrying the header passed through a proxy (or claims
       * to have), and a proxied request cannot prove the originator sits at
       * this machine - so it is refused whatever the header says. The
       * genuine first-run browser talks to the server directly and carries
       * no such header; a shopkeeper whose only path is the proxy still has
       * the manual key/secret entry the wizard falls back to.
       */
      const rawPeer = String(req.socket?.remoteAddress || '');
      const peer = rawPeer.startsWith('::ffff:') ? rawPeer.slice(7) : rawPeer;
      const loopback =
        peer === '::1' ||
        peer === '127.0.0.1' ||
        /^127\./.test(peer) ||
        /* unique-local IPv6 (fc00::/7): the private-LAN forms a directly
           connected machine can legitimately answer on. */
        /^(fc|fd)[0-9a-f]{0,2}:/i.test(peer) ||
        /^(fc|fd)[0-9a-f]{2}$/i.test(peer);
      const proxied = Boolean(req.get('x-forwarded-for'));
      const users = await new InstallWizardService().userCount().catch(() => 1);
      if (!loopback || proxied || users > 0) {
        return res.status(403).json({
          type: 'error',
          message: 'Setup credentials are only available on this machine before setup completes',
          data: null,
        });
      }
      const config = require('../config/config');
      if (!config.posnic_key || !config.posnic_secret) {
        return res.status(503).json({
          type: 'error',
          message: 'Installation is not configured on this server',
          data: null,
        });
      }
      return res.status(HTTP_STATUS.OK).json({
        type: 'success',
        message: 'OK',
        data: { key: config.posnic_key, secret: config.posnic_secret },
      });
    } catch (error) {
      console.error('Error in InstallController.bootstrapCredentials:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }

  /**
   * POST /api/install/wizard - the first-run wizard's one submit.
   *
   * The payload arrives already mapped onto the install shape (the
   * mapWizardPayload middleware) and validated by the same chains as
   * /install/add. What the wizard adds is the idempotent ledger, the catalog
   * seed and the print design - see services/install-wizard.service.js.
   */
  async wizard(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const readableErrors = errors
          .array()
          .map((err) => `${err.param || err.path}: ${err.msg}`)
          .join(', ');
        return this.sendError(res, ERROR_MESSAGES.VALIDATION_ERROR, HTTP_STATUS.BAD_REQUEST, {
          errors: errors.array(),
          readable: readableErrors,
        });
      }

      const response = await new InstallWizardService().processWizard(req.body);
      if (response.status === true) {
        const data =
          response.data && typeof response.data === 'object'
            ? { ...response.data, replayed: response.replayed === true }
            : response.data;
        return this.sendResponse(res, data, response.message, HTTP_STATUS.OK);
      }
      const code = response.code === 'setup-complete' ? 403 : HTTP_STATUS.BAD_REQUEST;
      return this.sendError(res, response.message, code, response.data);
    } catch (error) {
      console.error('Error in InstallController.wizard:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }
}

module.exports = new InstallController();
