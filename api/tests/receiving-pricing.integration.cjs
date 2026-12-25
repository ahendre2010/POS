'use strict';
/*
 * The server half of variant-aware receiving with margin pricing
 * (retail-onboarding design §4), against a real in-memory MongoDB.
 *
 * What is pinned here:
 *
 *   - the MRP cap is enforced in the item write path itself (upsertItem),
 *     on create and on edits that move a price - because invariant 4 of the
 *     design is "selling never exceeds MRP everywhere prices are written,
 *     not only in receiving";
 *   - applyReceivingPrice writes through the same guards and leaves a
 *     price_history row with process 'Receiving';
 *   - the receiving save validates price_updates BEFORE writing anything -
 *     a violating row refuses the WHOLE save, receiving included;
 *   - rows the operator never touched are never written.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { ObjectId } = require('mongodb');

let mongo, db, BaseModel, items, context, receivingPricing;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('receiving_pricing');
  await mongoose.connect(process.env.MONGODB_URI);
  db = mongoose.connection.db;
  BaseModel = require('../src/models/base.model');
  BaseModel.getDb = async () => db;
  BaseModel.database = db;
  context = {
    branchId: String(new ObjectId()),
    licenseId: String(new ObjectId()),
    userId: String(new ObjectId()),
    userName: 'Pricing test',
  };
  BaseModel.currentBranch = new ObjectId(context.branchId);
  BaseModel.license = new ObjectId(context.licenseId);
  BaseModel.loggedUser = new ObjectId(context.userId);
  BaseModel.loggedUserName = context.userName;
  await db.collection('branches').insertOne({
    _id: new ObjectId(context.branchId),
    license: new ObjectId(context.licenseId),
    branch_name: 'Pricing fixture',
    stock_management: false,
  });
  items = new (require('../src/repositories/item.repository'))();
  items.checkPlan = async () => 100;
  receivingPricing = require('../src/services/receiving-pricing');
});

after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function seedItem(overrides = {}) {
  const id = new ObjectId();
  await db.collection('items').insertOne({
    _id: id,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    branch_access: [{ branch_id: new ObjectId(context.branchId), branch_name: 'Pricing fixture' }],
    name: overrides.name || 'Fixture item ' + id.toString().slice(-4),
    unit: 'Pc',
    selling_price: 100,
    mrp_price: 120,
    company_price: 60,
    available_quantity: 0,
    track_inventory: false,
    item_status: 'regular',
    del_status: 0,
    ...overrides,
  });
  return id;
}

test('creating an item priced above its MRP is refused at the write', async () => {
  const result = await items.upsertItem(
    { name: 'Overpriced create', itemid: 'OPC-1', selling_price: 150, mrp_price: 120, company_price: 60, unit: 'Pc' },
    '',
    { ...context, loggedUserId: context.userId, loggedUserName: context.userName }
  );
  assert.equal(result.status, false);
  assert.match(result.message, /above the MRP/);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'OPC-1' }), 0,
    'nothing is written');
});

test('creating within the MRP - or with no MRP at all - is unaffected', async () => {
  const ok = await items.upsertItem(
    { name: 'Honest create', itemid: 'HC-1', selling_price: 110, mrp_price: 120, company_price: 60, unit: 'Pc' },
    '',
    { ...context, loggedUserId: context.userId, loggedUserName: context.userName }
  );
  assert.equal(ok.status, true, JSON.stringify(ok));
  const noMrp = await items.upsertItem(
    { name: 'Unpriced create', itemid: 'UC-1', selling_price: 999, company_price: 60, unit: 'Pc' },
    '',
    { ...context, loggedUserId: context.userId, loggedUserName: context.userName }
  );
  assert.equal(noMrp.status, true, 'an item with no MRP is unconfigured, not violating');
});

test('an edit that newly pushes the selling price above the MRP is refused', async () => {
  const id = await seedItem({ itemid: 'EDIT-1', name: 'Edit fixture' });
  const result = await items.upsertItem(
    { name: 'Edit fixture', itemid: 'EDIT-1', selling_price: 130, mrp_price: 120, company_price: 60, unit: 'Pc' },
    String(id),
    { ...context, loggedUserId: context.userId, loggedUserName: context.userName }
  );
  assert.equal(result.status, false);
  assert.match(result.message, /above the MRP/);
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.selling_price, 100, 'the price never moved');
});

test('an edit that raises the MRP alongside is judged on the merged result', async () => {
  const id = await seedItem({ itemid: 'EDIT-2', name: 'Merged fixture' });
  const result = await items.upsertItem(
    { name: 'Merged fixture', itemid: 'EDIT-2', selling_price: 130, mrp_price: 140, company_price: 60, unit: 'Pc' },
    String(id),
    { ...context, loggedUserId: context.userId, loggedUserName: context.userName }
  );
  assert.equal(result.status, true, JSON.stringify(result));
});

test('a historically violating item can still be edited in every other respect', async () => {
  /* Legacy data exists: enforcement must not freeze the whole catalog. */
  const id = await seedItem({ itemid: 'EDIT-3', name: 'Legacy fixture', selling_price: 130, mrp_price: 120 });
  const result = await items.upsertItem(
    { name: 'Legacy fixture renamed', itemid: 'EDIT-3', selling_price: 130, mrp_price: 120, company_price: 60, unit: 'Pc' },
    String(id),
    { ...context, loggedUserId: context.userId, loggedUserName: context.userName }
  );
  assert.equal(result.status, true, JSON.stringify(result));
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.name, 'Legacy fixture renamed');
});

