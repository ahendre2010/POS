'use strict';

/*
 * Purchase intake (docs/research/inventory-onboarding-design.md): the
 * review-before-write contract for purchase-driven inventory onboarding.
 *
 * The catalog batch boundary - services/item-intake-batches - belongs to a
 * sibling worker and is mocked here exactly at the documented contract:
 * createBatch(rows, context, { batchId, allowGeneration }). What is NOT
 * mocked is the tenant database, the barcode conflict rules and the real
 * purchase-order repository, because those are this flow's own promises.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');

const intake = require('../src/services/purchase-intake');
const BaseModel = require('../src/models/base.model');

let mongo, client, db;
const branch = new ObjectId();
const license = new ObjectId();
const context = {
  branchId: String(branch),
  branchName: 'Main',
  licenseId: String(license),
  userName: 'owner',
  userId: null,
};

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongo.getUri());
  db = client.db('purchase_intake');
  BaseModel.database = db;
});

after(async () => {
  BaseModel.database = null;
  await client?.close();
  await mongo?.stop();
});

let supplierId, categoryId, unitId, taxId;
beforeEach(async () => {
  for (const name of ['items', 'suppliers', 'categories', 'unit', 'grouptax', 'purchase_orders']) {
    await db.collection(name).deleteMany({});
  }
  supplierId = new ObjectId();
  categoryId = new ObjectId();
  unitId = new ObjectId();
  taxId = new ObjectId();
  await db.collection('suppliers').insertOne({
    _id: supplierId,
    license,
    supplier_name: 'ABC Traders',
  });
  await db.collection('categories').insertOne({ _id: categoryId, license, category_name: 'Grocery' });
  await db.collection('unit').insertOne({ _id: unitId, license, unit_name: 'piece' });
  await db.collection('grouptax').insertOne({ _id: taxId, license, tax_name: 'GST 5%' });
});

function payload(rows, extra = {}) {
  return {
    batch_id: extra.batch_id || 'batch-' + Math.random().toString(36).slice(2, 12),
    supplier: { id: String(supplierId), name: 'ABC Traders' },
    expected_date: '2026-12-20',
    notes: '',
    receive_now: false,
    rows,
    ...extra,
  };
}

function row(overrides = {}) {
  return {
    row_key: 'r1',
    name: 'Tata Salt 1kg',
    sku: '',
    barcode: '',
    quantity: 24,
    cost_price: 24,
    selling_price: 28,
    mrp_price: 30,
    category: 'Grocery',
    unit: 'piece',
    tax: 'GST 5%',
    resolution: 'auto',
    existing_item_id: '',
    generate: { sku: false, barcode: false },
    ...overrides,
  };
}

/* The mock honors the documented contract and nothing more. */
function mockItemIntake(behavior) {
  const calls = [];
  return {
    calls,
    async createBatch(rows, ctx, options) {
      calls.push({ rows, options });
      if (behavior) return behavior(rows, ctx, options);
      const out = [];
      for (const r of rows) {
        const id = new ObjectId();
        await db.collection('items').insertOne({
          _id: id,
          license,
          branch_id: branch,
          branch_access: [{ branch_id: branch }],
          name: r.name,
          itemid: r.sku || '',
          barcode_id: r.barcode || '',
          intake_batch_id: options.batchId,
          intake_row_key: r.row_key,
          del_status: 0,
        });
        out.push({
          row_key: r.row_key,
          status: 'created',
          item_id: String(id),
          itemid: r.sku,
          barcode_id: r.barcode,
          errors: [],
          warnings: [],
        });
      }
      return { batch_id: options.batchId, status: 'created', rows: out };
    },
  };
}

async function seedItem(fields) {
  const id = new ObjectId();
  await db.collection('items').insertOne({
    _id: id,
    license,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
    del_status: 0,
    ...fields,
  });
  return id;
}

test('preview matches an exact barcode authoritatively and writes nothing', async () => {
  const existing = await seedItem({ name: 'Tata Salt 1kg', barcode_id: '8901234567890', itemid: 'SKU1' });
  const result = await intake.preview(
    db,
    payload([row({ barcode: '8901234567890' })]),
    context
  );
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].status, 'use-existing');
  assert.equal(result.rows[0].match.strategy, 'barcode');
  assert.equal(result.rows[0].match.item_id, String(existing));
  assert.equal(await db.collection('items').countDocuments({ intake_batch_id: result.batch_id }), 0);
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});

test('preview matches a barcode stored as an alternate, not only the primary', async () => {
  const existing = await seedItem({ name: 'Other', barcode_id: '111', barcodes: ['222'], itemid: 'SKU2' });
  const result = await intake.preview(db, payload([row({ barcode: '222' })]), context);
  assert.equal(result.rows[0].status, 'use-existing');
  assert.equal(result.rows[0].match.item_id, String(existing));
});

