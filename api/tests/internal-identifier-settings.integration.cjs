'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const settings = require('../src/services/internal-identifier-settings');

let server;
let client;
let db;
let branchId;
let license;

function req(user) {
  return {
    user,
    db,
    tenantContext: { branchId, licenseId: license },
  };
}

before(async () => {
  server = await MongoMemoryServer.create();
  client = await MongoClient.connect(server.getUri());
  db = client.db('identifier-settings-test');
});

after(async () => {
  await client.close();
  await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
  branchId = new ObjectId();
  license = new ObjectId();
  await db.collection('branches').insertOne({ _id: branchId, license, branch_name: 'Main' });
});

test('identifier consent defaults off and branch-write controls management visibility', async () => {
  const operator = { usertype: 'staff', access: { item: { read: true, write: true }, branch: { read: true } } };
  const beforeConsent = await settings.read(req(operator));
  assert.deepEqual(beforeConsent.values, { enabled: false, generate_barcode: false, generate_sku: false });
  assert.equal(beforeConsent.canManage, false);

  await db.collection('branches').updateOne(
    { _id: branchId },
    { $set: { inventory_internal_identifiers: { enabled: true, generate_sku: true, generate_barcode: true } } }
  );
  const manager = {
    usertype: 'staff',
    access: { item: { read: true }, branch: { read: true, write: true } },
  };
  const afterConsent = await settings.read(req(manager));
  assert.deepEqual(afterConsent.values, { enabled: true, generate_sku: true, generate_barcode: true });
  assert.equal(afterConsent.canManage, true);
});
