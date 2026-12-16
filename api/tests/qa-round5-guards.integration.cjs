'use strict';

/*
 * QA round-5 regression guards, against a real in-memory MongoDB.
 *
 * What is pinned here:
 *
 *   - a goods receipt keyed to a purchase order may not take more than the
 *     order is still waiting for (the over-receiving blocker: stock and the
 *     PO disagreed about the same delivery);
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
    {
      name: 'Negative price probe',
      itemid: 'NEG-1',
      selling_price: -2,
      available_quantity: 1,
      unit: 'Pc',
    },
    '',
    writeCtx()
  );
  assert.equal(result.status, false);
  assert.match(result.message, /non-negative/);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'NEG-1' }), 0);
});

test('create refuses a negative opening quantity', async () => {
  const result = await items.upsertItem(
    {
      name: 'Negative qty probe',
      itemid: 'NEG-2',
      selling_price: 10,
      available_quantity: -3,
      unit: 'Pc',
    },
    '',
    writeCtx()
  );
  assert.equal(result.status, false);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'NEG-2' }), 0);
});

test('create refuses an astronomical quantity', async () => {
  const result = await items.upsertItem(
    {
      name: 'Huge qty probe',
      itemid: 'HUGE-1',
      selling_price: 1,
      available_quantity: 1e21,
      unit: 'Pc',
    },
    '',
    writeCtx()
  );
  assert.equal(result.status, false);
  assert.match(result.message, /not a realistic stock count/);
  assert.equal(await db.collection('items').countDocuments({ itemid: 'HUGE-1' }), 0);
});

test('an ordinary create inside the bounds still writes', async () => {
  const result = await items.upsertItem(
    {
      name: 'Honest qty probe',
      itemid: 'OK-1',
      selling_price: 10,
      mrp_price: 12,
      available_quantity: 50,
      unit: 'Pc',
    },
    '',
    writeCtx()
  );
  assert.equal(result.status, true, JSON.stringify(result));
});

/* ----------------------------------------------------- over-receiving */

test('a receiving may not exceed what the purchase order is waiting for', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-1', name: 'Guarded fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000009',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Guarded fixture', qty_ordered: 6, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      source_po_id: String(poId),
      items: [
        {
          item_id: String(itemId),
          item_name: 'Guarded fixture',
          item_quantity: '7',
          purchase_unit_cost: 100,
          item_unit: 'Pc',
          item_tax: 0,
        },
      ],
    },
    ''
  );
  assert.equal(result.status, false);
  assert.match(result.message, /only 6 is outstanding/);
  assert.equal(
    await db.collection('receivings').countDocuments({ source_po_id: poId }),
    0,
    'nothing was written'
  );
});

test('a receiving inside the outstanding quantity is not blocked by the guard', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-2', name: 'Honest receiving fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000010',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [
      { item_id: itemId, item_name: 'Honest receiving fixture', qty_ordered: 6, unit_cost: 100 },
    ],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      source_po_id: String(poId),
      items: [
        {
          item_id: String(itemId),
          item_name: 'Honest receiving fixture',
          item_quantity: '6',
          purchase_unit_cost: 100,
          item_unit: 'Pc',
          item_tax: 0,
        },
      ],
    },
    ''
  );
  assert.equal(result.status, true, JSON.stringify(result));
});

test('a second delivery only has what the first one left outstanding', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-3', name: 'Partial fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000011',
    status: 'partial',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Partial fixture', qty_ordered: 10, unit_cost: 100 }],
  });
  /* 4 of 10 already received - only 6 remain. */
  await db.collection('receivings').insertOne({
    _id: new ObjectId(),
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    source_po_id: poId,
    items: [{ item_id: itemId, item_quantity: 4 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      source_po_id: String(poId),
      items: [
        {
          item_id: String(itemId),
          item_name: 'Partial fixture',
          item_quantity: '7',
          purchase_unit_cost: 100,
          item_unit: 'Pc',
          item_tax: 0,
        },
      ],
    },
    ''
  );
  assert.equal(result.status, false);
  assert.match(result.message, /only 6 is outstanding/);
});

test('a receiving refuses a negative quantity before any write', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-NEG', name: 'Negative quantity fixture' });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      items: [
        {
          item_id: String(itemId),
          item_name: 'Negative quantity fixture',
          item_quantity: '-2',
          purchase_unit_cost: 100,
          item_unit: 'Pc',
          item_tax: 0,
        },
      ],
    },
    ''
  );
  assert.equal(result.status, false);
  assert.match(result.message, /non-negative quantity/);
  assert.equal(
    await db.collection('receivings').countDocuments({ 'items.item_id': String(itemId) }),
    0
  );
});

test('a purchase-order receiving refuses a price update for a line not being received', async () => {
  const skippedItem = await seedItem({
    itemid: 'PO-SKIP-PRICE',
    name: 'Skipped price fixture',
    selling_price: 100,
  });
  const receivedItem = await seedItem({ itemid: 'PO-RECV-PRICE', name: 'Received price fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000012',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [
      { item_id: skippedItem, item_name: 'Skipped price fixture', qty_ordered: 2, unit_cost: 50 },
      { item_id: receivedItem, item_name: 'Received price fixture', qty_ordered: 2, unit_cost: 50 },
    ],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Open',
      source_po_id: String(poId),
      items: [
        {
          item_id: String(receivedItem),
          item_name: 'Received price fixture',
          item_quantity: '1',
          purchase_unit_cost: 50,
          item_unit: 'Pc',
          item_tax: 0,
        },
      ],
      price_updates: [{ item_id: String(skippedItem), selling_price: 0, mrp_price: 0 }],
    },
    ''
  );
  assert.equal(result.status, false);
  assert.match(result.message, /lines being received now/);
  assert.equal(
    await db.collection('receivings').countDocuments({ source_po_id: poId }),
    0,
    'no partial receiving'
  );
  const skipped = await db.collection('items').findOne({ _id: skippedItem });
  assert.equal(skipped.selling_price, 100, 'the deferred line keeps its catalogue price');
});

/* ----------------------------------------------------- intake quantity */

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
          quantity: 1e21,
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
