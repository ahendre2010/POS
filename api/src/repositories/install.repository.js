// src/repositories/install.repository.js
const BaseModel = require('../models/base.model');
require('mongodb');
const { CLEANUP_COLLECTIONS } = require('../constants/install.constants');

/**
 * Install Repository
 * Handles all database operations for installation
 * Separates data access logic from business logic
 */
class InstallRepository extends BaseModel {
  constructor() {
    super('branches');
  }

  /**
   * How many branches this database already holds.
   *
   * The one question that separates "install a new shop" from "destroy an
   * existing one". Every installed shop has a branch and no empty database
   * does, so a non-zero answer means somebody's shop is on the other end of
   * the call.
   *
   * Asked by processInstallation before it writes anything. On 28 August 2026
   * a live customer's five branches, 265 products and 87 sales were replaced
   * because nothing asked it.
   *
   * @returns {Promise<number>}
   */
  async countExistingBranches() {
    const branches = await this.getCollection('branches');
    return branches.countDocuments({});
  }

  /**
   * How many user accounts this database holds.
   *
   * The first-run wizard's one question: zero means the shop has never been
   * set up and setup.html may run; anything more means setup is finished and
   * every setup endpoint refuses. Deliberately separate from
   * countExistingBranches: a cloud-provisioned shop can have a branch before
   * its first user signs in, but the wizard is about accounts.
   *
   * @returns {Promise<number>}
   */
  async countUsers() {
    const users = await this.getCollection('users');
    return users.countDocuments({});
  }

  /**
   * The first branch of a license, for the wizard's post-install steps
   * (catalog seeding and print design need the branch the install just made).
   */
  async findBranchByLicense(licenseId) {
    const branches = await this.getCollection('branches');
    return branches.findOne({ license: licenseId });
  }

  /**
   * Idempotency ledger for the first-run wizard.
   *
   * A wizard submit carries a client-generated setup_id; the finished result
   * is recorded here under it. A repeated submit - double-click, retry after
   * a dropped connection, browser refresh on the finish step - finds the
   * record and returns the original result instead of installing twice.
   */
  async findSetupSubmission(setupId) {
    const col = await this.getCollection('setup_submissions');
    return col.findOne({ setup_id: String(setupId) });
  }

  /**
   * The atomic install lock.
   *
   * Install is a once-ever operation for a database, but the check that
   * guards it - count the branches, then write - is two separate reads and
   * a long write in between. Two submits arriving together (a double-clicked
   * wizard, or the wizard racing a provisioner's /install/add) both read
   * "empty" and both installed. The lock is a single document in
   * `install_state` whose _id is a constant; MongoDB's unique _id index
   * makes the insert itself atomic, so exactly one racer ever acquires it.
   *
   * Acquired before processInstallation writes anything and released when
   * it ends - the permanent protection of an installed shop is the branch
   * guard, not this document. The lease is for the crash in between: a
   * process that dies mid-install never releases, and without an expiry
   * the debris would lock the empty database out of installing forever.
   * An install takes minutes at most, so a holder older than the lease is
   * debris and is replaced - atomically, by deleting only the exact
   * document that was read, so two racers cannot both reclaim it.
   *
   * @returns {Promise<{acquired: boolean}>}
   */
  async acquireInstallLock(ttlMs = 15 * 60 * 1000) {
    const col = await this.getCollection('install_state');
    try {
      await col.insertOne({ _id: 'install-lock', acquired_at: new Date() });
      return { acquired: true };
    } catch (error) {
      if (!error || error.code !== 11000) throw error;
      const existing = await col.findOne({ _id: 'install-lock' });
      if (!existing) return { acquired: false };
      const age = Date.now() - new Date(existing.acquired_at).getTime();
      if (!(age > ttlMs)) return { acquired: false };
      /* Stale: a crashed installer's debris. Reclaim it - but only the exact
         document read, so a live racer that beat us to the reclaim keeps it. */
      await col.deleteOne({ _id: 'install-lock', acquired_at: existing.acquired_at });
      try {
        await col.insertOne({ _id: 'install-lock', acquired_at: new Date() });
        return { acquired: true };
      } catch (retry) {
        if (retry && retry.code === 11000) return { acquired: false };
        throw retry;
      }
    }
  }

