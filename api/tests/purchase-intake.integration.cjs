'use strict';

/*
 * Purchase intake (fork-docs/research/inventory-onboarding-design.md): the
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
const catalogIntake = require('../src/services/item-intake-batches');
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
  /* Branch-owned references: sharing defaults OFF, so intake resolution -
     exactly like supplier reads everywhere - sees only this branch's rows. */
  const owned = { branch_id: branch, branch_access: [{ branch_id: branch }] };
  await db.collection('suppliers').insertOne({
    _id: supplierId,
    license,
    supplier_name: 'ABC Traders',
    ...owned,
  });
  await db
    .collection('categories')
    .insertOne({ _id: categoryId, license, category_name: 'Grocery', ...owned });
  await db.collection('unit').insertOne({ _id: unitId, license, unit_name: 'piece', ...owned });
  await db.collection('grouptax').insertOne({ _id: taxId, license, tax_name: 'GST 5%', ...owned });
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
          barcode_id: r.barcode || (r.generate && r.generate.barcode ? 'GEN-' + r.row_key : ''),
          intake_batch_id: options.batchId,
          intake_row_key: r.row_key,
          intake_row_fingerprint: catalogIntake.rowFingerprint(r, null),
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
  const existing = await seedItem({
    name: 'Tata Salt 1kg',
    barcode_id: '8901234567890',
    itemid: 'SKU1',
  });
  const result = await intake.preview(db, payload([row({ barcode: '8901234567890' })]), context);
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].status, 'use-existing');
  assert.equal(result.rows[0].match.strategy, 'barcode');
  assert.equal(result.rows[0].match.item_id, String(existing));
  assert.equal(
    await db.collection('items').countDocuments({ intake_batch_id: result.batch_id }),
    0
  );
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});

test('preview matches a barcode stored as an alternate, not only the primary', async () => {
  const existing = await seedItem({
    name: 'Other',
    barcode_id: '111',
    barcodes: ['222'],
    itemid: 'SKU2',
  });
  const result = await intake.preview(db, payload([row({ barcode: '222' })]), context);
  assert.equal(result.rows[0].status, 'use-existing');
  assert.equal(result.rows[0].match.item_id, String(existing));
});

test('a SKU match whose pasted barcode is unknown needs explicit review, not silent reuse', async () => {
  const existing = await seedItem({ name: 'X', barcode_id: '999', itemid: 'SKU9' });
  const result = await intake.preview(db, payload([row({ sku: 'SKU9', barcode: '000' })]), context);
  assert.equal(result.rows[0].status, 'needs-review');
  assert.equal(result.rows[0].match.strategy, 'sku');
  assert.equal(result.rows[0].match.item_id, String(existing));
  assert.ok(result.rows[0].warnings.some((w) => w.field === 'barcode'));
  /* A SKU match with NO pasted barcode is plain use-existing, and one whose
     barcode is already on the item is too - only the unknown-code case is
     a decision. */
  const bare = await intake.preview(db, payload([row({ sku: 'SKU9', barcode: '' })]), context);
  assert.equal(bare.rows[0].status, 'use-existing');
  const onItem = await intake.preview(db, payload([row({ sku: 'SKU9', barcode: '999' })]), context);
  assert.equal(onItem.rows[0].status, 'use-existing');
});

test('a barcode and a SKU matching DIFFERENT items is a named cross-identifier conflict', async () => {
  const a = await seedItem({ name: 'Product A', barcode_id: 'BC-A', itemid: 'SKU-A' });
  const b = await seedItem({ name: 'Product B', barcode_id: 'BC-B', itemid: 'SKU-B' });
  const result = await intake.preview(
    db,
    payload([row({ barcode: 'BC-A', sku: 'SKU-B', name: 'Whatever' })]),
    context
  );
  assert.equal(result.rows[0].status, 'needs-review');
  assert.equal(result.rows[0].match.strategy, 'conflict');
  assert.equal(result.rows[0].match.conflict.barcode_item_id, String(a));
  assert.equal(result.rows[0].match.conflict.sku_item_id, String(b));
  assert.ok(
    result.rows[0].warnings.some(
      (w) => w.message.includes('Product A') && w.message.includes('Product B')
    )
  );
  /* The same item hit by both codes is not a conflict. */
  const c = await seedItem({ name: 'Product C', barcode_id: 'BC-C', itemid: 'SKU-C' });
  const same = await intake.preview(
    db,
    payload([row({ barcode: 'BC-C', sku: 'SKU-C', name: 'Product C' })]),
    context
  );
  assert.equal(same.rows[0].status, 'use-existing');
  assert.equal(same.rows[0].match.item_id, String(c));
});

