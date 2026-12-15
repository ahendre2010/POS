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

function req(user, body) {
  return {
    user,
    body,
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

test('identifier consent defaults off, saves explicitly, and is readable by item operators', async () => {
  const operator = { usertype: 'staff', access: { item: { read: true, write: true }, branch: { read: true } } };
  const beforeConsent = await settings.read(req(operator));
  assert.deepEqual(beforeConsent.values, { enabled: false, generate_barcode: false, generate_sku: false });
  assert.equal(beforeConsent.canManage, false);

  await assert.rejects(
    settings.save(req(operator, { enabled: true, generate_sku: true, generate_barcode: true })),
    /administrator/
  );

  const manager = {
    usertype: 'staff',
    access: { item: { read: true }, branch: { read: true, write: true } },
  };
  const saved = await settings.save(req(manager, { enabled: true, generate_sku: true, generate_barcode: true }));
  assert.deepEqual(saved.values, { enabled: true, generate_sku: true, generate_barcode: true });
  const branch = await db.collection('branches').findOne({ _id: branchId });
  assert.deepEqual(branch.inventory_internal_identifiers, saved.values);

  const afterConsent = await settings.read(req(operator));
  assert.deepEqual(afterConsent.values, saved.values);
});

test('a partial or malformed write is normalized rather than inventing consent', async () => {
  const manager = { usertype: 'owner' };
  const saved = await settings.save(req(manager, { enabled: true, generate_sku: 'yes', generate_barcode: 1 }));
  assert.deepEqual(saved.values, { enabled: true, generate_sku: false, generate_barcode: false });
  await assert.rejects(settings.save(req(manager, null)), /object/);
});