test('applyReceivingPrice writes the decided price and its history', async () => {
  const id = await seedItem({ itemid: 'ARP-1', name: 'Receiving priced' });
  const result = await items.applyReceivingPrice(
    String(id),
    { selling_price: 115, mrp_price: 118 },
    { licenseId: context.licenseId, userName: context.userName, userId: context.userId }
  );
  assert.equal(result.status, true, JSON.stringify(result));
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.selling_price, 115);
  assert.equal(stored.mrp_price, 118);
  const history = await db.collection('price_history').find({ item_id: id }).toArray();
  assert.equal(history.length, 2, 'one row per moved field');
  assert.ok(history.every((h) => h.process === 'Receiving'), 'the history reads where the decision was made');
});

test('applyReceivingPrice refuses a price above the MRP - the cap cannot be bypassed', async () => {
  const id = await seedItem({ itemid: 'ARP-2', name: 'Cap fixture' });
  const result = await items.applyReceivingPrice(
    String(id),
    { selling_price: 130 },
    { licenseId: context.licenseId, userName: context.userName, userId: context.userId }
  );
  assert.equal(result.status, false);
  assert.equal(result.rule, 'exceeds_mrp');
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.selling_price, 100, 'refused, never clamped');
});

test('applyReceivingPrice reports an active selling-price hold without writing', async () => {
  const id = await seedItem({
    itemid: 'HOLD-1',
    selling_price: 100,
    selling_price_hold_until: new Date(Date.now() + 60000),
  });
  const held = await items.applyReceivingPrice(String(id), { selling_price: 110 }, {
    branchId: context.branchId,
    licenseId: context.licenseId,
    userName: context.userName,
    userId: context.userId,
  });
  assert.equal(held.status, false);
  assert.equal(held.held, true);
  assert.match(held.message, /kept for a set period/);
  const after = await db.collection('items').findOne({ _id: id });
  assert.equal(after.selling_price, 100, 'a held price is not overwritten');

  const unchanged = await items.applyReceivingPrice(String(id), { selling_price: 100 }, {
    branchId: context.branchId,
    licenseId: context.licenseId,
    userName: context.userName,
    userId: context.userId,
  });
  assert.equal(unchanged.status, true, 'reapplying the same price remains an idempotent no-op');
  assert.equal(unchanged.changed, false);
});

