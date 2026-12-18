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

test('numeric SKU repair previews decisions and protects valid operator codes', async (t) => {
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
  const paddedGenerated = new ObjectId();
  const paddedOperator = new ObjectId();
  await db.collection('items').insertMany([
    { _id: typed, license: w.license, branch_id: w.branch_id, name: 'Typed item', itemid: 'SHOP-CODE-1', barcode_id: '' },
    {
      _id: paddedGenerated,
      license: w.license,
      branch_id: w.branch_id,
      name: 'Production Verify Blank Codes',
      itemid: '001',
      barcode_id: '',
      identifier_provenance: { sku: 'generated-internal' },
    },
    {
      _id: paddedOperator,
      license: w.license,
      branch_id: w.branch_id,
      name: 'Operator Padded Code',
      itemid: '002',
      barcode_id: '',
      identifier_provenance: { sku: 'operator' },
    },
  ]);
  await db.collection('items').insertOne({ _id: legacy, license: w.license, branch_id: w.branch_id, name: 'Bra White 32-C', itemid: '3', barcode_id: '', brand: 'Navy' });
  const lanesBefore = await db.collection('sku_scheme_counters').find({}).sort({ _id: 1 }).toArray();
  const dry = await repair.relabelLegacySkus(db, contextOf(w), { confirm: false });
  assert.equal(dry.confirmed, false);
  assert.equal(dry.eligible, 2, 'bare legacy plus provenance-generated typeless numerics are reviewable');
  const legacyPreview = dry.preview.find((row) => row.item_id === String(legacy));
  const generatedPreview = dry.preview.find((row) => row.item_id === String(paddedGenerated));
  assert.equal(legacyPreview.inferred_type, 'Bra');
  assert.equal(legacyPreview.typeless, false);
  assert.match(legacyPreview.expected_sku, /^BRA-NAVY-\d{3}$/);
  const expectedLegacySku = legacyPreview.expected_sku;
  assert.equal(legacyPreview.has_barcode, false);
  assert.equal(generatedPreview.typeless, true);
  assert.equal(generatedPreview.system_generated, true);
  assert.equal(generatedPreview.expected_sku, '', 'a typeless row must not receive another meaningless numeric render');
  assert.match(generatedPreview.preview_error, /No item type could be inferred/);
  assert.equal(dry.preview.some((row) => row.item_id === String(paddedOperator)), false, 'operator padded codes are valid identifiers');
  assert.equal((await db.collection('items').findOne({ _id: legacy })).itemid, '3', 'a dry run writes no item');
  assert.deepEqual(
    await db.collection('sku_scheme_counters').find({}).toArray(),
    lanesBefore,
    'a dry run neither increments nor reserves sequence lanes'
  );

  const typelessGenerated = await repair.relabelLegacySkus(db, contextOf(w), {
    confirm: true,
    decisions: [
      { item_id: String(paddedGenerated), relabel_sku: true, sku_mode: 'generated', fill_barcode: false },
    ],
  });
  const typelessFailure = typelessGenerated.results.find((r) => r.item_id === String(paddedGenerated));
  assert.equal(typelessFailure.status, 'failed');
  assert.match(typelessFailure.message, /No item type could be inferred/);
  assert.equal((await db.collection('items').findOne({ _id: paddedGenerated })).itemid, '001', 'a typeless generated numeric is not replaced by another one');
  assert.deepEqual(
    (await db.collection('sku_scheme_counters').find({}).sort({ _id: 1 }).toArray()).map((lane) => lane.next_seq),
    lanesBefore.map((lane) => lane.next_seq),
    'the refused typeless generation does not consume a real sequence lane'
  );

  const done = await repair.relabelLegacySkus(db, contextOf(w), {
    confirm: true,
    decisions: [
      { item_id: String(legacy), relabel_sku: true, sku_mode: 'generated', fill_barcode: true },
      { item_id: String(paddedGenerated), relabel_sku: true, sku_mode: 'manual', sku: 'MANUAL-BRA-34B', fill_barcode: false },
    ],
  });
  assert.equal(done.confirmed, true);
  const relabeled = done.results.find((r) => r.item_id === String(legacy));
  assert.equal(relabeled.status, 'relabeled');
  assert.equal(relabeled.sku, expectedLegacySku, 'without concurrent writes, apply uses the exact SKU the review showed');
  assert.match(relabeled.sku, /^BRA-NAVY-\d{3}$/);
  assert.match(relabeled.barcode, /^2\d{7}$/);
  const manual = done.results.find((r) => r.item_id === String(paddedGenerated));
  assert.equal(manual.status, 'relabeled');
  assert.equal(manual.sku, 'MANUAL-BRA-34B');
  assert.equal(manual.sku_action, 'manual');

  const legacyAfter = await db.collection('items').findOne({ _id: legacy });
  assert.equal(legacyAfter.itemid, relabeled.sku);
  assert.equal(legacyAfter.identifier_provenance.sku, 'generated-internal');
  assert.equal(legacyAfter.identifier_provenance.barcode, 'generated-internal');
  const generatedAfter = await db.collection('items').findOne({ _id: paddedGenerated });
  assert.equal(generatedAfter.itemid, 'MANUAL-BRA-34B');
  assert.equal(generatedAfter.identifier_provenance.sku, 'operator');
  assert.equal(generatedAfter.barcode_id || '', '', 'the operator can fill no barcode when unchecked');
  assert.equal((await db.collection('items').findOne({ _id: typed })).itemid, 'SHOP-CODE-1', 'typed SKUs are never rewritten');
  assert.equal((await db.collection('items').findOne({ _id: paddedOperator })).itemid, '002', 'operator padded SKUs are never rewritten');
});

