const test = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('../api/node_modules/mongodb-memory-server');
const { MongoClient, ObjectId } = require('../api/node_modules/mongodb');

/*
 * Regression coverage for the identifier-generation chain, end to end:
 *
 *  - intake commit must produce SCHEME-rendered SKUs and internal barcodes,
 *    never the legacy integer fallback ("SKU 3", blank barcode);
 *  - a stored scheme template that fails validation can never win
 *    generation over a valid default;
 *  - migration 007 enables generation where schemes exist and removes
 *    invalid legacy templates;
 *  - overrides can be removed, the business default cannot;
 *  - repair generation fills missing barcodes on existing items and
 *    relabels legacy integer SKUs only on explicit confirmation.
 *
 * Everything runs against a disposable in-memory MongoDB; the write paths
 * under test are the shipped services, not reimplementations.
 */

const skuSchemes = require('../api/src/services/sku-schemes');
const intakeBatches = require('../api/src/services/item-intake-batches');
const repair = require('../api/src/services/identifier-repair');
const migration007 = require('../api/src/db/migrations/identifier-generation-repair');
const BaseModel = require('../api/src/models/base.model');

/*
 * The services under test construct repositories whose BaseModel opens its
 * own process-wide MongoClient against whatever MONGODB_URI holds at that
 * moment. Left pointing at the .env/default URI, every test pays a full
 * server-selection timeout on a machine with nothing listening there, and
 * the open client keeps the event loop - and so this test process - alive
 * forever. Point it at the test's own disposable server and close the
 * static connection when the test is done.
 */
