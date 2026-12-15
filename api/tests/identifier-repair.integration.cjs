'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const skuSchemes = require('../src/services/sku-schemes');
const repair = require('../src/services/identifier-repair');
const migration007 = require('../src/db/migrations/identifier-generation-repair');

async function memoryDb(t) {
  const server = await MongoMemoryServer.create();
  t.after(() => server.stop());
  const client = await MongoClient.connect(server.getUri());
  t.after(() => client.close());
  return client.db('identifier-repair-test');
}

function wall() {
  return { license: new ObjectId(), branch_id: new ObjectId() };
}

function contextOf(w) {
  return { licenseId: w.license, branchId: w.branch_id, userName: 'tester' };
}

async function seedBranch(db, w, identifiers) {
  await db.collection('branches').insertOne({
    _id: w.branch_id,
    license: w.license,
    branch_name: 'Test branch',
    ...(identifiers ? { inventory_internal_identifiers: identifiers } : {}),
  });
}

test('migration 007 enables generation where schemes exist and removes invalid templates', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await seedBranch(db, w, null);
  await skuSchemes.configureBusinessSchemes(db, contextOf(w), {
    defaultTemplate: '{type}-{seq:3}',
    overrides: {},
  });
  const invalidOverride = {
    _id: new ObjectId(),
    license: w.license,
    branch_id: w.branch_id,
    item_type: null,
    subcategory_id: 'readymade',
    subcategory_label: 'Readymade Store',
    template: '{type}-{colour}-{size}',
    next_seq: 4,
    active: true,
    created_date: new Date(),
  };
  await db.collection('sku_schemes').insertOne(invalidOverride);
  await migration007(db);

  const branch = await db.collection('branches').findOne({ _id: w.branch_id });
  assert.deepEqual(branch.inventory_internal_identifiers, {
    enabled: true,
    generate_sku: true,
    generate_barcode: true,
  });
  assert.equal(await db.collection('sku_schemes').findOne({ _id: invalidOverride._id }), null);
  const schemes = await db.collection('sku_schemes').find({ license: w.license }).toArray();
  assert.equal(schemes.length, 1, 'only the valid default remains');
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: schemes[0]._id });
  assert.ok((lane ? lane.next_seq : schemes[0].next_seq) >= 4);

  await db.collection('sku_schemes').updateOne({ _id: schemes[0]._id }, { $set: { template: '{brand}-{colour}' } });
  await migration007(db);
  const repaired = await db.collection('sku_schemes').findOne({ _id: schemes[0]._id });
  assert.ok(require('../src/services/sku-template').validateTemplate(repaired.template).ok);
  await migration007(db);
  assert.equal((await db.collection('sku_schemes').find({ license: w.license }).toArray()).length, 1);

  const explicit = wall();
  await seedBranch(db, explicit, { enabled: false, generate_sku: false, generate_barcode: false });
  await db.collection('sku_schemes').insertOne({
    _id: new ObjectId(), license: explicit.license, branch_id: explicit.branch_id,
    item_type: null, subcategory_id: null, template: '{type}-{seq:3}', active: true,
  });
  await migration007(db);
  assert.deepEqual(
    (await db.collection('branches').findOne({ _id: explicit.branch_id })).inventory_internal_identifiers,
    { enabled: false, generate_sku: false, generate_barcode: false },
    'an explicit opt-out is never rewritten'
  );
});

test('repair generation fills missing barcodes on existing items without touching present ones', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const items = db.collection('items');
  const noBarcode = new ObjectId();
  const hasBarcode = new ObjectId();
  await items.insertMany([
    { _id: noBarcode, license: w.license, branch_id: w.branch_id, name: 'A', itemid: 'X-001', barcode_id: '' },
    { _id: hasBarcode, license: w.license, branch_id: w.branch_id, name: 'B', itemid: 'X-002', barcode_id: '8901234567' },
  ]);
  const result = await repair.generateMissingBarcodes(db, contextOf(w), [String(noBarcode), String(hasBarcode)]);
  assert.ok(!result.error, JSON.stringify(result));
  const generated = result.results.find((r) => r.item_id === String(noBarcode));
  const unchanged = result.results.find((r) => r.item_id === String(hasBarcode));
  assert.equal(generated.status, 'generated');
  assert.match(generated.barcode, /^2\d{7}$/);
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.barcode, '8901234567');
  assert.equal((await items.findOne({ _id: noBarcode })).barcode_id, generated.barcode);
});

test('legacy integer SKUs relabel only on explicit confirmation and infer their type', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await seedBranch(db, w, { enabled: true, generate_sku: true, generate_barcode: true });
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne({
    _id: typeId,
    license: w.license,
    branch_id: w.branch_id,
    name: 'Bra',
    code: 'BRA',
  });
  await skuSchemes.configureBusinessSchemes(db, contextOf(w), {
    defaultTemplate: '{type}-{brand}-{seq:3}',
    overrides: {},
  });
  const legacy = new ObjectId();
  const typed = new ObjectId();
  await db.collection('items').insertMany([
    { _id: legacy, license: w.license, branch_id: w.branch_id, name: 'Bra White 32-C', itemid: '3', barcode_id: '', brand: 'Navy' },
    { _id: typed, license: w.license, branch_id: w.branch_id, name: 'Typed item', itemid: 'SHOP-CODE-1', barcode_id: '' },
  ]);
  const dry = await repair.relabelLegacySkus(db, contextOf(w), { confirm: false });
  assert.equal(dry.confirmed, false);
  assert.equal(dry.eligible, 1);
  assert.equal(dry.preview[0].inferred_type, 'Bra');
  assert.equal((await db.collection('items').findOne({ _id: legacy })).itemid, '3', 'a dry run writes nothing');

  const done = await repair.relabelLegacySkus(db, contextOf(w), { confirm: true });
  assert.equal(done.confirmed, true);
  const relabeled = done.results.find((r) => r.item_id === String(legacy));
  assert.equal(relabeled.status, 'relabeled');
  assert.match(relabeled.sku, /^BRA-NAVY?-?\d{3}$/i, 'scheme-rendered with inferred type: ' + relabeled.sku);
  assert.match(relabeled.barcode, /^2\d{7}$/);
  assert.equal((await db.collection('items').findOne({ _id: legacy })).itemid, relabeled.sku);
  assert.equal((await db.collection('items').findOne({ _id: typed })).itemid, 'SHOP-CODE-1', 'typed SKUs are never rewritten');
});
