'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const migrate = require('../src/db/migrations/intake-idempotency-backstops');

let server;
let client;
let db;

before(async () => {
  server = await MongoMemoryServer.create();
  client = await MongoClient.connect(server.getUri());
  db = client.db('intake-backstop-test');
});

after(async () => {
  await client.close();
  await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
  await migrate(db);
});

test('one intake row key cannot write two items in one branch, while another branch is independent', async () => {
  const license = new ObjectId();
  const branchA = new ObjectId();
  const branchB = new ObjectId();
  const doc = (branch) => ({
    license,
    branch_access: [{ branch_id: branch }],
    intake_batch_id: 'batch-backstop',
    intake_row_key: 'row-1',
    name: 'Intake item',
    del_status: 0,
  });
  await db.collection('items').insertOne(doc(branchA));
  await assert.rejects(db.collection('items').insertOne(doc(branchA)), /duplicate key/);
  await db.collection('items').insertOne(doc(branchB));
});

test('ordinary items without intake keys and repeated intake batches are constrained correctly', async () => {
  await db.collection('items').insertMany([{ name: 'A' }, { name: 'A' }]);
  const license = new ObjectId();
  const branch = new ObjectId();
  const order = (batch) => ({
    license,
    branch_id: branch,
    intake_batch_id: batch,
    status: 'ordered',
  });
  await db.collection('purchase_orders').insertOne(order('batch-order-1'));
  await assert.rejects(
    db.collection('purchase_orders').insertOne(order('batch-order-1')),
    /duplicate key/
  );
  await db.collection('purchase_orders').insertOne(order('batch-order-2'));
});

test('legacy rows with the same intake key in different branches are not false duplicates', async () => {
  await db.dropDatabase();
  const license = new ObjectId();
  const branchA = new ObjectId();
  const branchB = new ObjectId();
  const item = (branch) => ({
    license,
    branch_access: [{ branch_id: branch }],
    intake_batch_id: 'batch-shared-key',
    intake_row_key: 'row-1',
    name: 'Branch item',
    del_status: 0,
  });
  await db.collection('items').insertMany([item(branchA), item(branchB)]);
  await migrate(db);
  assert.equal(
    await db.collection('items').countDocuments({ intake_idempotency_conflict: true }),
    0
  );
});

test('the migration is idempotent', async () => {
  await migrate(db);
  const itemIndexes = await db.collection('items').indexes();
  const orderIndexes = await db.collection('purchase_orders').indexes();
  assert.ok(itemIndexes.some((index) => index.name === 'items_intake_row_idempotency'));
  assert.ok(
    orderIndexes.some((index) => index.name === 'purchase_orders_intake_batch_idempotency')
  );
});

test('legacy duplicate intake keys are flagged aside so the backstop can be built safely', async () => {
  await db.dropDatabase();
  const license = new ObjectId();
  const branch = new ObjectId();
  const item = (name, created) => ({
    license,
    branch_access: [{ branch_id: branch }],
    intake_batch_id: 'batch-legacy-duplicates',
    intake_row_key: 'row-1',
    name,
    created_date: created,
    del_status: 0,
  });
  await db
    .collection('items')
    .insertMany([
      item('First duplicate', new Date('2026-01-01T00:00:00Z')),
      item('Second duplicate', new Date('2026-01-02T00:00:00Z')),
    ]);
  const order = (po, created) => ({
    license,
    branch_id: branch,
    intake_batch_id: 'batch-legacy-duplicates',
    po_id: po,
    created_date: created,
  });
  await db
    .collection('purchase_orders')
    .insertMany([
      order('PO-000001', new Date('2026-01-01T00:00:00Z')),
      order('PO-000002', new Date('2026-01-02T00:00:00Z')),
    ]);

  await migrate(db);
  const items = await db.collection('items').find({}).sort({ name: 1 }).toArray();
  assert.equal(items[0].intake_idempotency_conflict, undefined);
  assert.equal(items[1].intake_idempotency_conflict, true);
  const orders = await db.collection('purchase_orders').find({}).sort({ po_id: 1 }).toArray();
  assert.equal(orders[0].intake_idempotency_conflict, undefined);
  assert.equal(orders[1].intake_idempotency_conflict, true);

  await assert.rejects(
    db.collection('items').insertOne(item('Third duplicate', new Date('2026-01-03T00:00:00Z'))),
    /duplicate key/
  );
  await assert.rejects(
    db
      .collection('purchase_orders')
      .insertOne(order('PO-000003', new Date('2026-01-03T00:00:00Z'))),
    /duplicate key/
  );
});
