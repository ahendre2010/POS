const test = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('../api/node_modules/mongodb-memory-server');
const { MongoClient, ObjectId } = require('../api/node_modules/mongodb');
const controller = require('../api/src/controllers/setup.controller');

/*
 * BC-008: delete-if-unused for catalog item types. The guard is the live
 * usage count inside the write lock: zero references deletes (tombstone,
 * override deactivated), one or more refuses with HTTP 409 naming the count.
 * References are both explicit item_type fields and the leading-name-token
 * inference intake naming establishes ("Bra White 32-C" references "Bra").
 */

async function memoryDb(t) {
  const server = await MongoMemoryServer.create();
  t.after(() => server.stop());
  const client = await MongoClient.connect(server.getUri());
  t.after(() => client.close());
  return client.db('itemtypedeletetest');
}

function reqFor(db, w, { params, user } = {}) {
  return {
    db,
    params: params || {},
    user: user || { usertype: 'admin', access: {} },
    tenantContext: { branchId: String(w.branch_id), licenseId: String(w.license), branchName: 'Main' },
  };
}

function resCapture() {
  return {
    payload: null,
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.payload = value; return this; },
  };
}

async function seedType(db, w, name, code) {
  const id = new ObjectId();
  await db.collection('item_types').insertOne({
    _id: id,
    license: w.license,
    branch_id: w.branch_id,
    name,
    code,
    del_status: 0,
  });
  return id;
}

function wall() {
  return { license: new ObjectId(), branch_id: new ObjectId() };
}

test('BC-008: an unused item type deletes cleanly', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Camisole', 'CAM');
  await db.collection('item_types').updateOne({ _id: typeId }, { $set: { updated_date: new Date('2020-01-01T00:00:00.000Z') } });
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.payload.type, 'success');
  const row = await db.collection('item_types').findOne({ _id: typeId });
  assert.equal(row.del_status, 1, 'tombstoned, never hard-deleted, so sync propagates');
  assert.ok(row.updated_date > new Date('2020-01-01T00:00:00.000Z'), 'the tombstone advances the sync checkpoint');
  assert.ok(row.deleted_date instanceof Date, 'the tombstone carries deletion metadata');
});

test('BC-008: a type referenced by items through the intake naming convention is refused with the count', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Bra', 'BRA');
  await db.collection('items').insertMany([
    { license: w.license, branch_id: w.branch_id, branch_access: [{ branch_id: w.branch_id }], name: 'Bra Amanté White 32-C', itemid: 'BRAAMNWH32C001', del_status: 0 },
    { license: w.license, branch_id: w.branch_id, branch_access: [{ branch_id: w.branch_id }], name: 'Bra Black 34-B', itemid: 'BRA-BK-34B-002', del_status: 0 },
    { license: w.license, branch_id: w.branch_id, branch_access: [{ branch_id: w.branch_id }], name: 'Bralette Navy M', itemid: 'X-1', del_status: 0 },
  ]);
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.statusCode, 409, 'in-use deletion is a conflict, not a silent success');
  assert.match(res.payload.message, /2 items/, 'the refusal names the live count');
  const row = await db.collection('item_types').findOne({ _id: typeId });
  assert.equal(row.del_status, 0, 'the in-use type survives untouched');
});

test('BC-008: explicit item_type references count even when the name does not start with the type', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Kurta', 'KUR');
  await db.collection('items').insertOne({
    license: w.license,
    branch_id: w.branch_id,
    branch_access: [{ branch_id: w.branch_id }],
    name: 'Festive special',
    item_type: String(typeId),
    itemid: 'K-1',
    del_status: 0,
  });
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.statusCode, 409);
  assert.match(res.payload.message, /1 item[^s]/);
});

test('BC-008: GET item-types reports the usage count per type', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const used = await seedType(db, w, 'Shirt', 'SHT');
  const unused = await seedType(db, w, 'Camisole', 'CAM');
  await db.collection('items').insertOne({
    license: w.license,
    branch_id: w.branch_id,
    branch_access: [{ branch_id: w.branch_id }],
    name: 'Shirt Peter England Olive 40',
    itemid: 'SHT-1',
    del_status: 0,
  });
  const res = resCapture();
  await controller.itemTypes(reqFor(db, w), res);
  assert.equal(res.payload.type, 'success');
  const byId = Object.fromEntries(res.payload.data.map((row) => [row._id, row]));
  assert.equal(byId[String(used)].usage_count, 1);
  assert.equal(byId[String(unused)].usage_count, 0);
});

test('BC-008: deletion requires branch write permission and never cascades to items', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Dupatta', 'DUP');
  const denied = resCapture();
  await controller.deleteItemType(
    reqFor(db, w, { params: { id: String(typeId) }, user: { usertype: 'staff', access: { branch: { read: true, write: false } } } }),
    denied
  );
  assert.equal(denied.statusCode, 403);
  /* Even an unused type deletion never touches the items collection. */
  await db.collection('items').insertOne({
    license: w.license,
    branch_id: w.branch_id,
    branch_access: [{ branch_id: w.branch_id }],
    name: 'Unrelated item',
    itemid: 'U-1',
    del_status: 0,
  });
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.payload.type, 'success');
  assert.equal(await db.collection('items').countDocuments({ del_status: { $nin: [1, '1', true] } }), 1, 'no item is ever cascade-deleted');
});

test('BC-008: a deleted type is seedable again - catalog presence only counts active rows', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Bra', 'BRA');
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.payload.type, 'success');
  /* The catalog annotation keys on active rows, so the tombstoned type no
     longer counts as present: the subcategory can offer it again without
     any automatic reseeding. */
  const active = await db.collection('item_types').countDocuments({
    license: w.license,
    branch_id: w.branch_id,
    del_status: { $nin: [1, '1', true] },
  });
  assert.equal(active, 0);
});

test('BC-008: usage counting has no 100000-row cap - a reference after the old cap still blocks deletion', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Bra', 'BRA');
  /* 100,000 non-matching rows followed by the one live reference. The old
     implementation materialized only `.limit(100000)` rows and would report
     zero here. Bulk insertion keeps this regression inexpensive while proving
     the delete guard now asks MongoDB for the exact count. */
  for (let batch = 0; batch < 20; batch += 1) {
    const rows = [];
    for (let index = 0; index < 5000; index += 1) {
      rows.push({
        license: w.license,
        branch_id: w.branch_id,
        branch_access: [{ branch_id: w.branch_id }],
        name: `Other ${batch}-${index}`,
        del_status: 0,
      });
    }
    await db.collection('items').insertMany(rows);
  }
  await db.collection('items').insertOne({
    license: w.license,
    branch_id: w.branch_id,
    branch_access: [{ branch_id: w.branch_id }],
    name: 'Bra reference after the old cap',
    del_status: 0,
  });
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.statusCode, 409);
  assert.match(res.payload.message, /1 item[^s]/);
});

test('BC-008: legacy string-encoded license and branch references still count within the same validated scope', async (t) => {
  const db = await memoryDb(t);
  const w = wall();
  const typeId = await seedType(db, w, 'Saree', 'SAR');
  await db.collection('items').insertOne({
    license: String(w.license),
    branch_id: String(w.branch_id),
    branch_access: [{ branch_id: String(w.branch_id) }],
    name: 'Saree Legacy Row',
    del_status: 0,
  });
  const res = resCapture();
  await controller.deleteItemType(reqFor(db, w, { params: { id: String(typeId) } }), res);
  assert.equal(res.statusCode, 409);
  assert.match(res.payload.message, /1 item[^s]/);
});