test('the atomic price-write filter keeps branch, deletion and hold predicates together', async () => {
  const id = new ObjectId();
  const item = {
    _id: id,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    branch_access: [{ branch_id: new ObjectId(context.branchId) }],
    name: 'Atomic filter fixture',
    selling_price: 100,
    mrp_price: 120,
    del_status: 0,
  };
  let captured = null;
  const ItemRepository = require('../src/repositories/item.repository');
  const repository = new ItemRepository();
  repository.getCollection = async () => ({
    findOne: async () => item,
    updateOne: async (filter) => {
      captured = filter;
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  repository.logItemChanges = async () => 0;

  const result = await repository.applyReceivingPrice(String(id), { selling_price: 110 }, {
    branchId: context.branchId,
    licenseId: context.licenseId,
    userName: context.userName,
    userId: context.userId,
  });
  assert.equal(result.status, true);
  assert.ok(captured.$or, 'branch scope survives in the atomic write filter');
  assert.ok(captured.del_status, 'the write re-checks that the item is not deleted');
  assert.ok(captured.$and && captured.$and[0].$or, 'the price-hold predicate is combined, not overwritten');
  assert.equal(captured.license.toString(), context.licenseId);
});

test('receiving validation blocks the whole save on a cap violation, naming the item', async () => {
  const id = await seedItem({ itemid: 'VAL-1', name: 'Validation fixture' });
  const itemsCollection = db.collection('items');
  const bad = await receivingPricing.validate(
    [{ item_id: String(id), selling_price: 500 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(bad.error, true);
  assert.equal(bad.rule, 'exceeds_mrp');
  assert.match(bad.message, /Validation fixture/);
  const good = await receivingPricing.validate(
    [{ item_id: String(id), selling_price: 119, mrp_price: 120 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.ifError(good.error);
  assert.equal(good.rows.length, 1);
});

test('validation rejects a row naming an item outside the shop', async () => {
  const itemsCollection = db.collection('items');
  const foreign = await receivingPricing.validate(
    [{ item_id: String(new ObjectId()), selling_price: 10 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(foreign.error, true);
  assert.match(foreign.message, /not in this shop/);
  const malformed = await receivingPricing.validate('not-a-list', {
    itemsCollection,
    license: new ObjectId(context.licenseId),
    branchId: context.branchId,
  });
  assert.equal(malformed.error, true);

  const undecided = await receivingPricing.validate(
    [{ item_id: String(await seedItem({ itemid: 'UNDECIDED-ROW' })) }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(undecided.error, true, 'a named row with no decided field is not silently dropped');
  assert.match(undecided.message, /decide a selling price or MRP/);

  const booleanPrice = await receivingPricing.validate(
    [{ item_id: String(await seedItem({ itemid: 'BOOLEAN-PRICE' })), selling_price: true }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(booleanPrice.error, true, 'JSON booleans never coerce into prices');

  const unscoped = await receivingPricing.validate(
    [{ item_id: String(new ObjectId()), selling_price: 10 }],
    { itemsCollection, branchId: context.branchId }
  );
  assert.equal(unscoped.error, true, 'missing tenant context fails closed');
  assert.match(unscoped.message, /License context is required/);
});

test('receipt-scoped validation allows variant siblings but rejects unrelated items', async () => {
  const itemsCollection = db.collection('items');
  const group = new ObjectId();
  const received = await seedItem({ itemid: 'FAMILY-IN', variant_group_id: group });
  const sibling = await seedItem({ itemid: 'FAMILY-SIBLING', variant_group_id: group });
  const unrelated = await seedItem({ itemid: 'UNRELATED-PRICE' });
  const foreignBranch = new ObjectId();
  const foreign = await seedItem({
    itemid: 'FAMILY-FOREIGN',
    variant_group_id: group,
    branch_id: foreignBranch,
    branch_access: [{ branch_id: foreignBranch, branch_name: 'Other branch' }],
  });
  const deleted = await seedItem({ itemid: 'FAMILY-DELETED', variant_group_id: group, del_status: 1 });
  const ctx = { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId };

  const familyRows = await items.getFamily(group, { licenseId: context.licenseId, branchId: context.branchId });
  const familyIds = familyRows.data.map((row) => row.id);
  assert.ok(familyIds.includes(String(received)));
  assert.ok(familyIds.includes(String(sibling)));
  assert.ok(!familyIds.includes(String(foreign)), 'the pricing family lookup stays inside the branch');
  assert.ok(!familyIds.includes(String(deleted)), 'the pricing family lookup omits deleted items');

  const family = await receivingPricing.validate(
    [{ item_id: String(sibling), selling_price: 110 }],
    { ...ctx, receiptItemIds: [String(received)] }
  );
  assert.ifError(family.error);
  assert.equal(family.rows.length, 1, 'a variant family member is part of the receiving pricing surface');

  const detached = await receivingPricing.validate(
    [{ item_id: String(unrelated), selling_price: 110 }],
    { ...ctx, receiptItemIds: [String(received)] }
  );
  assert.equal(detached.error, true, 'an unrelated catalog item cannot ride on a receiving save');
  assert.match(detached.message, /items on this receiving/);
});

test('legacy branch ownership is fail-closed and the write re-checks it', async () => {
  const itemsCollection = db.collection('items');
  const ownLegacy = await seedItem({ itemid: 'LEGACY-OWN', branch_access: [] });
  const own = await receivingPricing.validate(
    [{ item_id: String(ownLegacy), selling_price: 110 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.ifError(own.error);
  assert.equal(own.rows.length, 1, 'legacy branch_id ownership still passes');

  const foreignLegacy = await seedItem({
    itemid: 'LEGACY-FOREIGN',
    branch_id: new ObjectId(),
    branch_access: [],
    selling_price: 100,
  });
  const foreign = await receivingPricing.validate(
    [{ item_id: String(foreignLegacy), selling_price: 110 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(foreign.error, true, 'empty branch_access is not all-branch access');

  const revoked = await seedItem({
    itemid: 'LEGACY-REVOKED',
    branch_access: [{ branch_id: new ObjectId(), branch_name: 'Other branch' }],
  });
  const revokedCheck = await receivingPricing.validate(
    [{ item_id: String(revoked), selling_price: 110 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(revokedCheck.error, true, 'non-empty branch_access overrides the legacy home branch');

  const write = await items.applyReceivingPrice(
    String(foreignLegacy),
    { selling_price: 110 },
    { licenseId: context.licenseId, branchId: context.branchId, userName: context.userName, userId: context.userId }
  );
  assert.equal(write.status, false);
  const stored = await db.collection('items').findOne({ _id: foreignLegacy });
  assert.equal(stored.selling_price, 100, 'the write predicate is fail-closed too');
});

test('validation refuses deleted, duplicate, and over-limit pricing rows', async () => {
  const itemsCollection = db.collection('items');
  const deleted = await seedItem({ itemid: 'DELETED-PRICE', del_status: 1 });
  const deletedCheck = await receivingPricing.validate(
    [{ item_id: String(deleted), selling_price: 110 }],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(deletedCheck.error, true);

  const id = await seedItem({ itemid: 'DUP-PRICE' });
  const duplicate = await receivingPricing.validate(
    [
      { item_id: String(id), selling_price: 110 },
      { item_id: String(id), selling_price: 111 },
    ],
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(duplicate.error, true);
  assert.match(duplicate.message, /more than once/);

  const tooMany = await receivingPricing.validate(
    Array.from({ length: receivingPricing.MAX_ROWS + 1 }, () => ({ item_id: String(new ObjectId()), selling_price: 10 })),
    { itemsCollection, license: new ObjectId(context.licenseId), branchId: context.branchId }
  );
  assert.equal(tooMany.error, true);
  assert.match(tooMany.message, /cannot exceed 500 rows/);
});

test('route validation rejects malformed pricing rows before the controller', async () => {
  const { validationResult } = require('express-validator');
  const { validateReceivingPricing } = require('../src/middleware/receiving-pricing.validation');
  async function errorsFor(priceUpdates) {
    const req = { body: { price_updates: priceUpdates } };
    for (const middleware of validateReceivingPricing) {
      await new Promise((resolve, reject) => middleware(req, {}, (err) => (err ? reject(err) : resolve())));
    }
    return validationResult(req).array();
  }
  const id = String(new ObjectId());

  assert.deepEqual(await errorsFor(undefined), []);
  assert.deepEqual(await errorsFor([{ item_id: id, selling_price: 110 }]), []);
  assert.equal((await errorsFor([{ item_id: id, selling_price: '', mrp_price: 120 }])).length, 0,
    'a blank undecided field is omitted, not zero');
  assert.ok((await errorsFor([{ item_id: id, selling_price: '', mrp_price: null }])).length > 0,
    'a row whose fields are all blank decides nothing');
  assert.ok((await errorsFor([{ item_id: id }])).length > 0, 'a row must decide a field');
  assert.ok((await errorsFor([{ item_id: id, selling_price: true }])).length > 0, 'booleans are not prices');
  assert.ok((await errorsFor([{ item_id: id, selling_price: -1 }])).length > 0);
  assert.ok((await errorsFor([{ item_id: id, selling_price: 10 }, { item_id: id, mrp_price: 20 }])).length > 0,
    'duplicates stop at the route boundary');
  assert.ok((await errorsFor(Array.from({ length: 501 }, () => ({ item_id: String(new ObjectId()), selling_price: 10 })))).length > 0,
    'oversized payloads stop at the route boundary');
});

test('receiving pricing settings persist blanks and reject invalid values', async () => {
  const SettingModel = require('../src/models/setting.model');
  const settings = new SettingModel();
  settings.setContext({
    branchId: context.branchId,
    licenseId: context.licenseId,
    user: { _id: new ObjectId(context.userId), usertype: 'Super Admin' },
  });

  const saved = await settings.updateCommonSettings({ receiving_default_margin: '42.5', receiving_margin_mode: 'markup' });
  assert.equal(saved.status, true, JSON.stringify(saved));
  let branch = await db.collection('branches').findOne({ _id: new ObjectId(context.branchId) });
  assert.equal(branch.receiving_default_margin, 42.5);
  assert.equal(branch.receiving_margin_mode, 'markup');
  assert.ok(branch.updated_date instanceof Date, 'the branch sync watermark moves');

  const blank = await settings.updateCommonSettings({ receiving_default_margin: '' });
  assert.equal(blank.status, true, JSON.stringify(blank));
  branch = await db.collection('branches').findOne({ _id: new ObjectId(context.branchId) });
  assert.equal(branch.receiving_default_margin, '');
  assert.equal(branch.receiving_margin_mode, 'markup', 'an omitted mode survives the partial save');

  const invalid = await settings.updateCommonSettings({ receiving_default_margin: 'abc' });
  assert.equal(invalid.status, false);
  assert.match(invalid.message, /0 to 999/);
  branch = await db.collection('branches').findOne({ _id: new ObjectId(context.branchId) });
  assert.equal(branch.receiving_default_margin, '', 'an invalid write changes nothing');

  assert.equal(branch.receiving_price_rounding_step, undefined,
    'existing branch documents need no rounding migration or backfill');

  const rounded = await settings.updateCommonSettings({ receiving_price_rounding_step: '2.50' });
  assert.equal(rounded.status, true, JSON.stringify(rounded));
  branch = await db.collection('branches').findOne({ _id: new ObjectId(context.branchId) });
  assert.equal(branch.receiving_price_rounding_step, 2.5);

  const blankRounding = await settings.updateCommonSettings({ receiving_price_rounding_step: '' });
  assert.equal(blankRounding.status, true, JSON.stringify(blankRounding));
  branch = await db.collection('branches').findOne({ _id: new ObjectId(context.branchId) });
  assert.equal(branch.receiving_price_rounding_step, '', 'blank restores the currency-default step');

  for (const bad of ['0', '0.001', '1.005', '1000000', 'abc', true, [1]]) {
    const rejected = await settings.updateCommonSettings({ receiving_price_rounding_step: bad });
    assert.equal(rejected.status, false, bad);
    assert.match(rejected.message, /cent-precision/);
    branch = await db.collection('branches').findOne({ _id: new ObjectId(context.branchId) });
    assert.equal(branch.receiving_price_rounding_step, '', 'invalid rounding write changes nothing: ' + bad);
  }
});

test('the receiving save refuses a violating price update before writing anything', async () => {
  const id = await seedItem({ itemid: 'E2E-1', name: 'End to end fixture', track_inventory: false });
  const Receiving = require('../src/models/receiving.model');
  const supplierId = new ObjectId();
  const countBefore = await db.collection('receivings').countDocuments();
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(supplierId),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      items: [
        { item_id: String(id), item_name: 'End to end fixture', item_quantity: '5', item_price: '60', item_unit: 'Pc', item_tax: 0 },
      ],
      price_updates: [{ item_id: String(id), selling_price: 500 }],
    },
    ''
  );
  assert.equal(result.status, false);
  assert.match(result.message, /above the MRP/);
  assert.equal(await db.collection('receivings').countDocuments(), countBefore,
    'the receiving itself is not written either - the two never disagree');
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.selling_price, 100, 'and the price never moved');
});

test('an edited receiving keeps the legacy modified-count response shape', async () => {
  const id = await seedItem({ itemid: 'E2E-EDIT-PRICE', name: 'Edit price fixture', track_inventory: false });
  const Receiving = require('../src/models/receiving.model');
  const supplierId = new ObjectId();
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(supplierId),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Open',
    items: [
      { item_id: String(id), item_name: 'Edit price fixture', item_quantity: '2', item_price: '60', item_unit: 'Pc', item_tax: 0 },
    ],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));

  const edited = await Receiving.receivingInsertUpdate(
    { ...payload, price_updates: [{ item_id: String(id), selling_price: 112 }] },
    created.data.receiving_id
  );
  assert.equal(edited.status, true, JSON.stringify(edited));
  assert.equal(typeof edited.data, 'number', 'the pre-existing update response contract is preserved');
  assert.equal(edited.price_results.length, 1);
  assert.equal(edited.price_results[0].applied, true);
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.selling_price, 112);
});

test('the browser receiving datetime is stored in shop time, not server time', async () => {
  const id = await seedItem({ itemid: 'E2E-DATE', name: 'Dated fixture', track_inventory: false });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: '2026/12/21 09:30 PM',
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      items: [
        { item_id: String(id), item_name: 'Dated fixture', item_quantity: '1', item_price: '60', item_unit: 'Pc', item_tax: 0 },
      ],
    },
    ''
  );
  assert.equal(result.status, true, JSON.stringify(result));
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(result.data.receiving_id) });
  assert.equal(stored.date.toISOString(), '2026-12-21T16:00:00.000Z',
    '9:30pm in Asia/Kolkata is 16:00 UTC - not 3am the next day in the shop');
  const readBack = await Receiving.getReceivingOrder(result.data.receiving_id);
  assert.equal(readBack.data.date, '12/21/2026 09:30 pm',
    'the detail API hands the browser the same shop-local wall time it saved');
});

test('a malformed receiving date refuses the write', async () => {
  const id = await seedItem({ itemid: 'E2E-BAD-DATE', name: 'Bad date fixture', track_inventory: false });
  const Receiving = require('../src/models/receiving.model');
  const countBefore = await db.collection('receivings').countDocuments();
  const result = await Receiving.receivingInsertUpdate(
    {
      date: 'next Tuesday evening',
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      items: [
        { item_id: String(id), item_name: 'Bad date fixture', item_quantity: '1', item_price: '60', item_unit: 'Pc', item_tax: 0 },
      ],
    },
    ''
  );
  assert.equal(result.status, false);
  assert.match(result.message, /valid receiving date/);
  assert.equal(await db.collection('receivings').countDocuments(), countBefore);
});

test('marking a receiving received preserves its stored date through the display-shaped payload', async () => {
  const id = await seedItem({ itemid: 'E2E-MARK-DATE', name: 'Mark received fixture', track_inventory: false });
  const Receiving = require('../src/models/receiving.model');
  const created = await Receiving.receivingInsertUpdate(
    {
      date: '2026/12/21 09:30 PM',
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      items: [
        { item_id: String(id), item_name: 'Mark received fixture', item_quantity: '1', item_price: '60', item_unit: 'Pc', item_tax: 0 },
      ],
    },
    ''
  );
  assert.equal(created.status, true, JSON.stringify(created));
  const before = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(before.receiving_status, 'Open');

  const controller = require('../src/controllers/receivings.controller');
  const res = {
    statusCode: null,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
  await controller.receivedReceiving(
    {
      body: { id: created.data.receiving_id },
      user: {
        usertype: 'super_admin',
        license: new ObjectId(context.licenseId),
        _id: new ObjectId(context.userId),
        name: context.userName,
      },
      session: { selectedBranchId: new ObjectId(context.branchId) },
      tenantContext: { branchId: context.branchId, licenseId: context.licenseId },
    },
    res
  );

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.type, 'success');
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.receiving_status, 'Received');
  assert.equal(stored.date.toISOString(), before.date.toISOString(),
    'the status transition must not round-trip the display-formatted date');
});

test('a clean save applies only the reviewed rows through the item path', async () => {
  const id = await seedItem({ itemid: 'E2E-2', name: 'Reviewed fixture', track_inventory: false });
  const other = await seedItem({ itemid: 'E2E-3', name: 'Untouched fixture', track_inventory: false });
  const Receiving = require('../src/models/receiving.model');
  const supplierId = new ObjectId();
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(supplierId),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      items: [
        { item_id: String(id), item_name: 'Reviewed fixture', item_quantity: '5', item_price: '60', item_unit: 'Pc', item_tax: 0 },
      ],
      price_updates: [{ item_id: String(id), selling_price: 110 }],
    },
    ''
  );
  assert.equal(result.status, true, JSON.stringify(result));
  const stored = await db.collection('items').findOne({ _id: id });
  assert.equal(stored.selling_price, 110, 'the reviewed row wrote');
  const untouched = await db.collection('items').findOne({ _id: other });
  assert.equal(untouched.selling_price, 100, 'silence is not consent - untouched rows keep their prices');
  const history = await db.collection('price_history').find({ item_id: id, process: 'Receiving' }).toArray();
  assert.equal(history.length, 1);
  assert.equal(history[0].new_value, 110);
});
