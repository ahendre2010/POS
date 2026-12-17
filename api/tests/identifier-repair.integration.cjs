'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const skuSchemes = require('../src/services/sku-schemes');
const repair = require('../src/services/identifier-repair');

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
  const repaired = await items.findOne({ _id: noBarcode });
  assert.equal(repaired.barcode_id, generated.barcode);
  assert.equal(repaired.identifier_provenance.barcode, 'generated-internal');
});


test('barcode repair rejects an empty or oversized explicit item list as a client error', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await assert.rejects(
    repair.generateMissingBarcodes(db, contextOf(w), []),
    (error) => error.statusCode === 400 && /Choose the items/.test(error.message)
  );
  const ids = Array.from({ length: 201 }, () => String(new ObjectId()));
  await assert.rejects(
    repair.generateMissingBarcodes(db, contextOf(w), ids),
    (error) => error.statusCode === 400 && /At most 200/.test(error.message)
  );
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
  const padded = new ObjectId();
  await db.collection('items').insertMany([
    { _id: legacy, license: w.license, branch_id: w.branch_id, name: 'Bra White 32-C', itemid: '3', barcode_id: '', brand: 'Navy' },
    { _id: typed, license: w.license, branch_id: w.branch_id, name: 'Typed item', itemid: 'SHOP-CODE-1', barcode_id: '' },
    {
      _id: padded,
      license: w.license,
      branch_id: w.branch_id,
      name: 'Bra Already Sequenced',
      itemid: '001',
      barcode_id: '',
      identifier_provenance: { sku: 'generated-internal' },
    },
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
  const legacyAfter = await db.collection('items').findOne({ _id: legacy });
  assert.equal(legacyAfter.itemid, relabeled.sku);
  assert.equal(legacyAfter.identifier_provenance.sku, 'generated-internal');
  assert.equal(legacyAfter.identifier_provenance.barcode, 'generated-internal');
  assert.equal((await db.collection('items').findOne({ _id: typed })).itemid, 'SHOP-CODE-1', 'typed SKUs are never rewritten');
  assert.equal((await db.collection('items').findOne({ _id: padded })).itemid, '001', 'zero-padded sequence or operator SKUs are not legacy fallback rows');
});
