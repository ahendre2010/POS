'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const repair = require('../src/services/identifier-repair');

let server;
let client;
let db;
const license = new ObjectId();
const branch = new ObjectId();
const context = { licenseId: license, branchId: branch, userName: 'tester' };

before(async () => {
  server = await MongoMemoryServer.create();
  client = await MongoClient.connect(server.getUri());
  db = client.db('barcode-repair-test');
});

after(async () => {
  await client.close();
  await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
});

async function seedPolicy(values) {
  await db.collection('branches').insertOne({
    _id: branch,
    license,
    branch_name: 'Main',
    inventory_internal_identifiers: values,
  });
}

test('explicit barcode repair refuses generation when the branch policy is off', async () => {
  await seedPolicy({ enabled: false, generate_barcode: false, generate_sku: false });
  const item = await db.collection('items').insertOne({
    license,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
    name: 'No barcode',
    barcode_id: '',
    del_status: 0,
  });
  const result = await repair.generateMissingBarcodes(db, context, [String(item.insertedId)]);
  assert.equal(result.code, 'generation-disabled');
  const unchanged = await db.collection('items').findOne({ _id: item.insertedId });
  assert.equal(unchanged.barcode_id, '');
});

test('explicit barcode repair fills only still-blank scoped items under an enabled policy', async () => {
  await seedPolicy({ enabled: true, generate_barcode: true, generate_sku: false });
  const blank = await db.collection('items').insertOne({
    license,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
    name: 'Blank',
    barcode_id: '',
    del_status: 0,
  });
  const present = await db.collection('items').insertOne({
    license,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
    name: 'Present',
    barcode_id: 'MANUFACTURER-1',
    del_status: 0,
  });
  const result = await repair.generateMissingBarcodes(db, context, [
    String(blank.insertedId),
    String(present.insertedId),
  ]);
  const blankResult = result.results.find((row) => row.item_id === String(blank.insertedId));
  assert.equal(blankResult.status, 'generated');
  assert.match(blankResult.barcode, /^2\d{7}$/);
  const presentResult = result.results.find((row) => row.item_id === String(present.insertedId));
  assert.equal(presentResult.status, 'unchanged');
  const manufacturer = await db.collection('items').findOne({ _id: present.insertedId });
  assert.equal(manufacturer.barcode_id, 'MANUFACTURER-1');
});
