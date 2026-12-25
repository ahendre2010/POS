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
      status: 'Received',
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
    items: [{ item_id: itemId, item_name: 'Honest receiving fixture', qty_ordered: 6, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Received',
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

test('a keyed second duplicate line keeps its own fulfilment and rejects impossible line indexes', async () => {
  const itemId = await seedItem({ itemid: 'PO-DUP-KEYED', name: 'Duplicate keyed fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000011',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [
      { item_id: itemId, item_name: 'Duplicate keyed fixture', qty_ordered: 2, qty_received: 0, unit_cost: 10 },
      { item_id: itemId, item_name: 'Duplicate keyed fixture', qty_ordered: 3, qty_received: 0, unit_cost: 20 },
    ],
  });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [{
      item_id: String(itemId),
      item_name: 'Duplicate keyed fixture',
      item_quantity: '3',
      po_line_index: 1,
      purchase_unit_cost: 20,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.items[0].po_line_index, 1);
  const bridge = require('../src/services/po-receive-bridge');
  await bridge.syncPoFromReceivings(poId, { branchId: context.branchId, licenseId: context.licenseId });
  const po = await db.collection('purchase_orders').findOne({ _id: poId });
  assert.deepEqual(po.items.map((line) => line.qty_received), [0, 3]);
  assert.equal(po.status, 'partial');

  const metadataEdit = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      source_po_id: undefined,
      payment_description: 'metadata only',
      items: [{ ...payload.items[0], po_line_index: undefined }],
    },
    created.data.receiving_id
  );
  assert.equal(metadataEdit.status, true, JSON.stringify(metadataEdit));
  const editedStored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(editedStored.items[0].po_line_index, 1, 'metadata edits preserve the keyed line');

  const repeatSecondLine = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      items: [{ ...payload.items[0], item_quantity: '1' }],
    },
    ''
  );
  assert.equal(repeatSecondLine.status, false);
  assert.match(repeatSecondLine.message, /only 0 is outstanding on this purchase-order line/);

  const invalid = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      items: [{ ...payload.items[0], po_line_index: 2, item_quantity: '1' }],
    },
    ''
  );
  assert.equal(invalid.status, false);
  assert.match(invalid.message, /valid purchase-order line/);

  for (const coercible of [false, ' ']) {
    const invalidCoercible = await Receiving.receivingInsertUpdate(
      {
        ...payload,
        items: [{ ...payload.items[0], po_line_index: coercible, item_quantity: '1' }],
      },
      ''
    );
    assert.equal(invalidCoercible.status, false);
    assert.match(invalidCoercible.message, /valid purchase-order line/);
  }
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
    receiving_status: 'Received',
    status: 'received',
    items: [{ item_id: itemId, item_quantity: 4 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Received',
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

test('a PO receipt may not add a positive line the purchase order does not contain', async () => {
  const orderedItemId = await seedItem({ itemid: 'PO-GUARD-ORDERED', name: 'Ordered fixture' });
  const unrelatedItemId = await seedItem({ itemid: 'PO-GUARD-UNRELATED', name: 'Unrelated fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000012',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: orderedItemId, item_name: 'Ordered fixture', qty_ordered: 5, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate({
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [{
      item_id: String(unrelatedItemId),
      item_name: 'Unrelated fixture',
      item_quantity: '1',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  }, '');
  assert.equal(result.status, false);
  assert.match(result.message, /only 0 is outstanding/);
  assert.equal(await db.collection('receivings').countDocuments({ source_po_id: poId }), 0, 'no unrelated receiving');
});

test('a malformed purchase-order link rejects before write', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-BADLINK', name: 'Bad link fixture', track_inventory: true });
  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivingInsertUpdate({
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: 'bad',
    items: [{
      item_id: String(itemId),
      item_name: 'Bad link fixture',
      item_quantity: '1',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  }, '');
  assert.equal(result.status, false);
  assert.match(result.message, /valid purchase-order link/);
  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 0, 'the malformed-link rejection wrote no stock');

  const ordinary = await Receiving.receivingInsertUpdate({
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    items: [{
      item_id: String(itemId),
      item_name: 'Bad link fixture',
      item_quantity: '1',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  }, '');
  assert.equal(ordinary.status, true, JSON.stringify(ordinary));
  const badEdit = await Receiving.receivingInsertUpdate(
    {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Received',
      source_po_id: 'bad',
      items: [{
        item_id: String(itemId),
        item_name: 'Bad link fixture',
        item_quantity: '2',
        purchase_unit_cost: 100,
        item_unit: 'Pc',
        item_tax: 0,
      }],
    },
    ordinary.data.receiving_id
  );
  assert.equal(badEdit.status, false);
  assert.match(badEdit.message, /valid purchase-order link/);
  const afterEdit = await db.collection('items').findOne({ _id: itemId });
  assert.equal(afterEdit.available_quantity, 1, 'the malformed edit wrote no stock delta');
});

test('an edit cannot move a receipt to a different purchase-order link', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-RELINK', name: 'Relink fixture', track_inventory: true });
  const poA = new ObjectId();
  const poB = new ObjectId();
  for (const [poId, number] of [[poA, 'PO-000016'], [poB, 'PO-000017']]) {
    await db.collection('purchase_orders').insertOne({
      _id: poId,
      license: new ObjectId(context.licenseId),
      branch_id: new ObjectId(context.branchId),
      po_id: number,
      status: 'ordered',
      supplier_name: 'Fixture Supplier',
      items: [{ item_id: itemId, item_name: 'Relink fixture', qty_ordered: 5, unit_cost: 100 }],
    });
  }
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poA),
    items: [{
      item_id: String(itemId),
      item_name: 'Relink fixture',
      item_quantity: '2',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  const relinked = await Receiving.receivingInsertUpdate(
    { ...payload, source_po_id: String(poB) },
    created.data.receiving_id
  );
  assert.equal(relinked.status, false);
  assert.match(relinked.message, /cannot be changed/);
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(String(stored.source_po_id), String(poA));
  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'the rejected relink wrote no stock delta');
});

test('canonical purchase-order links persist and compare equivalently', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-CANONICAL', name: 'Canonical link fixture', track_inventory: true });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000018',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Canonical link fixture', qty_ordered: 3, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const upperLink = '  ' + String(poId).toUpperCase() + '  ';
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: upperLink,
    items: [{
      item_id: String(itemId),
      item_name: 'Canonical link fixture',
      item_quantity: '1',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  const createdDoc = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(String(createdDoc.source_po_id), String(poId), 'the canonical link was persisted');

  const edited = await Receiving.receivingInsertUpdate(
    { ...payload, source_po_id: String(poId).toUpperCase() },
    created.data.receiving_id
  );
  assert.equal(edited.status, true, JSON.stringify(edited));
  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 1, 'canonical same-link edit wrote no duplicate stock');
});

test('an edit cannot link a previously ordinary receipt to a purchase order', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-ADDLINK', name: 'Add link fixture', track_inventory: true });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000019',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Add link fixture', qty_ordered: 3, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    items: [{
      item_id: String(itemId),
      item_name: 'Add link fixture',
      item_quantity: '1',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  const linked = await Receiving.receivingInsertUpdate(
    { ...payload, source_po_id: String(poId) },
    created.data.receiving_id
  );
  assert.equal(linked.status, false);
  assert.match(linked.message, /cannot be changed/);
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.source_po_id, undefined);
});

test('editing a close-short receipt preserves cancelled remainder quantities', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-CLOSESHORT', name: 'Close short fixture', track_inventory: true });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000020',
    status: 'partial',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Close short fixture', qty_ordered: 4, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [{
      item_id: String(itemId),
      item_name: 'Close short fixture',
      item_quantity: '2',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  await db.collection('receivings').updateOne(
    { _id: new ObjectId(created.data.receiving_id) },
    {
      $set: {
        'items.0.item_quantity': 4,
        'items.0.qty_received': 2,
        closed_short: true,
      },
    }
  );

  const edited = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      source_po_id: undefined,
      payment_description: 'metadata correction',
      items: [{ ...payload.items[0], item_quantity: '4' }],
    },
    created.data.receiving_id
  );
  assert.equal(edited.status, true, JSON.stringify(edited));
  let item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'the cancelled remainder was not resurrected');
  let stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.items[0].qty_received, 2);

  const bridge = require('../src/services/po-receive-bridge');
  await bridge.syncPoFromReceivings(poId, { branchId: context.branchId, licenseId: context.licenseId });
  const po = await db.collection('purchase_orders').findOne({ _id: poId });
  assert.equal(po.items[0].qty_received, 2, 'the mirror still counts only physical goods');
  assert.equal(po.status, 'partial');

  const tooMuch = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      source_po_id: undefined,
      items: [{ ...payload.items[0], item_quantity: '5' }],
    },
    created.data.receiving_id
  );
  assert.equal(tooMuch.status, false);
  assert.match(tooMuch.message, /close-short purchase quantity cannot be edited/);
  item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'the rejected expansion wrote no stock');
  stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.items[0].item_quantity, 4, 'the rejected expansion wrote no face quantity');
});