  async releaseInstallLock() {
    const col = await this.getCollection('install_state');
    await col.deleteOne({ _id: 'install-lock' });
  }

  /**
   * Any completed wizard submission - the ledger's answer to "did setup
   * ever finish here?". The first-run wizard's recovery path keys on this:
   * user accounts without a completed submission are a half-finished
   * install the wizard must be allowed to resume, not a finished shop it
   * must refuse.
   */
  async hasCompletedSetup() {
    const col = await this.getCollection('setup_submissions');
    const doc = await col.findOne({}, { projection: { _id: 1 } });
    return Boolean(doc);
  }

  /**
   * The first branch in the database, whatever license it carries. The
   * wizard's resume path needs the branch the interrupted install created;
   * the submit's own register_license is a fresh random id that matches
   * nothing.
   */
  async findFirstBranch() {
    const branches = await this.getCollection('branches');
    return branches.findOne({});
  }

  async recordSetupSubmission(setupId, record) {
    const col = await this.getCollection('setup_submissions');
    await col.createIndex({ setup_id: 1 }, { unique: true });
    try {
      await col.insertOne({ setup_id: String(setupId), created_date: new Date(), ...record });
      return { inserted: true };
    } catch (error) {
      if (error && error.code === 11000) return { inserted: false };
      throw error;
    }
  }

  /**
   * Check if user already exists by username, email, or license
   * @param {Object} params
   * @param {string} params.username
   * @param {string} params.email
   * @param {ObjectId} params.licenseId
   * @returns {Promise<Object|null>}
   */
  async findExistingUser({ username, email, licenseId }) {
    const userCollection = await this.getCollection('users');
    return await userCollection.findOne({
      $or: [{ username: username }, { email: email }, { license: licenseId }],
    });
  }

  /**
   * Insert a new user
   * @param {Object} userData - User data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertUser(userData) {
    const userCollection = await this.getCollection('users');
    const result = await userCollection.insertOne(userData);
    return result.insertedId;
  }

  /**
   * Update user with branch access and printing design
   * @param {ObjectId} userId
   * @param {ObjectId} licenseId
   * @param {Object} updateData
   */
  async updateUserBranchAccess(userId, licenseId, updateData) {
    const userCollection = await this.getCollection('users');
    await userCollection.updateOne({ _id: userId, license: licenseId }, { $set: updateData });
  }

  /**
   * Insert a new branch
   * @param {Object} branchData - Branch data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertBranch(branchData) {
    const branchCollection = await this.getCollection('branches');
    const result = await branchCollection.insertOne({
      ...branchData,
      payment_methods_initialized: true,
    });
    await require('../services/payment-methods').seed(await this.getCollection('payment_method'), {
      ...branchData,
      _id: result.insertedId,
    });
    return result.insertedId;
  }

  /**
   * Update branch with default values
   * @param {ObjectId} branchId
   * @param {ObjectId} licenseId
   * @param {Object} updateData
   */
  async updateBranch(branchId, licenseId, updateData) {
    const branchCollection = await this.getCollection('branches');
    await branchCollection.updateOne({ _id: branchId, license: licenseId }, { $set: updateData });
  }

  /**
   * Add email fields to branch
   * @param {ObjectId} branchId
   * @param {ObjectId} licenseId
   * @param {Object} emailData
   */
  async addBranchEmailFields(branchId, licenseId, emailData) {
    const branchCollection = await this.getCollection('branches');
    await branchCollection.updateOne(
      { _id: branchId, license: licenseId },
      { $push: { email_fields: emailData } }
    );
  }

  /**
   * The units a branch already has, so the demo seed joins the shop's own
   * master instead of duplicating it.
   * @param {ObjectId} branchId
   * @param {ObjectId} licenseId
   * @returns {Promise<Array>}
   */
  async findUnitsByBranch(branchId, licenseId) {
    const unitCollection = await this.getCollection('unit');
    return unitCollection
      .find({ branch_id: branchId, license: licenseId }, { projection: { _id: 1, value: 1 } })
      .toArray();
  }