function pointBaseModelAt(t, uri) {
  const previousUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = uri;
  t.after(async () => {
    await BaseModel.closeConnection();
    if (previousUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousUri;
  });
}

/*
 * t.after hooks run in registration order, and the memory server must be the
 * LAST thing torn down. Stop it first and mongoose/driver clients closing
 * afterwards are closing against a dead server - server selection then burns
 * the full 30s serverSelectionTimeoutMS inside disconnect(), nondeterministically,
 * depending on where the topology monitor happens to be in its round.
 */
async function memoryDb(t) {
  const server = await MongoMemoryServer.create();
  const uri = server.getUri('genchaintest');
  pointBaseModelAt(t, uri);
  const client = await MongoClient.connect(uri);
  t.after(() => client.close());
  t.after(() => server.stop());
  return client.db('genchaintest');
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

test('intake commit generates a scheme SKU and an internal barcode, never an integer fallback', async (t) => {
  /* The write path inside the repository is mongoose-backed, so this test
     points both the native driver and mongoose at the same disposable
     server rather than mocking the funnel the proof is about. */
  const server = await MongoMemoryServer.create();
  const uri = server.getUri('genchaintest');
  pointBaseModelAt(t, uri);
  const mongoose = require('../api/node_modules/mongoose');
  await mongoose.connect(uri);
  t.after(() => mongoose.disconnect());
  const client = await MongoClient.connect(uri);
  t.after(() => client.close());
  /* Registered last because t.after hooks run in registration order: the
     server must outlive every client closing against it. */
  t.after(() => server.stop());
  const db = client.db('genchaintest');
  const w = wall();
  await seedBranch(db, w, { enabled: true, generate_sku: true, generate_barcode: true });
  await skuSchemes.configureBusinessSchemes(db, contextOf(w), {
    defaultTemplate: '{type}-{brand}-{seq:3}',
    overrides: {},
  });
  const result = await intakeBatches.createBatch(
    [
      {
        row_key: 'row-1',
        name: 'Cotton Shirt',
        selling_price: 499,
        cost_price: 300,
        generate: { sku: true, barcode: true },
        attributes: { brand: 'Navy' },
      },
    ],
    contextOf(w),
    { batchId: 'batch-test-1' }
  );
  assert.equal(result.status, 'created', JSON.stringify(result.rows));
  const row = result.rows[0];
  assert.equal(row.status, 'created');
  assert.match(row.itemid, /-NAVY?-?\d{3}$|^NAVY-\d{3}$|^[A-Z0-9-]*\d{3}$/, 'the SKU is scheme-rendered, not a bare integer: ' + row.itemid);
  assert.ok(!/^[0-9]{1,7}$/.test(row.itemid), 'the integer fallback never appears: ' + row.itemid);
  assert.match(row.barcode_id, /^2\d{7}$/, 'the barcode is an internal 2-prefix value: ' + row.barcode_id);
  const item = await db.collection('items').findOne({ _id: new ObjectId(row.item_id) });
  assert.equal(item.itemid, row.itemid);
  assert.equal(item.barcode_id, row.barcode_id);
});

test('generation skips an invalid override template and renders from the valid business default', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const context = contextOf(w);
  await skuSchemes.configureBusinessSchemes(db, context, {
    defaultTemplate: '{type}-{seq:3}',
    overrides: {},
  });
  /* A legacy invalid override, written straight into the collection the way
     migration-006-era rows actually look: no {seq} segment at all. */
  await db.collection('sku_schemes').insertOne({
    _id: new ObjectId(),
    license: w.license,
    branch_id: w.branch_id,
    item_type: null,
    subcategory_id: 'inner-wear',
    subcategory_label: 'Inner Wear',
    template: '{type}-{colour}-{size}',
    next_seq: 1,
    active: true,
    created_date: new Date(),
  });
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne({
    _id: typeId,
    license: w.license,
    branch_id: w.branch_id,
    name: 'Vest',
    code: 'VST',
    subcategory_id: 'inner-wear',
    subcategory_label: 'Inner Wear',
  });
  const rendered = await skuSchemes.generateSku(db, context, { itemType: String(typeId), attributes: {} });
  assert.match(rendered.sku, /^VST-?\d{3}$/i, 'the valid default renders, not the colliding override: ' + rendered.sku);
});

test('migration 007 enables generation where schemes exist and removes invalid templates', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await seedBranch(db, w, null); // provisioned before generation existed: no policy at all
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
  const gone = await db.collection('sku_schemes').findOne({ _id: invalidOverride._id });
  assert.equal(gone, null, 'the invalid override is removed');
  const schemes = await db.collection('sku_schemes').find({ license: w.license }).toArray();
  assert.equal(schemes.length, 1, 'only the valid default remains');
  /* The default lane inherits the override's high-water mark so a number the
     override already printed cannot be re-handed where the templates overlap. */
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: schemes[0]._id });
  assert.ok((lane ? lane.next_seq : schemes[0].next_seq) >= 4);

  /* An invalid business default is repaired, not deleted - exactly one must exist. */
  await db.collection('sku_schemes').updateOne({ _id: schemes[0]._id }, { $set: { template: '{brand}-{colour}' } });
  await migration007(db);
  const repaired = await db.collection('sku_schemes').findOne({ _id: schemes[0]._id });
  assert.ok(require('../api/src/services/sku-template').validateTemplate(repaired.template).ok, 'the default template is valid again: ' + repaired.template);

  /* A second run is a no-op, not a new adventure. */
  await migration007(db);
  assert.equal((await db.collection('sku_schemes').find({ license: w.license }).toArray()).length, 1);
});

function schemeRequest(db, w, id) {
  return {
    user: { permissions: null, role: 'owner' },
    params: { id: String(id) },
    body: {},
    db,
  };
}

test('an override can be removed but the business default cannot', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const context = contextOf(w);
  await db.collection('item_types').insertOne({
    _id: new ObjectId(),
    license: w.license,
    branch_id: w.branch_id,
    name: 'Vest',
    code: 'VST',
    subcategory_id: 'inner-wear',
    subcategory_label: 'Inner Wear',
  });
  await skuSchemes.configureBusinessSchemes(db, context, {
    defaultTemplate: '{type}-{seq:3}',
    overrides: { 'inner-wear': '{type}-{brand}-{seq:4}' },
  });
  const rows = await db.collection('sku_schemes').find({ license: w.license }).toArray();
  const override = rows.find((r) => r.subcategory_id === 'inner-wear');
  const branchDefault = rows.find((r) => !r.item_type && !r.subcategory_id);
  assert.ok(override && branchDefault);

  const branchAccess = require('../api/src/utils/branch-access');
  const allowed = t.mock.method(branchAccess, 'allowed', () => true);
  t.mock.method(branchAccess, 'context', async () => ({ branchId: w.branch_id, license: w.license }));

  await assert.rejects(
    skuSchemes.remove(schemeRequest(db, w, branchDefault._id)),
    /business default cannot be removed/i
  );
  const result = await skuSchemes.remove(schemeRequest(db, w, override._id));
  assert.equal(result.removed.id, String(override._id));
  const removed = await db.collection('sku_schemes').findOne({ _id: override._id });
  assert.equal(removed.del_status, 1, 'synced schemes tombstone rather than disappearing silently');
  assert.equal(removed.active, false);
  assert.ok(await db.collection('sku_schemes').findOne({ _id: branchDefault._id }), 'the default survives');
});