test('an ordinary close-short receipt cannot reopen or change line composition', async () => {
  const itemId = await seedItem({ itemid: 'CLOSESHORT-ORDINARY', name: 'Ordinary close-short fixture', track_inventory: true });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    items: [{
      item_id: String(itemId),
      item_name: 'Ordinary close-short fixture',
      item_quantity: '2',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  await db.collection('receivings').updateOne(
    { _id: new ObjectId(created.data.receiving_id) },
    { $set: { 'items.0.item_quantity': 4, 'items.0.qty_received': 2, closed_short: true } }
  );

  const closedLine = { ...payload.items[0], item_quantity: '4' };
  const reopened = await Receiving.receivingInsertUpdate(
    { ...payload, status: 'Open', items: [closedLine] },
    created.data.receiving_id
  );
  assert.equal(reopened.status, false);
  assert.match(reopened.message, /must stay Received/);

  const zeroAdded = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      items: [
        closedLine,
        { ...closedLine, item_id: String(new ObjectId()), item_quantity: '0' },
      ],
    },
    created.data.receiving_id
  );
  assert.equal(zeroAdded.status, false);
  assert.match(zeroAdded.message, /quantity cannot be edited/);

  const splitDuplicate = await Receiving.receivingInsertUpdate(
    { ...payload, items: [{ ...closedLine, item_quantity: '2' }, { ...closedLine, item_quantity: '2' }] },
    created.data.receiving_id
  );
  assert.equal(splitDuplicate.status, false);
  assert.match(splitDuplicate.message, /quantity cannot be edited/);

  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'rejected close-short edits wrote no stock');
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.receiving_status, 'Received');
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].qty_received, 2);
});

