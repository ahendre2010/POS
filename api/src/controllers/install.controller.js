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

  async status(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      const state = await new InstallWizardService().setupState();
      return res.status(HTTP_STATUS.OK).json({
        type: 'success',
        message: 'OK',
        data: { users: state.users, needsSetup: state.needsSetup },
      });
    } catch (error) {
      console.error('Error in InstallController.status:', error);
      return this.sendError(res, 'Internal server error', HTTP_STATUS.INTERNAL_ERROR, null);
    }
  }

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

  async bootstrapCredentials(req, res) {
    try {
      res.set('Cache-Control', 'no-store');
      // Use the real TCP peer and reject forwarding headers; they can be forged.
      const rawPeer = String(req.socket?.remoteAddress || '');
      const peer = rawPeer.startsWith('::ffff:') ? rawPeer.slice(7) : rawPeer;
      const loopback = peer === '::1' || peer === '127.0.0.1' || /^127\./.test(peer);
      const proxied = Boolean(
        req.get('x-forwarded-for') || req.get('forwarded') || req.get('x-real-ip')
      );
      const state = await new InstallWizardService().setupState();
      if (!loopback || proxied || !state.setupOpen) {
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
