'use strict';

/*
 * First-run setup wizard orchestration.
 *
 * One submit does the whole of a new shop: the install itself (through the
 * existing InstallService machinery - one user, one branch, defaults), the
 * business-catalog seed for the verticals the operator chose, and the
 * receipt print design on the branch. Three writes that belong together,
 * because a shop that exists without its catalog is a half-finished setup
 * the operator has to repair by hand.
 *
 * IDEMPOTENCY. The browser generates a setup_id when the wizard first opens
 * and carries it through every submit attempt. The finished result is
 * recorded in the `setup_submissions` collection under that id, and a repeat
 * submit - double-click, retry after a dropped connection, refresh on the
 * finish step - is answered from the ledger instead of installing twice.
 * Recovery codes are deliberately NOT in the ledger: they are shown once,
 * and a replay says so rather than handing them out a second time.
 *
 * REFUSAL. Once any user account exists, the wizard is finished by
 * definition and every submit is refused. Setup is first-run only; adding a
 * vertical to an existing shop is the settings re-seed path, not this one.
 */

const { ObjectId } = require('mongodb');
const InstallService = require('./install.service');
const InstallRepository = require('../repositories/install.repository');
const businessCatalog = require('./business-catalog');
const BaseModel = require('../models/base.model');

class InstallWizardService {
  constructor() {
    this.installer = new InstallService();
    this.repository = new InstallRepository();
  }

  /**
   * Count user accounts. The only question install/status answers, and the
   * wizard's refusal test.
   * @returns {Promise<number>}
   */
  async userCount() {
    return this.repository.countUsers();
  }

  /**
   * Run the wizard submit. Expects req.body already mapped onto the install
   * shape by mapWizardPayload, plus the wizard's own fields.
   *
   * @param {Object} body - setup_id, businessCategories[], printDesign, and
   *   the mapped register_* fields
   * @returns {Promise<Object>} { status, message, data }
   */
  async processWizard(body) {
    const setupId = String(body.setup_id || '').trim();

    /* Replay first, refusal second. A repeated setup_id is the SAME submit
       coming back - it gets its original result even though a user now
       exists (that user is the one it created). Only a NEW setup_id meets
       the users guard below, which is what stops a second shop. */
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

    /* Refuse over an existing shop. processInstallation has its own branch
       guard, but the wizard's contract is about ACCOUNTS and refuses with a
       different, plainer answer - and it must refuse before doing anything,
       not halfway in. */
    const users = await this.repository.countUsers().catch(() => 0);
    if (users > 0) {
      return {
        status: false,
        code: 'setup-complete',
        message: 'Setup is already complete on this server. Sign in instead.',
        data: null,
      };
    }

    /* 1. The install itself - the same machinery /install/add uses, with the
          same key/secret protection on the route and the same validation. */
    const install = await this.installer.processInstallation(body);
    if (!install.status) {
      return { status: false, message: install.message, data: install.data || null };
    }

    const licenseId = new ObjectId(String(body.register_license));
    const branch = await this.repository.findBranchByLicense(licenseId);
    const result = {
      username: String(body.register_username || '').trim(),
      shop: String(body.register_companyname || '').trim(),
      catalog: null,
      printDesign: null,
      recoveryCodes: install.data && install.data.recoveryCodes ? install.data.recoveryCodes : null,
      recoveryAccount:
        install.data && install.data.recoveryAccount ? install.data.recoveryAccount : null,
    };

    if (!branch) {
      /* The install said success but the branch is not there - say so plainly
         rather than seeding into the void. */
      return {
        status: false,
        message: 'The shop was created but its branch could not be read back; setup is incomplete.',
        data: null,
      };
    }

    /* 2. The business-catalog seed. Same one entry point as the settings
          re-seed: business-catalog.applyCatalog, idempotent by name. */
    const db = await BaseModel.getDb();
    const seed = await businessCatalog.applyCatalog(db, body.businessCategories, {
      branchId: String(branch._id),
      branchName: branch.branch_name || body.register_companyname || '',
      licenseId: String(licenseId),
      userName: body.register_username || 'setup',
    });
    result.catalog = seed.status
      ? {
          applied: seed.applied,
          categories: seed.categories.created,
          itemTypes: seed.itemTypes.created,
          variants: seed.variants.created,
          catalog_version: seed.catalog_version,
        }
      : { error: seed.message };

    /* 3. The print design. Paper width maps onto the branch print type the
          settings page edits (thermal is 'standard' there), header/footer are
          the receipt's own texts. Skippable: no printDesign, branch defaults. */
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

    /* 4. Record the submit so a repeat is a replay, not a second shop. The
          ledger keeps the operator-facing result WITHOUT the recovery codes:
          they are shown once, and a store of them in plaintext beside the
          shop would defeat the point of showing them once. A race between two
          first submits is lost by whichever insert comes second, and the loser
          reads the winner's record - one shop either way. */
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
    }

    return {
      status: true,
      message: 'Your shop is ready.',
      data: result,
    };
  }
}

module.exports = InstallWizardService;