test('a close-short metadata edit preserves duplicate-line physical distribution', async () => {
  const itemId = await seedItem({ itemid: 'CLOSESHORT-DUPLICATE', name: 'Duplicate close-short fixture', track_inventory: true });
  const Receiving = require('../src/models/receiving.model');
  const line = {
    item_id: String(itemId),
    item_name: 'Duplicate close-short fixture',
    item_quantity: '1',
    purchase_unit_cost: 100,
    item_unit: 'Pc',
    item_tax: 0,
  };
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    items: [line, { ...line }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));
  await db.collection('receivings').updateOne(
    { _id: new ObjectId(created.data.receiving_id) },
    {
      $set: {
        'items.0.item_quantity': 2,
        'items.0.qty_received': 1,
        'items.1.item_quantity': 2,
        'items.1.qty_received': 1,
        closed_short: true,
      },
    }
  );

  const editedLine = { ...line, item_quantity: '2' };
  const edited = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      payment_description: 'metadata correction',
      items: [editedLine, { ...editedLine }],
    },
    created.data.receiving_id
  );
  assert.equal(edited.status, true, JSON.stringify(edited));
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.deepEqual(stored.items.map((row) => row.qty_received), [1, 1]);
  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'metadata preservation did not move stock');
});

test('an edited PO receipt cannot grow past outstanding quantity', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-EDITQTY', name: 'Edited quantity fixture', track_inventory: true });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000013',
    status: 'partial',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Edited quantity fixture', qty_ordered: 5, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [{
      item_id: String(itemId),
      item_name: 'Edited quantity fixture',
      item_quantity: '2',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));

  const edited = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      source_po_id: undefined,
      items: [{ ...payload.items[0], item_quantity: '99' }],
    },
    created.data.receiving_id
  );
  assert.equal(edited.status, false);
  assert.match(edited.message, /only 3 is outstanding/);
  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'the rejected edit did not write the stock delta');
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.items[0].item_quantity, 2, 'the rejected edit did not write the receipt quantity');
});