test('repair generation fills missing barcodes on reviewed legacy items without touching present ones', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const items = db.collection('items');
  const noBarcode = new ObjectId();
  const hasBarcode = new ObjectId();
  await items.insertMany([
    { _id: noBarcode, license: w.license, branch_id: w.branch_id, name: 'A', itemid: '101', barcode_id: '' },
    { _id: hasBarcode, license: w.license, branch_id: w.branch_id, name: 'B', itemid: '102', barcode_id: '8901234567' },
  ]);
  const result = await repair.relabelLegacySkus(db, contextOf(w), {
    confirm: true,
    decisions: [String(noBarcode), String(hasBarcode)].map((item_id) => ({
      item_id,
      relabel_sku: false,
      fill_barcode: true,
    })),
  });
  const generated = result.results.find((r) => r.item_id === String(noBarcode));
  const unchanged = result.results.find((r) => r.item_id === String(hasBarcode));
  assert.equal(generated.status, 'repaired');
  assert.equal(generated.barcode_status, 'generated');
  assert.match(generated.barcode, /^2\d{7}$/);
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.barcode_status, 'unchanged');
  const after = await items.findOne({ _id: noBarcode });
  assert.equal(after.barcode_id, generated.barcode, 'the barcode is really written onto the item');
  assert.equal((await items.findOne({ _id: hasBarcode })).barcode_id, '8901234567');
});

test('legacy integer SKUs relabel only on explicit confirmation', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  await seedBranch(db, w, { enabled: true, generate_sku: true, generate_barcode: true });
  await db.collection('item_types').insertOne({
    _id: new ObjectId(),
    license: w.license,
    branch_id: w.branch_id,
    name: 'Legacy',
    code: 'LGC',
    subcategory_id: 'legacy-goods',
    subcategory_label: 'Legacy Goods',
  });
  await skuSchemes.configureBusinessSchemes(db, contextOf(w), {
    defaultTemplate: '{brand}-{seq:3}',
    overrides: {},
  });
  const legacy = new ObjectId();
  const typed = new ObjectId();
  await db.collection('items').insertMany([
    { _id: legacy, license: w.license, branch_id: w.branch_id, name: 'Legacy item', itemid: '3', barcode_id: '', brand: 'Navy' },
    { _id: typed, license: w.license, branch_id: w.branch_id, name: 'Typed item', itemid: 'SHOP-CODE-1', barcode_id: '' },
  ]);
  const dry = await repair.relabelLegacySkus(db, contextOf(w), { confirm: false });
  assert.equal(dry.confirmed, false);
  assert.equal(dry.eligible, 1, 'only the integer fallback qualifies, never operator-typed codes');
  assert.equal((await db.collection('items').findOne({ _id: legacy })).itemid, '3', 'a dry run writes nothing');

  const done = await repair.relabelLegacySkus(db, contextOf(w), { confirm: true });
  assert.equal(done.confirmed, true);
  const relabeled = done.results.find((r) => r.item_id === String(legacy));
  assert.equal(relabeled.status, 'relabeled');
  assert.ok(!/^[0-9]{1,7}$/.test(relabeled.sku), 'the new SKU is scheme-rendered: ' + relabeled.sku);
  assert.match(relabeled.barcode, /^2\d{7}$/, 'the missing barcode is filled in the same pass');
  const after = await db.collection('items').findOne({ _id: legacy });
  assert.equal(after.itemid, relabeled.sku);
  assert.equal((await db.collection('items').findOne({ _id: typed })).itemid, 'SHOP-CODE-1', 'typed SKUs are never rewritten');
});