test('the same product name pasted on two rows is a blocking duplicate, not silent repetition', async () => {
  const result = await intake.preview(
    db,
    payload([
      row({ row_key: 'r1', name: 'Tata Salt 1kg', barcode: '' }),
      row({ row_key: 'r2', name: '  tata salt  1kg', barcode: '777', quantity: 12 }),
    ]),
    context
  );
  assert.equal(result.rows[0].status, 'error');
  assert.equal(result.rows[1].status, 'error');
  assert.ok(
    result.rows.every((r) =>
      r.errors.some((e) => e.field === 'name' && e.message.includes('combine'))
    )
  );
});

test('an ambiguous reference name is needs-review like the catalog batch, never first-wins', async () => {
  await db.collection('categories').insertOne({
    license,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
    category_name: 'Grocery',
  });
  const result = await intake.preview(db, payload([row({ barcode: '881' })]), context);
  assert.equal(result.rows[0].status, 'needs-review');
  assert.ok(
    result.rows[0].warnings.some(
      (w) => w.field === 'category' && w.message.includes('More than one')
    )
  );
});

test('blank selling price blocks in review exactly as the catalog batch rejects it', async () => {
  const result = await intake.preview(
    db,
    payload([row({ barcode: '882', selling_price: null })]),
    context
  );
  assert.equal(result.rows[0].status, 'error');
  assert.ok(result.rows[0].errors.some((e) => e.field === 'selling_price'));
  const negative = await intake.preview(
    db,
    payload([row({ barcode: '883', selling_price: -1 })]),
    context
  );
  assert.equal(negative.rows[0].status, 'error');
  /* Rows reusing an existing item are not asked for a price. */
  await seedItem({ name: 'Priced', barcode_id: '884', itemid: 'P1' });
  const reuse = await intake.preview(
    db,
    payload([row({ barcode: '884', selling_price: null })]),
    context
  );
  assert.equal(reuse.rows[0].status, 'use-existing');
});