test('a PO-linked receipt cannot be reopened as a correction', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-REOPEN', name: 'Reopen fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000014',
    status: 'partial',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Reopen fixture', qty_ordered: 5, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [{
      item_id: String(itemId),
      item_name: 'Reopen fixture',
      item_quantity: '2',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));

  const reopened = await Receiving.receivingInsertUpdate(
    { ...payload, status: 'Open', source_po_id: undefined },
    created.data.receiving_id
  );
  assert.equal(reopened.status, false);
  assert.match(reopened.message, /must stay Received/);
  const stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
  assert.equal(stored.receiving_status, 'Received');
});

test('partial receipt of a legacy linked document resyncs the PO and stays within outstanding quantity', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-LEGACY-PARTIAL', name: 'Legacy partial fixture', track_inventory: true });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000015',
    status: 'partial',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Legacy partial fixture', qty_ordered: 5, unit_cost: 100 }],
  });
  await db.collection('receivings').insertOne({
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    source_po_id: poId,
    receiving_status: 'Received',
    status: 'received',
    items: [{ item_id: String(itemId), item_name: 'Legacy partial fixture', item_quantity: 2 }],
  });
  const legacyId = new ObjectId();
  await db.collection('receivings').insertOne({
    _id: legacyId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    source_po_id: poId,
    receiving_status: 'Open',
    status: 'draft',
    receiving_id: 'RID-LEGACY-1',
    items: [{ item_id: String(itemId), item_name: 'Legacy partial fixture', item_quantity: 4 }],
  });

  const Receiving = require('../src/models/receiving.model');
  for (const badQty of ['2abc', -1]) {
    const malformed = await Receiving.receivePartial(String(legacyId), {
      lines: [
        { item_id: String(itemId), qty: badQty },
        { item_id: String(itemId), qty: 1 },
      ],
    }, {});
    assert.equal(malformed.status, false);
    assert.match(malformed.message, /valid non-negative quantity/);
    const unchanged = await db.collection('receivings').findOne({ _id: legacyId });
    assert.equal(unchanged.receiving_status, 'Open', 'malformed partial input wrote no receipt');
  }

  const partial = await Receiving.receivePartial(String(legacyId), {
    lines: [{ item_id: String(itemId), qty: 2 }],
  }, {});
  assert.equal(partial.status, true, JSON.stringify(partial));
  const po = await db.collection('purchase_orders').findOne({ _id: poId });
  assert.equal(po.items[0].qty_received, 4, 'the explicit partial quantity joins the earlier physical receipt');
  assert.equal(po.status, 'partial');
  let legacy = await db.collection('receivings').findOne({ _id: legacyId });
  assert.equal(legacy.receiving_status, 'Partial');
  assert.equal(legacy.items[0].qty_received, 2);

  const tooMuch = await Receiving.receivePartial(String(legacyId), { all: true }, {});
  assert.equal(tooMuch.status, false);
  assert.match(tooMuch.message, /only 1 is outstanding/);
  const item = await db.collection('items').findOne({ _id: itemId });
  assert.equal(item.available_quantity, 2, 'the rejected second receive wrote no additional stock');
  legacy = await db.collection('receivings').findOne({ _id: legacyId });
  assert.equal(legacy.items[0].qty_received, 2, 'the rejected second receive wrote no additional receipt quantity');
});

