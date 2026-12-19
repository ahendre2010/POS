'use strict';

const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const recoveryCodes = require('../utils/recovery-codes');
const InstallService = require('./install.service');
const InstallRepository = require('../repositories/install.repository');
const businessCatalog = require('./business-catalog');
const BaseModel = require('../models/base.model');

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function branchLocale(branch) {
  return {
    country: text(branch.country),
    country_id: text(branch.country_id),
    state: text(branch.state),
    currency_text: text(branch.currency_text),
    currency_type: text(branch.currency_type),
    time_zone: text(branch.time_zone),
    client_dateformat: text(branch.client_dateformat) || 'dd/mm/yyyy',
    server_dateformat: text(branch.server_dateformat) || 'd/m/Y',
    dateformat_text: text(branch.dateformat_text) || '01/01/2018 -- dd/mm/yyyy',
  };
}

class InstallWizardService {
  constructor() {
    this.installer = new InstallService();
    this.repository = new InstallRepository();
  }

  async userCount() {
    return this.repository.countUsers();
  }

  async setupState() {
    const users = await this.repository.countUsers();
    if (users === 0) return { users, needsSetup: true, setupOpen: true };
    const completed = await this.repository.hasCompletedSetup().catch(() => true);
    let pending = completed ? false : await this.repository.hasPendingSetup().catch(() => false);
    if (pending) {
      const branch = await this.repository.findFirstBranch().catch(() => null);
      if (branch)
        pending = Boolean(await this.repository.findPendingSetup(branch.license).catch(() => null));
    }
    return { users, needsSetup: pending, setupOpen: pending };
  }

  async processWizard(body) {
    let lock;
    try {
      lock = await this.repository.acquireInstallLock();
    } catch (error) {
      return {
        status: false,
        code: 'install-lock-unavailable',
        message: 'Setup could not start safely. Try again; nothing was installed.',
        data: null,
      };
    }
    if (!lock.acquired) {
      return {
        status: false,
        code: 'install-in-progress',
        message: 'Another installation is already in progress on this server.',
        data: null,
      };
    }
    try {
      return await this.processWizardLocked(body, lock);
    } finally {
      await this.repository.releaseInstallLock(lock.owner).catch(() => {});
    }
  }