test('an explicit target from another branch can never be matched or attached', async () => {
  const otherBranch = new ObjectId();
  const foreign = new ObjectId();
  await db.collection('items').insertOne({
    _id: foreign,
    license,
    branch_id: otherBranch,
    branch_access: [{ branch_id: otherBranch }],
    del_status: 0,
    name: 'Foreign Item',
    barcode_id: 'FB-1',
    itemid: 'FSKU',
  });
  const body = payload([
    row({
      name: 'Foreign Item',
      barcode: 'X-1',
      resolution: 'attach-existing',
      existing_item_id: String(foreign),
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.notEqual(review.rows[0].status, 'attach-existing');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, false);
  const unchanged = await db.collection('items').findOne({ _id: foreign });
  assert.deepEqual(unchanged.barcodes || [], []);
});

test('order lines snapshot an existing item barcode through branch_access, not legacy branch_id', async () => {
  const shared = await seedItem({
    name: 'Shared Item',
    barcode_id: 'SHARED-BC',
    itemid: 'SHARED-SKU',
  });
  /* Multi-branch catalog truth lives in branch_access; legacy branch_id can
     be absent or stale. The order line must still carry the authoritative
     barcode, or labels/scan-back silently lose a valid item. */
  await db.collection('items').updateOne({ _id: shared }, { $unset: { branch_id: '' } });
  const itemIntake = mockItemIntake();
  const body = payload([row({ name: 'Shared Item', barcode: 'SHARED-BC', sku: 'SHARED-SKU' })]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'use-existing');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, true, result.error);
  const order = await db
    .collection('purchase_orders')
    .findOne({ intake_batch_id: result.batch_id });
  assert.equal(order.items[0].barcode_id, 'SHARED-BC');
});

test('order lines snapshot the GENERATED barcode, never the blank pasted one', async () => {
  const itemIntake = mockItemIntake();
  const body = payload([
    row({
      row_key: 'gen1',
      barcode: '',
      sku: '',
      generate: { sku: false, barcode: true },
      selling_price: 28,
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'create-item');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, true, result.error);
  const order = await db
    .collection('purchase_orders')
    .findOne({ intake_batch_id: result.batch_id });
  const item = await db
    .collection('items')
    .findOne({ intake_batch_id: result.batch_id, intake_row_key: 'gen1' });
  assert.equal(item.barcode_id, 'GEN-gen1');
  assert.equal(order.items[0].barcode_id, 'GEN-gen1');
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
  assert.equal(orders[0].intake_review_token, review.review_token);
  assert.equal(orders[0].items.length, 1);
  assert.equal(orders[0].items[0].qty_ordered, 24);
  assert.equal(
    orders[0].items[0].intake_row_key,
    'r1',
    'the physical supplier row survives on the plan line for labels after receiving'
  );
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

test('a changed payload cannot piggyback on an already committed batch id', async () => {
  const itemIntake = mockItemIntake();
  const body = payload([row({ barcode: '890' })], { batch_id: 'batch-committed-once' });
  const review = await intake.preview(db, body, context);
  const first = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(first.ok, true, first.error);

  const changed = payload(
    [row({ barcode: '890' }), row({ row_key: 'r2', name: 'Extra Item', barcode: '891' })],
    { batch_id: body.batch_id }
  );
  const changedReview = await intake.preview(db, changed, context);
  const second = await intake.commit(
    db,
    { ...changed, review_token: changedReview.review_token },
    context,
    { itemIntake }
  );
  assert.equal(second.ok, false);
  assert.equal(second.code, 'batch-already-committed');
  assert.equal(second.purchase_order.id, first.purchase_order.id);
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 1);
  assert.equal(await db.collection('items').countDocuments({ intake_batch_id: body.batch_id }), 1);
  assert.equal(await db.collection('items').countDocuments({ name: 'Extra Item' }), 0);
});

test('a lost purchase-order insert race is classified by the competing review token', async () => {
  const itemIntake = mockItemIntake();
  const racingRepository = (token) => ({
    async upsertOrder(data) {
      const competing = {
        _id: new ObjectId(),
        license,
        branch_id: branch,
        po_id: 'PO-000777',
        intake_batch_id: data.intake_batch_id,
        intake_review_token: token,
      };
      await db.collection('purchase_orders').insertOne(competing);
      return {
        status: false,
        code: 'duplicate-key',
        keyValue: { intake_batch_id: data.intake_batch_id },
        message: 'duplicate key',
      };
    },
  });

  const exactBody = payload([row({ name: 'Race Exact Item', barcode: '892' })], {
    batch_id: 'batch-race-exact',
  });
  const exactReview = await intake.preview(db, exactBody, context);
  const exact = await intake.commit(
    db,
    { ...exactBody, review_token: exactReview.review_token },
    context,
    { itemIntake, orderRepository: racingRepository(exactReview.review_token) }
  );
  assert.equal(exact.ok, true, exact.error);
  assert.equal(exact.purchase_order.po_id, 'PO-000777');

  const changedBody = payload([row({ name: 'Race Changed Item', barcode: '893' })], {
    batch_id: 'batch-race-changed',
  });
  const changedReview = await intake.preview(db, changedBody, context);
  const changed = await intake.commit(
    db,
    { ...changedBody, review_token: changedReview.review_token },
    context,
    { itemIntake, orderRepository: racingRepository('different-review-token') }
  );
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'batch-already-committed');
  assert.equal(changed.purchase_order.po_id, 'PO-000777');
});

test('an explicit create-item decision resolves a name review instead of looping', async () => {
  await seedItem({ name: 'Tata Salt 1kg', barcode_id: 'EXISTING-NAME-BC', itemid: 'SKU-NAME' });
  const body = payload([
    row({
      name: 'Tata Salt 1kg',
      barcode: 'DIFFERENT-BC',
      selling_price: 31,
      resolution: 'create-item',
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'create-item');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(await db.collection('items').countDocuments({ name: 'Tata Salt 1kg' }), 2);
});

test('an explicit create-item decision cannot reuse authoritative identifiers', async () => {
  await seedItem({ name: 'Identifier owner', barcode_id: 'OWNED-BC', itemid: 'OWNED-SKU' });
  const body = payload([
    row({
      name: 'Different product',
      barcode: 'OWNED-BC',
      sku: 'OWNED-SKU',
      resolution: 'create-item',
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'error');
  assert.deepEqual(review.rows[0].errors.map((error) => error.field).sort(), ['barcode', 'sku']);
});

test('preview rejects name and barcode lengths the catalog batch writer rejects', async () => {
  const itemIntake = mockItemIntake();
  const body = payload([
    row({
      row_key: 'long-name',
      name: 'x'.repeat(201),
      barcode: 'LENGTH-OK',
    }),
    row({
      row_key: 'long-barcode',
      name: 'Length barcode item',
      barcode: '7'.repeat(65),
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'error');
  assert.equal(review.rows[0].errors[0].field, 'name');
  assert.equal(review.rows[1].status, 'error');
  assert.equal(review.rows[1].errors[0].field, 'barcode');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rows-unresolved');
  assert.equal(itemIntake.calls.length, 0);
});

test('use-existing rows reuse the matched item and never hit the item service', async () => {
  const existing = await seedItem({
    name: 'Tata Salt 1kg',
    barcode_id: '8901234567890',
    itemid: 'SKU1',
  });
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
  const existing = await seedItem({
    name: 'Tata Salt',
    barcode_id: 'MANUFACTURER-1',
    itemid: 'SKU1',
  });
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

test('a rejected catalog write does not leave reviewed barcode attachments behind', async () => {
  const target = await seedItem({ name: 'Target', barcode_id: 'PRIMARY-KEEP', itemid: 'TARGET-1' });
  const failingIntake = mockItemIntake(async (rows, ctx, options) => ({
    batch_id: options.batchId,
    status: 'rejected',
    rows: rows.map((r) => ({
      row_key: r.row_key,
      status: 'rejected',
      errors: [{ field: 'write', message: 'validation failed' }],
    })),
  }));
  const body = payload([
    row({
      row_key: 'attach-row',
      barcode: 'ALT-DEFERRED-1',
      resolution: 'attach-existing',
      existing_item_id: String(target),
    }),
    row({ row_key: 'create-row', name: 'New item', barcode: 'CREATE-BC-1', sku: 'CREATE-SKU-1' }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'attach-existing');
  assert.equal(review.rows[1].status, 'create-item');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: failingIntake,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.completed_row_keys, [],
    'a deferred attachment is not complete until its write succeeds');
  const unchanged = await db.collection('items').findOne({ _id: target });
  assert.deepEqual(unchanged.barcodes || [], []);
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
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
     explicitly chose attach onto a DIFFERENT item - the review already
     flags it, so commit refuses BEFORE anything is written (stronger than
     the old mid-commit partial failure). */
  const review = await intake.preview(db, body, context);
  assert.notEqual(review.rows[0].status, 'attach-existing');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rows-unresolved');
  const unchanged = await db.collection('items').findOne({ _id: target });
  assert.deepEqual(unchanged.barcodes || [], []);
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
  void owner;
});

test('an untagged mid-commit failure reports recoverable written rows instead of escaping', async () => {
  const body = payload([
    row({ row_key: 'r1', name: 'Interrupted item one' }),
    row({ row_key: 'r2', name: 'Interrupted item two' }),
  ]);
  const review = await intake.preview(db, body, context);
  const itemIntake = mockItemIntake(async (rows, ctx, options) => {
    await db.collection('items').insertOne({
      _id: new ObjectId(),
      license,
      branch_id: branch,
      branch_access: [{ branch_id: branch }],
      name: rows[0].name,
      intake_batch_id: options.batchId,
      intake_row_key: rows[0].row_key,
      del_status: 0,
    });
    throw new Error('simulated database interruption');
  });
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'partial-failure');
  assert.match(result.error, /database interruption/);
  assert.deepEqual(result.completed_row_keys, ['r1']);
  assert.equal(result.rows[0].status, 'existing');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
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
  const committed = await intake.commit(
    db,
    { ...body, review_token: review.review_token },
    context,
    {
      itemIntake: mockItemIntake(),
    }
  );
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
  const committed = await intake.commit(
    db,
    { ...body, review_token: review.review_token },
    context,
    {
      itemIntake: mockItemIntake(),
    }
  );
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
  const committed = await intake.commit(
    db,
    { ...body, review_token: review.review_token },
    context,
    {
      itemIntake: mockItemIntake(),
    }
  );
  assert.equal(committed.ok, false);
  assert.equal(committed.code, 'supplier-missing');
});

test('normalized name matching tolerates existing whitespace differences', async () => {
  const existing = await seedItem({ name: '  Tata    Salt	1kg  ', barcode_id: 'WS-BC' });
  const result = await intake.preview(
    db,
    payload([row({ name: 'tata salt 1kg', barcode: 'WS-NEW' })]),
    context
  );
  assert.equal(result.rows[0].status, 'needs-review');
  assert.equal(result.rows[0].match.strategy, 'name');
  assert.equal(result.rows[0].match.item_id, String(existing));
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

test('scheme attributes survive review canonically and reach the catalog batch boundary', async () => {
  const body = payload([
    row({
      row_key: 'r1',
      name: 'Bra Amante 34',
      item_type: 'type-bra',
      attributes: { Brand: ' Amante ', size: '34', colour: 'Black' },
      barcode: 'BRA-IN-1',
    }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].normalized.item_type, 'type-bra');
  assert.deepEqual(review.rows[0].normalized.attributes, {
    brand: 'Amante',
    size: '34',
    colour: 'Black',
  });
  const itemIntake = mockItemIntake();
  const committed = await intake.commit(
    db,
    { ...body, review_token: review.review_token },
    context,
    {
      itemIntake,
    }
  );
  assert.equal(committed.ok, true, committed.error);
  assert.equal(itemIntake.calls.length, 1);
  assert.equal(itemIntake.calls[0].rows[0].item_type, 'type-bra');
  assert.deepEqual(itemIntake.calls[0].rows[0].attributes, {
    brand: 'Amante',
    size: '34',
    colour: 'Black',
  });
  assert.equal(itemIntake.calls[0].rows[0].brand, 'Amante');
});

test('committed row results stay in intake order even when existing items resolve before creations', async () => {
  const existing = await seedItem({
    name: 'Tata Salt 1kg',
    barcode_id: 'EXISTING-77',
    itemid: 'SALT-1',
  });
  const body = payload([
    row({ row_key: 'r1', name: 'New Bra 34', barcode: 'NEW-BRA-1' }),
    row({ row_key: 'r2', name: 'Tata Salt 1kg', barcode: 'EXISTING-77' }),
  ]);
  const review = await intake.preview(db, body, context);
  assert.equal(review.rows[0].status, 'create-item');
  assert.equal(review.rows[1].status, 'use-existing');
  const committed = await intake.commit(
    db,
    { ...body, review_token: review.review_token },
    context,
    {
      itemIntake: mockItemIntake(),
    }
  );
  assert.equal(committed.ok, true, committed.error);
  assert.deepEqual(
    committed.rows.map((r) => r.row_key),
    ['r1', 'r2'],
    'label printing consumes this order against physically numbered pieces'
  );
  assert.equal(committed.rows[1].item_id, String(existing));
});

test('inactive reference rows are missing, never exact active matches', async () => {
  await db.collection('categories').insertOne({
    _id: new ObjectId(),
    license,
    category_name: 'Inactive Grocery',
    is_active: false,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
  });
  const result = await intake.preview(db, payload([row({ category: 'Inactive Grocery' })]), context);
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].status, 'needs-review');
  assert.ok(result.rows[0].warnings.some((warning) => warning.field === 'category'));
});

test('a hidden supplier id that no longer matches the visible supplier text is rejected', async () => {
  const body = payload([row()]);
  body.supplier = { id: String(supplierId), name: 'Nonexistent supplier' };
  const review = await intake.preview(db, body, context);
  assert.equal(review.supplier.status, 'mismatch');
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake: mockItemIntake(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'supplier-mismatch');
  assert.equal(await db.collection('items').countDocuments({}), 0);
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});

test('an invalid expected date is rejected before any catalog write', async () => {
  const result = await intake.preview(db, payload([row()], { expected_date: '20/12/2026' }), context);
  assert.equal(result.ok, false);
  assert.match(result.error, /valid calendar date/);
});

test('editing a written row after a partial failure is refused instead of silently ignored', async () => {
  const batchId = 'batch-edited-partial';
  const itemIntake = mockItemIntake(async (rows, ctx, options) => {
    const r = rows[0];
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
      intake_row_fingerprint: catalogIntake.rowFingerprint(r, null),
      del_status: 0,
    });
    return {
      batch_id: options.batchId,
      status: 'partial-failure',
      rows: [{ row_key: r.row_key, status: 'rejected', errors: [{ field: 'write', message: 'share failed' }] }],
    };
  });
  const original = payload([row({ row_key: 'written-row' })], { batch_id: batchId });
  const firstReview = await intake.preview(db, original, context);
  const partial = await intake.commit(db, { ...original, review_token: firstReview.review_token }, context, {
    itemIntake,
  });
  assert.equal(partial.code, 'partial-failure');

  const edited = payload([row({ row_key: 'written-row', name: 'Corrected Salt 1kg' })], { batch_id: batchId });
  const editedReview = await intake.preview(db, edited, context);
  assert.equal(editedReview.rows[0].status, 'create-item');
  const refused = await intake.commit(db, { ...edited, review_token: editedReview.review_token }, context, {
    itemIntake,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'written-row-changed');
  assert.equal(refused.rows.find((entry) => entry.row_key === 'written-row').status, 'existing');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
  assert.equal(await db.collection('items').countDocuments({ intake_batch_id: batchId }), 1);

  const retryReview = await intake.preview(db, original, context);
  const retry = await intake.commit(db, { ...original, review_token: retryReview.review_token }, context, {
    itemIntake,
  });
  assert.equal(retry.ok, true);
  assert.equal(await db.collection('purchase_orders').countDocuments({ intake_batch_id: batchId }), 1);
  assert.equal(await db.collection('items').countDocuments({ intake_batch_id: batchId }), 1);
});

test('a swallowed post-insert item failure still reports the written row truthfully', async () => {
  const itemIntake = mockItemIntake(async (rows, ctx, options) => {
    const id = new ObjectId();
    await db.collection('items').insertOne({
      _id: id,
      license,
      branch_id: branch,
      branch_access: [{ branch_id: branch }],
      name: rows[0].name,
      intake_batch_id: options.batchId,
      intake_row_key: rows[0].row_key,
      del_status: 0,
    });
    return {
      batch_id: options.batchId,
      status: 'partial-failure',
      rows: [{ row_key: rows[0].row_key, status: 'rejected', errors: [{ field: 'write', message: 'share failed' }] }],
    };
  });
  const body = payload([row({ row_key: 'recover-me' })]);
  const review = await intake.preview(db, body, context);
  const result = await intake.commit(db, { ...body, review_token: review.review_token }, context, {
    itemIntake,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'partial-failure');
  assert.deepEqual(result.completed_row_keys, ['recover-me']);
  assert.equal(result.rows.find((entry) => entry.row_key === 'recover-me').status, 'existing');
  assert.equal(await db.collection('purchase_orders').countDocuments({}), 0);
});