test('partial receive cannot mutate another branch\'s receipt', async () => {
  const foreignBranch = new ObjectId();
  const foreignItem = new ObjectId();
  await db.collection('branches').insertOne({
    _id: foreignBranch,
    license: new ObjectId(context.licenseId),
    branch_name: 'Foreign fixture',
    stock_management: false,
  });
  await db.collection('items').insertOne({
    _id: foreignItem,
    license: new ObjectId(context.licenseId),
    branch_id: foreignBranch,
    branch_access: [{ branch_id: foreignBranch, branch_name: 'Foreign fixture' }],
    name: 'Foreign branch fixture',
    unit: 'Pc',
    selling_price: 100,
    available_quantity: 0,
    track_inventory: true,
    del_status: 0,
  });
  const foreignReceiving = new ObjectId();
  await db.collection('receivings').insertOne({
    _id: foreignReceiving,
    license: new ObjectId(context.licenseId),
    branch_id: foreignBranch,
    receiving_status: 'Open',
    status: 'draft',
    receiving_id: 'RID-FOREIGN-1',
    items: [{ item_id: String(foreignItem), item_name: 'Foreign branch fixture', item_quantity: 1 }],
  });

  const Receiving = require('../src/models/receiving.model');
  const result = await Receiving.receivePartial(String(foreignReceiving), { all: true }, {});
  assert.equal(result.status, false);
  assert.match(result.message, /not found in this branch/);
  const item = await db.collection('items').findOne({ _id: foreignItem });
  assert.equal(item.available_quantity, 0, 'no foreign stock mutation');
  const stored = await db.collection('receivings').findOne({ _id: foreignReceiving });
  assert.equal(stored.receiving_status, 'Open', 'no foreign receipt mutation');
});

test('a voided PO receipt does not consume outstanding quantity or the mirror', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-VOID', name: 'Void correction fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000012',
    status: 'ordered',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Void correction fixture', qty_ordered: 10, unit_cost: 100 }],
  });
  await db.collection('receivings').insertOne({
    _id: new ObjectId(),
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    source_po_id: poId,
    receiving_status: 'Cancelled',
    status: 'cancelled',
    items: [{ item_id: itemId, item_quantity: 4 }],
  });

  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [{
      item_id: String(itemId),
      item_name: 'Void correction fixture',
      item_quantity: '4',
      purchase_unit_cost: 100,
      item_unit: 'Pc',
      item_tax: 0,
    }],
  };
  const corrected = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(corrected.status, true, JSON.stringify(corrected));

  const voided = await Receiving.voidReceiving(corrected.data.receiving_id, 'wrong delivery note', writeCtx());
  assert.equal(voided.status, true, JSON.stringify(voided));
  let po = await db.collection('purchase_orders').findOne({ _id: poId });
  assert.equal(po.items[0].qty_received, 0, 'voiding immediately returns the quantity to the PO');
  assert.equal(po.status, 'ordered', 'a nonterminal PO with nothing received is open to order again');

  const correctedAgain = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(correctedAgain.status, true, JSON.stringify(correctedAgain));
  const bridge = require('../src/services/po-receive-bridge');
  const synced = await bridge.syncPoFromReceivings(poId, {
    branchId: context.branchId,
    licenseId: context.licenseId,
  });
  assert.equal(synced.status, true);
  po = await db.collection('purchase_orders').findOne({ _id: poId });
  assert.equal(po.items[0].qty_received, 4, 'only the active corrected receipt counts');
  assert.equal(po.status, 'partial');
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
  assert.equal(await db.collection('receivings').countDocuments({ 'items.item_id': String(itemId) }), 0);
});

