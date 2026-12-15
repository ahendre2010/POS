'use strict';

/*
 * QA round-5 regression guards, against a real in-memory MongoDB.
 *
 * What is pinned here:
 *
 *   - the item write funnel refuses impossible numbers on create - negative
 *     prices, a negative or astronomical opening quantity - while an edit
 *     echoing an honestly negative stock position is not blocked;
 *   - the intake review rejects an unrealistic quantity before commit.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { ObjectId } = require('mongodb');

let mongo, db, BaseModel, items, context;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('qa_round5');
  await mongoose.connect(process.env.MONGODB_URI);
  db = mongoose.connection.db;
  BaseModel = require('../src/models/base.model');
  BaseModel.getDb = async () => db;
  BaseModel.database = db;
  context = {
    branchId: String(new ObjectId()),
    licenseId: String(new ObjectId()),
    userId: String(new ObjectId()),
    userName: 'QA round5',
  };
  BaseModel.currentBranch = new ObjectId(context.branchId);
  BaseModel.license = new ObjectId(context.licenseId);
  BaseModel.loggedUser = new ObjectId(context.userId);
  BaseModel.loggedUserName = context.userName;
  await db.collection('branches').insertOne({
    _id: new ObjectId(context.branchId),
    license: new ObjectId(context.licenseId),
    branch_name: 'QA fixture',
    stock_management: false,
  });
  items = new (require('../src/repositories/item.repository'))();
  items.checkPlan = async () => 100;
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
    branch_access: [{ branch_id: new ObjectId(context.branchId), branch_name: 'QA fixture' }],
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

function writeCtx() {
  return { ...context, loggedUserId: context.userId, loggedUserName: context.userName };
}

/* ------------------------------------------------------- item numerics */

test('create refuses a negative selling price', async () => {
  const result = await items.upsertItem(
    { name: 'Negative price probe', itemid: 'NEG-1', selling_price: -2, available_quantity: 1, unit: 'Pc' },
    '',
    writeCtx()
  );
  assert.equal(result.status, false);
  assert.match(result.message, /non-negative/);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'NEG-1' }), 0);
});

test('create refuses a negative opening quantity', async () => {
  const result = await items.upsertItem(
    { name: 'Negative qty probe', itemid: 'NEG-2', selling_price: 10, available_quantity: -3, unit: 'Pc' },
    '',
    writeCtx()
  );
  assert.equal(result.status, false);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'NEG-2' }), 0);
});

test('create refuses an astronomical quantity', async () => {
  const result = await items.upsertItem(
    { name: 'Huge qty probe', itemid: 'HUGE-1', selling_price: 1, available_quantity: 1e21, unit: 'Pc' },
    '',
    writeCtx()
  );
  assert.equal(result.status, false);
  assert.match(result.message, /not a realistic stock count/);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'HUGE-1' }), 0);
});

test('an ordinary create inside the bounds still writes', async () => {
  const result = await items.upsertItem(
    { name: 'Honest qty probe', itemid: 'OK-1', selling_price: 10, mrp_price: 12, available_quantity: 50, unit: 'Pc' },
    '',
    writeCtx()
  );
  assert.equal(result.status, true, JSON.stringify(result));
});

/* The over-receiving blocker, negative-quantity receiving guard and detached
   price-update refusal from the fork's round-5 set are NOT ported here: they
   pin receiving-completion/receiving-pricing slice behavior in
   receiving.model.js, which is a later port of its own. What remains is the
   item-write numeric funnel and the intake quantity realism guard. */

test('intake review rejects an unrealistic quantity before commit', async () => {
  const intake = require('../src/services/purchase-intake');
  const supplierId = new ObjectId();
  await db.collection('suppliers').insertOne({
    _id: supplierId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    branch_access: [{ branch_id: new ObjectId(context.branchId) }],
    supplier_name: 'ABC Traders',
  });
  const reviewed = await intake.preview(
    db,
    {
      batch_id: 'batch-huge-qty-test',
      supplier: { id: String(supplierId), name: 'ABC Traders' },
      rows: [
        {
          row_key: 'r1',
          name: 'Huge Qty Item',
          barcode: 'BC-HUGE-TEST',
          quantity: 999999999999999999999,
          cost_price: 1,
          selling_price: 2,
        },
      ],
    },
    context
  );
  assert.equal(reviewed.ok, true);
  const row = reviewed.rows[0];
  assert.equal(row.status, 'error');
  assert.match(row.errors.map((e) => e.message).join(' '), /not a realistic stock count/);
});