test('a row can skip SKU relabeling while still filling only its missing barcode', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await seedBranch(db, w);
  const barcodeOnly = new ObjectId();
  const completelySkipped = new ObjectId();
  await db.collection('items').insertMany([
    { _id: barcodeOnly, license: w.license, branch_id: w.branch_id, name: 'Legacy barcode only', itemid: '7', barcode_id: '' },
    { _id: completelySkipped, license: w.license, branch_id: w.branch_id, name: 'Legacy untouched', itemid: '8', barcode_id: '' },
  ]);
  const done = await repair.relabelLegacySkus(db, contextOf(w), {
    confirm: true,
    decisions: [
      { item_id: String(barcodeOnly), relabel_sku: false, fill_barcode: true },
      { item_id: String(completelySkipped), relabel_sku: false, fill_barcode: false },
    ],
  });
  const repaired = done.results.find((row) => row.item_id === String(barcodeOnly));
  const skipped = done.results.find((row) => row.item_id === String(completelySkipped));
  assert.equal(repaired.status, 'repaired');
  assert.equal(repaired.sku, '7');
  assert.equal(repaired.sku_action, 'skipped');
  assert.match(repaired.barcode, /^2\d{7}$/);
  assert.equal(skipped.status, 'skipped');
  assert.equal((await db.collection('items').findOne({ _id: barcodeOnly })).itemid, '7');
  assert.match((await db.collection('items').findOne({ _id: barcodeOnly })).barcode_id, /^2\d{7}$/);
  assert.equal((await db.collection('items').findOne({ _id: completelySkipped })).barcode_id || '', '');
});

test('manual replacement SKUs must be unique in the branch and batch', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await seedBranch(db, w);
  const existing = new ObjectId();
  const first = new ObjectId();
  const second = new ObjectId();
  await db.collection('items').insertMany([
    { _id: existing, license: w.license, branch_id: w.branch_id, name: 'Existing', itemid: 'TAKEN-1', barcode_id: '123' },
    { _id: first, license: w.license, branch_id: w.branch_id, name: 'First legacy', itemid: '4', barcode_id: '123' },
    { _id: second, license: w.license, branch_id: w.branch_id, name: 'Second legacy', itemid: '5', barcode_id: '123' },
  ]);
  const conflict = await repair.relabelLegacySkus(db, contextOf(w), {
    confirm: true,
    decisions: [{ item_id: String(first), relabel_sku: true, sku_mode: 'manual', sku: 'TAKEN-1', fill_barcode: false }],
  });
  const failed = conflict.results.find((row) => row.item_id === String(first));
  assert.equal(failed.status, 'failed');
  assert.match(failed.message, /already used/);
  assert.equal((await db.collection('items').findOne({ _id: first })).itemid, '4');

  const duplicate = await repair.relabelLegacySkus(db, contextOf(w), {
    confirm: true,
    decisions: [
      { item_id: String(first), relabel_sku: true, sku_mode: 'manual', sku: 'NEW-CODE', fill_barcode: false },
      { item_id: String(second), relabel_sku: true, sku_mode: 'manual', sku: 'NEW-CODE', fill_barcode: false },
    ],
  });
  assert.equal(duplicate.results.find((row) => row.item_id === String(first)).status, 'relabeled');
  const duplicateFailure = duplicate.results.find((row) => row.item_id === String(second));
  assert.equal(duplicateFailure.status, 'failed');
  assert.match(duplicateFailure.message, /used twice|already used/);
  assert.equal((await db.collection('items').findOne({ _id: second })).itemid, '5');
});