test('a purchase-order receiving refuses a price update for a line not being received', async () => {
  const skippedItem = await seedItem({ itemid: 'PO-SKIP-PRICE', name: 'Skipped price fixture', selling_price: 100 });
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
      status: 'Received',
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
  assert.equal(await db.collection('receivings').countDocuments({ source_po_id: poId }), 0, 'no partial receiving');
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


test('an omitted-source edit preserves Kenya PO cost and inclusive-tax semantics', async () => {
  await db.collection('branches').updateOne(
    { _id: new ObjectId(context.branchId) },
    { $set: { country: 'Kenya' } }
  );
  try {
    const itemId = await seedItem({ itemid: 'PO-GUARD-KE-OMIT', name: 'Kenya omitted-link fixture', company_price: 60 });
    const poId = new ObjectId();
    await db.collection('purchase_orders').insertOne({
      _id: poId,
      license: new ObjectId(context.licenseId),
      branch_id: new ObjectId(context.branchId),
      po_id: 'PO-000021',
      status: 'partial',
      supplier_name: 'Fixture Supplier',
      items: [{ item_id: itemId, item_name: 'Kenya omitted-link fixture', qty_ordered: 2, unit_cost: 100 }],
    });
    const Receiving = require('../src/models/receiving.model');
    const payload = {
      date: new Date().toISOString(),
      supplier_id: String(new ObjectId()),
      supplier_name: 'Fixture Supplier',
      payment_mode: 'Cash',
      status: 'Received',
      source_po_id: String(poId),
      items: [{
        item_id: String(itemId),
        item_name: 'Kenya omitted-link fixture',
        item_quantity: '1',
        purchase_unit_cost: 100,
        item_unit: 'Pc',
        item_tax: 16,
      }],
    };
    const created = await Receiving.receivingInsertUpdate(payload, '');
    assert.equal(created.status, true, JSON.stringify(created));
    let stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
    assert.equal(stored.items_total, 100);
    assert.equal(stored.tax, 13.79);

    const edited = await Receiving.receivingInsertUpdate(
      {
        ...payload,
        source_po_id: undefined,
        items: [{ ...payload.items[0], item_quantity: '2' }],
      },
      created.data.receiving_id
    );
    assert.equal(edited.status, true, JSON.stringify(edited));
    stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
    assert.equal(stored.items_total, 200, 'the stored PO link keeps purchase-unit cost rather than catalog cost');
    assert.equal(stored.tax, 27.59, 'the stored PO link keeps Kenya inclusive-tax arithmetic');
    assert.equal(stored.subtotal_amount, 172.41);

    const itemPriceEdit = await Receiving.receivingInsertUpdate(
      {
        ...payload,
        source_po_id: undefined,
        items: [{ ...payload.items[0], item_quantity: '2', purchase_unit_cost: undefined, item_price: 100 }],
      },
      created.data.receiving_id
    );
    assert.equal(itemPriceEdit.status, true, JSON.stringify(itemPriceEdit));
    stored = await db.collection('receivings').findOne({ _id: new ObjectId(created.data.receiving_id) });
    assert.equal(stored.items_total, 200);
    assert.equal(stored.tax, 27.59);
  } finally {
    await db.collection('branches').updateOne(
      { _id: new ObjectId(context.branchId) },
      { $unset: { country: '' } }
    );
  }
});

test('an edited PO receipt cannot detach pricing by omitting source_po_id', async () => {
  const itemId = await seedItem({ itemid: 'PO-GUARD-EDIT', name: 'Edited PO fixture' });
  const poId = new ObjectId();
  await db.collection('purchase_orders').insertOne({
    _id: poId,
    license: new ObjectId(context.licenseId),
    branch_id: new ObjectId(context.branchId),
    po_id: 'PO-000012',
    status: 'partial',
    supplier_name: 'Fixture Supplier',
    items: [{ item_id: itemId, item_name: 'Edited PO fixture', qty_ordered: 6, unit_cost: 100 }],
  });
  const Receiving = require('../src/models/receiving.model');
  const payload = {
    date: new Date().toISOString(),
    supplier_id: String(new ObjectId()),
    supplier_name: 'Fixture Supplier',
    payment_mode: 'Cash',
    status: 'Received',
    source_po_id: String(poId),
    items: [
      {
        item_id: String(itemId),
        item_name: 'Edited PO fixture',
        item_quantity: '2',
        purchase_unit_cost: 100,
        item_unit: 'Pc',
        item_tax: 0,
      },
    ],
  };
  const created = await Receiving.receivingInsertUpdate(payload, '');
  assert.equal(created.status, true, JSON.stringify(created));

  const edited = await Receiving.receivingInsertUpdate(
    {
      ...payload,
      source_po_id: undefined,
      items: [{ ...payload.items[0], item_quantity: '0' }],
      price_updates: [{ item_id: String(itemId), selling_price: 110 }],
    },
    created.data.receiving_id
  );
  assert.equal(edited.status, false);
  assert.match(edited.message, /being received now/);

  const plainEdit = await Receiving.receivingInsertUpdate(
    { ...payload, source_po_id: undefined },
    created.data.receiving_id
  );
  assert.equal(plainEdit.status, true, JSON.stringify(plainEdit));
  assert.equal(String(plainEdit.po_source_id), String(poId), 'the stored PO link survives an omission');
});