test('preview falls back to exact SKU when barcode does not match', async () => {
  const existing = await seedItem({ name: 'X', barcode_id: '999', itemid: 'SKU9' });
  const result = await intake.preview(db, payload([row({ sku: 'SKU9', barcode: '000' })]), context);
  assert.equal(result.rows[0].status, 'use-existing');
  assert.equal(result.rows[0].match.strategy, 'sku');
  assert.equal(result.rows[0].match.item_id, String(existing));
});

test('an exact name is only a reviewable candidate, never authoritative', async () => {
  await seedItem({ name: 'Tata Salt 1kg', barcode_id: '555', itemid: 'SKU5' });
  const result = await intake.preview(db, payload([row()]), context);
  assert.equal(result.rows[0].status, 'needs-review');
  assert.equal(result.rows[0].match.strategy, 'name');
});

test('an unknown row is create-item, and a missing reference needs review', async () => {
  const good = await intake.preview(db, payload([row()]), context);
  assert.equal(good.rows[0].status, 'create-item');
  const bad = await intake.preview(db, payload([row({ category: 'No such category' })]), context);
  assert.equal(bad.rows[0].status, 'needs-review');
  assert.ok(bad.rows[0].warnings.some((w) => w.field === 'category'));
});

test('duplicate pasted barcodes and bad quantities are blocking errors', async () => {
  const result = await intake.preview(
    db,
    payload([
      row({ row_key: 'r1', barcode: '123' }),
      row({ row_key: 'r2', barcode: '123', name: 'Other item' }),
      row({ row_key: 'r3', quantity: 0, barcode: '' }),
    ]),
    context
  );
  assert.equal(result.rows[0].status, 'error');
  assert.equal(result.rows[1].status, 'error');
  assert.equal(result.rows[2].status, 'error');
  assert.ok(result.rows[2].errors.some((e) => e.field === 'quantity'));
});

test('preview rejects missing batch id, duplicate row keys and empty rows', async () => {
  assert.equal((await intake.preview(db, payload([row()], { batch_id: 'x' }), context)).ok, false);
  assert.equal((await intake.preview(db, payload([]), context)).ok, false);
  const dupes = payload([row({ row_key: 'same' }), row({ row_key: 'same', barcode: '9' })]);
  assert.equal((await intake.preview(db, dupes, context)).ok, false);
});

test('commit rejects a stale or edited payload through the review token', async () => {
  const body = payload([row()]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.ok, true);
  const committed = await intake.commit(
    db,
    { ...body, review_token: 'deadbeef'.repeat(8) },
    context,
    { itemIntake: mockItemIntake() }
  );
  assert.equal(committed.ok, false);
  assert.equal(committed.code, 'review-mismatch');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});