  /**
   * Insert a tax record
   * @param {Object} taxData - Tax data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertTax(taxData) {
    const taxCollection = await this.getCollection('grouptax');
    const result = await taxCollection.insertOne(taxData);
    return result.insertedId;
  }

  /**
   * Insert a customer
   * @param {Object} customerData - Customer data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertCustomer(customerData) {
    const customerCollection = await this.getCollection('customers');
    const result = await customerCollection.insertOne(customerData);
    return result.insertedId;
  }

  /**
   * Insert a supplier
   * @param {Object} supplierData - Supplier data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertSupplier(supplierData) {
    const supplierCollection = await this.getCollection('suppliers');
    const result = await supplierCollection.insertOne(supplierData);
    return result.insertedId;
  }

  /**
   * Insert a unit
   * @param {Object} unitData - Unit data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertUnit(unitData) {
    const unitCollection = await this.getCollection('unit');
    const result = await unitCollection.insertOne(unitData);
    return result.insertedId;
  }

  /**
   * Insert multiple categories
   * @param {Array} categoriesData - Array of category objects
   * @returns {Promise<Array<ObjectId>>}
   */
  async insertCategories(categoriesData) {
    const categoryCollection = await this.getCollection('categories');
    console.log(`🗄️ Repository: Inserting ${categoriesData.length} categories into DB...`);
    /*
     * Upsert, never blind-insert. Categories carry a unique
     * (name, branch_id) index, and a RESEED meets survivors: the purge
     * keeps sold items and their categories, so the next pack's
     * "Paper & Office" collides with the old pack's, insertMany threw
     * E11000, and the whole demo install died half-done - the owner saw
     * "restored 30 products" and a list of 11. An existing category is
     * simply reused; only genuinely new ones are created.
     */
    const ids = [];
    for (const cat of categoriesData) {
      const found = await categoryCollection.findOneAndUpdate(
        { name: cat.name, branch_id: cat.branch_id },
        { $setOnInsert: cat },
        { upsert: true, returnDocument: 'after' }
      );
      const doc = found && (found.value || found);
      if (doc && doc._id) ids.push(doc._id);
    }
    return ids;
  }

  /**
   * Find categories by IDs
   * @param {Array<ObjectId>} categoryIds
   * @param {ObjectId} licenseId
   * @returns {Promise<Array>}
   */
  async findCategoriesByIds(categoryIds, licenseId) {
    const categoryCollection = await this.getCollection('categories');
    return await categoryCollection
      .find({
        _id: { $in: categoryIds },
        license: licenseId,
      })
      .toArray();
  }

  /**
   * Insert a single category
   * @param {Object} categoryData - Category data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertCategory(categoryData) {
    const categoryCollection = await this.getCollection('categories');
    const result = await categoryCollection.insertOne(categoryData);
    return result.insertedId;
  }

  /**
   * Insert multiple items
   * @param {Array} itemsData - Array of item objects
   * @returns {Promise<void>}
   */
  async insertItems(itemsData) {
    if (itemsData.length === 0) return;
    const itemCollection = await this.getCollection('items');
    console.log(`🗄️ Repository: Inserting ${itemsData.length} items into DB...`);
    const result = await itemCollection.insertMany(itemsData);
  }

  /**
   * Insert a single item
   * @param {Object} itemData - Item data to insert
   * @returns {Promise<ObjectId>}
   */
  async insertItem(itemData) {
    const itemCollection = await this.getCollection('items');
    const result = await itemCollection.insertOne(itemData);
    return result.insertedId;
  }

  /**
   * Cleanup all data by license ID
   * Removes all records from all collections that have the specified license
   * @param {ObjectId} licenseId
   * @returns {Promise<Object>}
   */
  async cleanupByLicense(licenseId) {
    const deletionResults = {};
    let totalDeleted = 0;

    for (const collectionName of CLEANUP_COLLECTIONS) {
      try {
        const collection = await this.getCollection(collectionName);
        const result = await collection.deleteMany({ license: licenseId });
        deletionResults[collectionName] = result.deletedCount;
        totalDeleted += result.deletedCount;
      } catch (error) {
        console.error(`Error deleting from ${collectionName}:`, error.message);
        deletionResults[collectionName] = `Error: ${error.message}`;
      }
    }

    return {
      totalDeleted,
      details: deletionResults,
    };
  }
}

module.exports = InstallRepository;
