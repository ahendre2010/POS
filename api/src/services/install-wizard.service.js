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

    /* Refuse over a FINISHED shop - and only a finished one. The trap this
       replaces: the install commits its user accounts first and the catalog
       seed afterwards, so a seed failure left users behind with no ledger
       entry, and every retry met "setup is already complete" - a shop that
       was installed but uncatalogued and a wizard refusing forever. The
       ledger is the completion marker: accounts WITHOUT a completed
       submission are a half-finished install, and the wizard resumes it
       below instead of refusing. Accounts WITH one are a finished shop and
       the wizard is done. */
    const users = await this.repository.countUsers().catch(() => 0);
    let resume = false;
    if (users > 0) {
      const completed = await this.repository.hasCompletedSetup().catch(() => true);
      if (completed) {
        return {
          status: false,
          code: 'setup-complete',
          message: 'Setup is already complete on this server. Sign in instead.',
          data: null,
        };
      }
      resume = true;
    }

    let licenseId;
    let branch;
    let result;

    if (resume) {
      /* Recovery: the accounts and the branch already exist - they are the
         interrupted install's own - so nothing here creates them again. The
         submit's register_license is a fresh random id that matches nothing;
         the branch on disk carries the real one. */
      branch = await this.repository.findFirstBranch().catch(() => null);
      if (!branch) {
        return {
          status: false,
          message:
            'User accounts exist but the shop branch is missing; setup cannot resume. ' +
            'Restore a backup or reinstall.',
          data: null,
        };
      }
      licenseId = branch.license;
      result = {
        username: String(body.register_username || '').trim(),
        shop: String(branch.branch_name || body.register_companyname || '').trim(),
        catalog: null,
        printDesign: null,
        /* Recovery codes were the interrupted install's secret, shown (or
           lost) at its first attempt. A resume cannot mint them again - the
           account already exists - so it says nothing about them rather
           than handing out empty ones. */
        recoveryCodes: null,
        recoveryAccount: null,
        resumed: true,
      };
    } else {
      /* 1. The install itself - the same machinery /install/add uses, with
            the same key/secret protection on the route and the same
            validation. */
      const install = await this.installer.processInstallation(body);
      if (!install.status) {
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
        /* The install said success but the branch is not there - say so plainly
           rather than seeding into the void. */
        return {
          status: false,
          message:
            'The shop was created but its branch could not be read back; setup is incomplete.',
          data: null,
        };
      }
    }

    /* 2. The business-catalog seed. Same one entry point as the settings
          re-seed: business-catalog.applyCatalog, idempotent by name.

          HONEST FAILURE. This used to write the seed's error into
          result.catalog and then carry on to 'Your shop is ready' - a shop
          with no catalog told it was finished, and (worse) the ledger entry
          written below then locked the wizard out of ever completing it.
          A failed seed is a failed setup: say so, write nothing to the
          ledger, and let the operator retry. The retry lands in the resume
          path above, because the accounts exist but no completed submission
          does, and applyCatalog is idempotent by name so the partial seed is
          completed rather than duplicated. */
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
    /* 2b. SKU ownership is business-level: write the one default the wizard
          shows, plus only the explicit subcategory exceptions the operator
          added. Enabling generation is part of the same consent flow -
          without it the schemes exist but no item ever receives a generated
          identifier from them. Barcode generation is enabled with it: a shop
          that chose scheme-owned internal identifiers expects the whole
          chain - SKU AND barcode - to be printable, and an item without a
          barcode cannot print a label, exactly the dead-end this consent
          exists to prevent. The settings page can still switch either
          half off deliberately. */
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

    /* 3b. The GSTIN. Optional in the wizard and never blocking: what
           normalises into the Indian GSTIN shape is stored on the branch's
           existing branch_gstin_number field - the same field branch
           settings edits and the invoice/receipt printing already reads, so
           nothing else needs wiring - and anything else is dropped with a
           note in the result rather than failing the whole submit over an
           optional tax field. Runs on the resume path too: a retried submit
           carries the same payload, and the branch write is a plain $set,
           as idempotent as the rest of the resume. */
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