  async processWizardLocked(body, installLock) {
    const setupId = String(body.setup_id || '').trim();

    // Replay before the users guard: the completing user may already exist.
    const existing = await this.repository.findSetupSubmission(setupId).catch(() => null);
    if (existing) {
      return {
        status: true,
        replayed: true,
        message: 'This setup was already completed.',
        data: {
          ...existing.result,
          recoveryCodes: null,
          recoveryNote:
            'Recovery codes were shown once when setup first completed and are not shown again.',
        },
      };
    }

    // Pending ledger rows distinguish an interrupted wizard from an installed non-wizard shop.
    const users = await this.repository.countUsers();
    let resume = false;
    if (users > 0) {
      const completed = await this.repository.hasCompletedSetup().catch(() => true);
      const initialPending = completed
        ? null
        : await this.repository.findPendingSetup().catch(() => null);
      if (completed || !initialPending) {
        return {
          status: false,
          code: 'setup-complete',
          message: 'Setup is already complete on this server. Sign in instead.',
          data: null,
        };
      }
      resume = true;
    } else {
      await this.repository.beginSetupSubmission(setupId, body.register_license);
    }

    let licenseId;
    let branch;
    let result;

    let existingUser = null;
    if (resume) {
      existingUser = await this.repository.findFirstUser().catch(() => null);
      if (!existingUser) {
        return {
          status: false,
          message:
            'Setup cannot resume because the partial install account could not be read back.',
          data: null,
        };
      }
      branch = await this.repository.findFirstBranch();
      if (!branch) {
        // A pending user without a branch is pre-shop debris from this interrupted attempt.
        const db = await BaseModel.getDb();
        await db.collection('users').deleteOne({ _id: existingUser._id });
        resume = false;
        await this.repository.beginSetupSubmission(setupId, body.register_license);
      } else {
        const matchingPending = await this.repository.findPendingSetup(branch.license);
        if (!matchingPending) {
          return {
            status: false,
            code: 'setup-complete',
            message: 'Setup is already complete on this server. Sign in instead.',
            data: null,
          };
        }
      }
    }

    if (resume) {
      // A never-completed install may never have disclosed its first credentials;
      // the resubmitted owner details become the credentials and rotate recovery codes.
      licenseId = branch.license;
      const now = new Date();
      const username = String(body.register_username || '').trim();
      const email = String(body.register_useremail || '')
        .trim()
        .toLowerCase();
      const recovery = recoveryCodes.enabled() ? recoveryCodes.createBatch(now) : null;
      const update = {
        firstname: String(body.register_firstname || '').trim(),
        lastname: String(body.register_lastname || '').trim(),
        username,
        email,
        password: await bcrypt.hash(String(body.register_userpassword || ''), 10),
        updated_date: now,
        updated_by: username,
        updated_by_id: String(existingUser._id),
      };
      if (recovery) update.localRecovery = recovery.record;
      const db = await BaseModel.getDb();
      const collision = await db.collection('users').findOne({
        _id: { $ne: existingUser._id },
        $or: [{ username }, { email }],
      });
      if (collision) {
        return {
          status: false,
          message: 'Another account already uses that username or email.',
          data: null,
        };
      }
      await db
        .collection('users')
        .updateOne({ _id: existingUser._id }, { $set: update, $inc: { authVersion: 1 } });
      result = {
        username,
        shop: String(branch.branch_name || body.register_companyname || '').trim(),
        catalog: null,
        printDesign: null,
        recoveryCodes: recovery ? recovery.codes : null,
        recoveryAccount: recovery ? email : null,
        resumed: true,
      };
    } else {
      const install = await this.installer.processInstallation(body, installLock);
      if (!install.status) {
        const createdUsers = await this.repository.countUsers().catch(() => -1);
        if (createdUsers === 0) {
          await this.repository.clearPendingSetupSubmission(setupId).catch(() => {});
        }
        return { status: false, message: install.message, data: install.data || null };
      }

      licenseId = new ObjectId(String(body.register_license));
      branch = await this.repository.findBranchByLicense(licenseId);
      result = {
        username: String(body.register_username || '').trim(),
        shop: String(body.register_companyname || '').trim(),
        catalog: null,
        printDesign: null,
        recoveryCodes:
          install.data && install.data.recoveryCodes ? install.data.recoveryCodes : null,
        recoveryAccount:
          install.data && install.data.recoveryAccount ? install.data.recoveryAccount : null,
      };

      if (!branch) {
        return {
          status: false,
          message:
            'The shop was created but its branch could not be read back; setup is incomplete.',
          data: null,
        };
      }
    }

    result.locale = branchLocale(branch);

    // Catalog or SKU failures stay unledgered so the retry can resume.
    const db = await BaseModel.getDb();
    let seed;
    try {
      seed = await businessCatalog.applyCatalog(db, body.businessCategories, {
        branchId: String(branch._id),
        branchName: branch.branch_name || body.register_companyname || '',
        licenseId: String(licenseId),
        userName: body.register_username || 'setup',
      });
    } catch (error) {
      seed = { status: false, message: error.message || 'The catalog seed failed.' };
    }
    if (!seed.status) {
      return {
        status: false,
        code: 'catalog-seed-failed',
        message:
          'The catalog could not be seeded: ' +
          String(seed.message || '').replace(/\.?\s*$/, '.') +
          ' Nothing else was lost - submit the wizard again to finish setup.',
        data: { catalog: { error: seed.message }, resumed: resume },
      };
    }

    try {
      const chosen = new Set((body.businessCategories || []).map((id) => String(id)));
      const overrideInput =
        body.skuSchemeOverrides && typeof body.skuSchemeOverrides === 'object'
          ? body.skuSchemeOverrides
          : {};
      const overrides = Object.fromEntries(
        Object.entries(overrideInput).filter(([id]) => chosen.has(String(id)))
      );
      const skuSchemes = require('./sku-schemes');
      const configured = await skuSchemes.configureBusinessSchemes(
        db,
        {
          branchId: String(branch._id),
          licenseId: String(licenseId),
        },
        {
          defaultTemplate: typeof body.skuSchemeDefault === 'string' ? body.skuSchemeDefault : '',
          overrides,
        }
      );
      // Choosing scheme-owned codes in setup is the branch consent to generate them.
      const identifiers = require('./internal-identifiers').normalizeSetting(
        branch.inventory_internal_identifiers
      );
      identifiers.enabled = true;
      identifiers.generate_sku = true;
      identifiers.generate_barcode = true;
      await this.repository.updateBranch(branch._id, licenseId, {
        inventory_internal_identifiers: identifiers,
      });
      result.skuSchemes = {
        defaultTemplate: configured.defaultScheme.template,
        overrides: configured.overrides.length,
      };
    } catch (error) {
      return {
        status: false,
        code: 'sku-scheme-setup-failed',
        message:
          'The SKU schemes could not be saved: ' +
          String(error.message || '').replace(/\.?\s*$/, '.') +
          ' Nothing else was lost - submit the wizard again to finish setup.',
        data: { catalog: seed, resumed: resume },
      };
    }

    result.catalog = {
      applied: seed.applied,
      categories: seed.categories.created,
      itemTypes: seed.itemTypes.created,
      variants: seed.variants.created,
      catalog_version: seed.catalog_version,
    };

    if (body.printDesign && typeof body.printDesign === 'object') {
      const design = {};
      if (body.printDesign.paper === 'thermal') design.print_type = 'standard';
      if (body.printDesign.paper === 'a4') design.print_type = 'a4';
      if (typeof body.printDesign.header === 'string' && body.printDesign.header.trim()) {
        design.header_print = body.printDesign.header.trim().slice(0, 500);
      }
      if (typeof body.printDesign.footer === 'string' && body.printDesign.footer.trim()) {
        design.footer_print = body.printDesign.footer.trim().slice(0, 500);
      }
      if (Object.keys(design).length) {
        await this.repository.updateBranch(branch._id, licenseId, design);
        result.printDesign = design;
      }
    }

    const rawGstin = body.shop && typeof body.shop.gstin === 'string' ? body.shop.gstin : '';
    const cleanedGstin = rawGstin.toUpperCase().replace(/[^0-9A-Z]/g, '');
    if (cleanedGstin) {
      const gstin = require('./einvoice/gstin');
      if (gstin.isWellFormed(cleanedGstin)) {
        await this.repository.updateBranch(branch._id, licenseId, {
          branch_gstin_number: cleanedGstin,
        });
        result.gstin = cleanedGstin;
      } else {
        result.gstin = null;
        result.gstinNote =
          'The GSTIN entered did not look like a 15-character Indian GSTIN, so it was not saved. ' +
          'Setup is unaffected - you can enter it later in branch settings.';
      }
    }

    // The ledger stores the result without one-time recovery codes.
    const ledgerRecord = {
      username: result.username,
      shop: result.shop,
      license: String(licenseId),
      result: { ...result, recoveryCodes: null },
    };
    const recorded = await this.repository.recordSetupSubmission(setupId, ledgerRecord);
    if (!recorded.inserted) {
      const winner = await this.repository.findSetupSubmission(setupId).catch(() => null);
      if (winner) {
        await this.repository.clearPendingSetupSubmissions().catch(() => {});
        return {
          status: true,
          replayed: true,
          message: 'This setup was already completed.',
          data: {
            ...winner.result,
            recoveryCodes: null,
            recoveryNote:
              'Recovery codes were shown once when setup first completed and are not shown again.',
          },
        };
      }
      return {
        status: false,
        message:
          'Setup finished, but its completion could not be recorded. Submit the wizard again.',
        data: null,
      };
    }
    await this.repository.clearPendingSetupSubmissions().catch(() => {});

    return {
      status: true,
      message: 'Your shop is ready.',
      data: result,
    };
  }
}

module.exports = InstallWizardService;
