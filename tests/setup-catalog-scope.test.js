const test = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('../api/node_modules/mongodb-memory-server');
const { MongoClient, ObjectId } = require('../api/node_modules/mongodb');
const controller = require('../api/src/controllers/setup.controller');
const catalog = require('../api/src/services/business-catalog');

/* Tenant and branch are the security wall around catalog configuration. These
   tests exercise the exact denial and isolation cases rather than inferring
   them from a query shape: another license, another branch, and a malformed or
   absent context must all receive no catalog rows and cause no writes. */

async function memoryDb(t) {
  const server = await MongoMemoryServer.create();
  t.after(() => server.stop());
  const client = await MongoClient.connect(server.getUri());
  t.after(() => client.close());
  return client.db('catalogscopetest');
}

function resCapture() {
  return {
    payload: null,
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.payload = value; return this; },
  };
}

function reqFor(db, scope, overrides = {}) {
  return {
    db,
    user: { usertype: 'admin', access: {} },
    tenantContext: scope
      ? { branchId: String(scope.branch), licenseId: String(scope.license), branchName: 'Scoped' }
      : undefined,
    ...overrides,
  };
}

function scope() {
  return { license: new ObjectId(), branch: new ObjectId() };
}

async function insertType(db, sc, name) {
  const id = new ObjectId();
  await db.collection('item_types').insertOne({
    _id: id,
    license: sc.license,
    branch_id: sc.branch,
    name,
    code: name.slice(0, 3).toUpperCase(),
    del_status: 0,
  });
  return id;
}

test('item type reads are isolated across licenses and branches', async (t) => {
  const db = await memoryDb(t);
  const a = scope();
  const sameBranchOtherLicense = { license: new ObjectId(), branch: a.branch };
  const sameLicenseOtherBranch = { license: a.license, branch: new ObjectId() };
  await insertType(db, a, 'Scoped Kurta');
  await insertType(db, sameBranchOtherLicense, 'Other License Type');
  await insertType(db, sameLicenseOtherBranch, 'Other Branch Type');

  const own = resCapture();
  await controller.itemTypes(reqFor(db, a), own);
  assert.equal(own.payload.type, 'success');
  assert.deepEqual(own.payload.data.map((row) => row.name), ['Scoped Kurta']);

  for (const [label, foreign] of [
    ['license', sameBranchOtherLicense],
    ['branch', sameLicenseOtherBranch],
  ]) {
    const res = resCapture();
    await controller.itemTypes(reqFor(db, foreign), res);
    assert.equal(res.payload.type, 'success');
    const names = res.payload.data.map((row) => row.name);
    assert.ok(!names.includes('Scoped Kurta'), `a foreign ${label} receives no rows from the original scope`);
    assert.equal(names.length, 1, `the foreign ${label} still sees its own scope`);
  }
});

test('item type deletes cannot cross a branch or license wall', async (t) => {
  const db = await memoryDb(t);
  const a = scope();
  const id = await insertType(db, a, 'Protected Type');
  for (const foreign of [
    { license: a.license, branch: new ObjectId() },
    { license: new ObjectId(), branch: a.branch },
  ]) {
    const res = resCapture();
    await controller.deleteItemType(reqFor(db, foreign, { params: { id: String(id) } }), res);
    assert.equal(res.statusCode, 404);
  }
  const row = await db.collection('item_types').findOne({ _id: id });
  assert.equal(row.del_status, 0, 'foreign-scope delete attempts leave the row active');
});

test('missing or malformed tenant context fails closed for catalog writes and item-type reads', async (t) => {
  const db = await memoryDb(t);
  for (const tenantContext of [undefined, {}, { branchId: 'not-an-objectid', licenseId: String(new ObjectId()) }]) {
    const write = resCapture();
    await controller.seedCatalog(
      { db, user: { usertype: 'admin', access: {} }, tenantContext, body: { subcategories: ['organic-food'] } },
      write
    );
    assert.equal(write.statusCode, 403);
    const read = resCapture();
    await controller.itemTypes(
      { db, user: { usertype: 'admin', access: {} }, tenantContext },
      read
    );
    assert.equal(read.statusCode, 403);
  }
  assert.equal(await db.collection('item_types').countDocuments(), 0, 'no widened write occurred');
});

test('the seeding service itself refuses an incomplete scope before writing', async (t) => {
  const db = await memoryDb(t);
  for (const context of [
    {},
    { licenseId: String(new ObjectId()) },
    { branchId: String(new ObjectId()) },
    { licenseId: 'bad', branchId: String(new ObjectId()) },
  ]) {
    const result = await catalog.applyCatalog(db, ['organic-food'], context);
    assert.equal(result.status, false);
  }
  assert.equal(await db.collection('categories').countDocuments(), 0);
  assert.equal(await db.collection('variants').countDocuments(), 0);
  assert.equal(await db.collection('item_types').countDocuments(), 0);
});

test('branch item types require branch read, while the static catalog menu remains broadly readable', async (t) => {
  const db = await memoryDb(t);
  const sc = scope();
  await insertType(db, sc, 'Permissioned Type');
  const staff = (branchRead) => ({
    usertype: 'staff',
    access: { branch: { read: branchRead, write: false, delete: false } },
  });

  const denied = resCapture();
  await controller.itemTypes(reqFor(db, sc, { user: staff(false) }), denied);
  assert.equal(denied.statusCode, 403);
  assert.match(denied.payload.message, /permission/i);

  const granted = resCapture();
  await controller.itemTypes(reqFor(db, sc, { user: staff(true) }), granted);
  assert.equal(granted.payload.type, 'success');
  assert.deepEqual(granted.payload.data.map((row) => row.name), ['Permissioned Type']);

  /* The catalog taxonomy is static reference data and remains available so an
     operator can inspect verticals; only the branch's own item-type rows and
     usage counts are behind branch read. */
  const menu = await new Promise((resolve) => {
    controller.catalogMenu(reqFor(db, sc, { user: staff(false) }), {
      json: resolve,
      status: () => ({ json: resolve }),
    });
  });
  assert.equal(menu.type, 'success');
  assert.ok(Array.isArray(menu.data.verticals));
  const organic = menu.data.verticals.flatMap((vertical) => vertical.subcategories).find((sub) => sub.id === 'organic-food');
  assert.equal(organic.seeded, undefined, 'branch presence annotations do not leak without branch read');
});

test('successful catalog seeding materializes the checkpoint-visible default SKU scheme in the same write path', async (t) => {
  const db = await memoryDb(t);
  const sc = scope();
  await db.collection('branches').insertOne({ _id: sc.branch, license: sc.license, branch_name: 'Scoped' });
  const res = resCapture();
  await controller.seedCatalog(
    reqFor(db, sc, { body: { subcategories: ['organic-food'] } }),
    res
  );
  assert.equal(res.payload.type, 'success');
  assert.ok(await db.collection('item_types').countDocuments({ license: sc.license, branch_id: sc.branch }) > 0);
  const schemes = await db.collection('sku_schemes').find({ license: sc.license, branch_id: sc.branch }).toArray();
  assert.equal(schemes.length, 1, 'only the business default materializes');
  assert.equal(schemes[0].item_type, null);
  assert.equal(schemes[0].subcategory_id, null);
  assert.equal(schemes[0].template, catalog.catalog().defaultSkuScheme);
  assert.equal(schemes[0].del_status, 0);
  assert.ok(schemes[0].updated_date instanceof Date, 'the scheme is visible to checkpointed synchronization');
});