test('commit blocks unresolved rows and writes nothing', async () => {
  await seedItem({ name: 'Tata Salt 1kg', barcode_id: '777', itemid: 'SKU7' });
  const body = payload([row()]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'needs-review');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rows-unresolved');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});

test('commit creates items through the batch contract plus exactly one order', async () => {
  const itemIntake = mockItemIntake();
  const body = payload([row({ barcode: '8901234567890' })]);
  const review = await intake.preview(db, body, context);
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(itemIntake.calls.length, 1);
  assert.equal(itemIntake.calls[0].options.batchId, body.batch_id);
  assert.equal(itemIntake.calls[0].rows[0].name, 'Tata Salt 1kg');
  assert.equal(itemIntake.calls[0].rows[0].barcode, '8901234567890');
  const orders = await db.collection('purchase_orders').find({}).toArray();
  assert.equal(orders.length, 1);
  assert.equal(orders[0].intake_batch_id, body.batch_id);
  assert.equal(orders[0].items.length, 1);
  assert.equal(orders[0].items[0].qty_ordered, 24);
  assert.equal(orders[0].status, 'ordered');
  /* The order line references the created item, and stock is untouched:
     no available_quantity anywhere, because intake never writes stock. */
  assert.equal(String(orders[0].items[0].item_id), result.rows[0].item_id);
  const item = await db.collection('items').findOne({ _id: new ObjectId(result.rows[0].item_id) });
  assert.equal(item.available_quantity, undefined);
  assert.equal(result.receiving, null);
});

test('a retried commit reuses the batch order and items instead of duplicating them', async () => {
  const itemIntake = mockItemIntake();
  const body = payload([row({ barcode: '890' })], { batch_id: 'batch-idempotent-1' });
  const review = await intake.preview(db, body, context);
  const first = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(first.ok, true, first.error);
  /* Second attempt: even if the item service is consulted, the item reuse
     key means no second copy and no second order can appear. */
  const second = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(second.ok, true, second.error);
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 1);
  assert.equal(await db.collection('items').countDocuments({ intake_batch_id: body.batch_id }), 1);
  assert.equal(second.purchase_order.id, first.purchase_order.id);
});

test('use-existing rows reuse the matched item and never hit the item service', async () => {
  const existing = await seedItem({ name: 'Tata Salt 1kg', barcode_id: '8901234567890', itemid: 'SKU1' });
  const itemIntake = mockItemIntake();
  const body = payload([row({ barcode: '8901234567890' })]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'use-existing');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(itemIntake.calls.length, 0);
  assert.equal(result.rows[0].item_id, String(existing));
});

test('attach-existing adds the scanned code as an alternate and never overwrites the primary', async () => {
  const existing = await seedItem({ name: 'Tata Salt', barcode_id: 'MANUFACTURER-1', itemid: 'SKU1' });
  const body = payload([
    row({
      barcode: 'SCANNED-ALT-9',
      resolution: 'attach-existing',
      existing_item_id: String(existing),
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'attach-existing');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, true, result.error);
  const item = await db.collection('items').findOne({ _id: existing });
  assert.equal(item.barcode_id, 'MANUFACTURER-1');
  assert.ok((item.barcodes || []).includes('SCANNED-ALT-9'));
});

test('attaching a code another item already owns is a conflict, not a silent merge', async () => {
  const owner = await seedItem({ name: 'Owner', barcode_id: 'TAKEN-1', itemid: 'A' });
  const target = await seedItem({ name: 'Target', barcode_id: 'PRIMARY-2', itemid: 'B' });
  const body = payload([
    row({
      barcode: 'TAKEN-1',
      resolution: 'attach-existing',
      existing_item_id: String(target),
    }),
  ]);
  /* Note: the barcode matches the owner authoritatively, but the operator
     explicitly chose attach onto a DIFFERENT item - commit must refuse
     because the code belongs elsewhere. */
  const review = await intake.preview(db, body, context);
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'partial-failure');
  const unchanged = await db.collection('items').findOne({ _id: target });
  assert.deepEqual(unchanged.barcodes || [], []);
  void owner;
});

test('receive_now never writes stock and routes the operator to normal receiving', async () => {
  const body = payload([row({ barcode: '42' })], { receive_now: true });
  const review = await intake.preview(db, body, context);
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.receive_now, true);
  assert.equal(result.receive_now_status, 'manual-receiving-required');
  assert.equal(result.receiving, null);
  assert.equal(await db.collection('receivings').countDocuments({}), 0);
});

test('item creation failures surface as partial-failure with the completed rows named', async () => {
  const itemIntake = mockItemIntake(async (rows, ctx, options) => ({
    batch_id: options.batchId,
    status: 'partial-failure',
    rows: rows.map((r, i) =>
      i === 0
        ? { row_key: r.row_key, status: 'rejected', errors: [{ field: 'name', message: 'bad' }] }
        : { row_key: r.row_key, status: 'rejected', errors: [] }
    ),
  }));
  const body = payload([row({ barcode: '5' })]);
  const review = await intake.preview(db, body, context);
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'partial-failure');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});

test('blank category, unit, tax and SKU stay valid and never block the fast path', async () => {
  const result = await intake.preview(
    db,
    payload([row({ category: '', unit: '', tax: '', sku: '', barcode: '' })]),
    context
  );
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].status, 'create-item');
  assert.equal(result.rows[0].warnings.length, 0);
  const body = payload([row({ category: '', unit: '', tax: '', sku: '', barcode: '' })]);
  const review = await intake.preview(db, body, context);
  const committed = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(committed.ok, true, committed.error);
});

test('a blank supplier stops the commit before anything is written, with a named error', async () => {
  const body = payload([row()]);
  body.supplier = { id: '', name: '' };
  const review = await intake.preview(db, body, context);
  assert.equal(review.ok, true);
  assert.equal(review.supplier.status, 'blank');
  /* Rows are unaffected by the missing batch supplier - the fast path stays light. */
  assert.equal(review.rows[0].status, 'create-item');
  const committed = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(committed.ok, false);
  assert.equal(committed.code, 'supplier-required');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
  assert.equal(await db.collection('items').countDocuments({ intake_batch_id: body.batch_id }), 0);
});

test('a supplied supplier name that resolves to nothing is missing, not blank', async () => {
  const body = payload([row()]);
  body.supplier = { id: '', name: 'No Such Supplier' };
  const review = await intake.preview(db, body, context);
  assert.equal(review.supplier.status, 'missing');
  const committed = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(committed.ok, false);
  assert.equal(committed.code, 'supplier-missing');
});

test('tenant isolation: items from another branch never match', async () => {
  const otherBranch = new ObjectId();
  await db.collection('items').insertOne({
    _id: new ObjectId(),
    license,
    branch_id: otherBranch,
    branch_access: [{ branch_id: otherBranch }],
    name: 'Tata Salt 1kg',
    barcode_id: '8901234567890',
    itemid: 'SKU1',
    del_status: 0,
  });
  const result = await intake.preview(db, payload([row({ barcode: '8901234567890' })]), context);
  assert.equal(result.rows[0].status, 'create-item');
});
