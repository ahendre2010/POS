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
