'use strict';

/* Business-catalog seed application against a real in-memory MongoDB. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');

const catalog = require('../src/services/business-catalog');

let mongo, client, db;
const branch = new ObjectId();
const license = new ObjectId();
const context = {
  branchId: String(branch),
  branchName: 'Main',
  licenseId: String(license),
  userName: 'owner',
};

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = new MongoClient(mongo.getUri());
  await client.connect();
  db = client.db('testdb');
});

after(async () => {
  await client.close();
  await mongo.stop();
});

test('the catalog covers all seven retailware verticals', () => {
  const menu = catalog.listVerticals();
  assert.equal(menu.verticals.length, 7);
  const subs = menu.verticals.flatMap((v) => v.subcategories);
  assert.ok(subs.length > 60, `expected 60+ subcategories, got ${subs.length}`);
});

test('every catalog gstRule resolves in the rate table', () => {
  const rates = require('../src/data/gst-rate-table.json');
  const ids = new Set(rates.rules.map((r) => r.id));
  const missing = [];
  for (const v of catalog.catalog().verticals) {
    for (const s of v.subcategories) {
      for (const t of s.itemTypes || []) {
        if (t.gstRule && !ids.has(t.gstRule)) missing.push(`${s.id}/${t.name}: ${t.gstRule}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('seeding creates categories, variant masters and item types', async () => {
  const result = await catalog.applyCatalog(db, ['inner-wear'], context);
  assert.equal(result.status, true);
  assert.ok(result.categories.created >= 3, 'innerwear has 3 categories');
  assert.ok(result.itemTypes.created >= 7, 'bra/panty/vest etc');
  const bra = await db.collection('item_types').findOne({ name: 'Bra' });
  assert.equal(bra.code, 'BRA');
  assert.equal(bra.hsn, '6212');
  assert.deepEqual(bra.variant_fields, ['size', 'colour']);
  const size = await db.collection('variants').findOne({ name: 'Size' });
  assert.ok(size, 'size master exists');
  const colour = await db.collection('variants').findOne({ name: 'Colour' });
  assert.ok(colour.fields.length >= 15, 'colour master carries the master list');
});

test('seeding twice is idempotent: nothing duplicated', async () => {
  const again = await catalog.applyCatalog(db, ['inner-wear'], context);
  assert.equal(again.categories.created, 0);
  assert.equal(again.itemTypes.created, 0);
  assert.ok(again.categories.existing >= 3);
  const count = await db.collection('item_types').countDocuments({ name: 'Bra' });
  assert.equal(count, 1);
});

test('operator-renamed records are respected, never overwritten', async () => {
  await db.collection('categories').updateOne(
    { name: 'Hosiery' },
    { $set: { description: 'operator edit' } }
  );
  await catalog.applyCatalog(db, ['inner-wear'], context);
  const row = await db.collection('categories').findOne({ name: 'Hosiery' });
  assert.equal(row.description, 'operator edit');
});

test('matching is case-insensitive within the same branch', async () => {
  await db.collection('item_types').insertOne({
    name: 'BRA', branch_id: branch, license, del_status: 0,
  });
  const result = await catalog.applyCatalog(db, ['inner-wear'], context);
  assert.equal(result.itemTypes.names.find((n) => n.name === 'Bra').status, 'existing');
  await db.collection('item_types').deleteMany({ name: 'BRA', code: { $exists: false } });
});

test('a second vertical adds only its own types and shared masters extend', async () => {
  const result = await catalog.applyCatalog(db, ['footwear-store'], context);
  assert.equal(result.status, true);
  assert.ok(result.itemTypes.created >= 4, 'footwear types seeded');
  const size = await db.collection('variants').findOne({ name: 'Size' });
  const names = size.fields.map((f) => f.name);
  assert.ok(names.includes('5') && names.includes('32'), 'size master extended, not duplicated');
});

test('an empty or unknown selection refuses without writes', async () => {
  const before = await db.collection('item_types').countDocuments();
  const result = await catalog.applyCatalog(db, ['not-a-real-vertical'], context);
  assert.equal(result.status, false);
  assert.equal(await db.collection('item_types').countDocuments(), before);
});

/* ------------------------------------------------ setup.controller keys */

test('the seed-catalog endpoint authorizes on the branch write matrix key', async () => {
  /* Regression: the guard keyed on 'settings', a module that does not exist
     in the role matrix, so matrix-granted staff were silently refused and
     only the owner shortcut ever passed. Branch configuration in this
     codebase - branches.controller, catalogue-sharing - guards on 'branch'
     write; this endpoint now does the same. */
  const controller = require('../src/controllers/setup.controller');
  const fakeRes = () => {
    const out = { statusCode: 200, body: null };
    out.status = (code) => {
      out.statusCode = code;
      return out;
    };
    out.json = (payload) => {
      out.body = payload;
      return out;
    };
    return out;
  };
  const reqFor = (user) => ({
    db,
    user,
    body: { subcategories: ['inner-wear'] },
    tenantContext: { branchId: String(branch), licenseId: String(license), branchName: 'Main' },
  });

  /* A module administrator seeds. */
  const adminRes = fakeRes();
  await controller.seedCatalog(reqFor({ usertype: 'admin', access: {} }), adminRes);
  assert.equal(adminRes.statusCode, 200, JSON.stringify(adminRes.body));
  assert.equal(adminRes.body.type, 'success');

  /* Plain staff without branch write is refused. */
  const staffRes = fakeRes();
  await controller.seedCatalog(
    reqFor({ usertype: 'staff', access: { item: { read: true, write: true }, branch: { read: true, write: false, delete: false } } }),
    staffRes
  );
  assert.equal(staffRes.statusCode, 403);

  /* Staff the matrix grants branch write seeds - the case 'settings' never
     allowed, because the key was never in the matrix. */
  const grantedRes = fakeRes();
  await controller.seedCatalog(
    reqFor({ usertype: 'staff', access: { branch: { read: true, write: true, delete: false } } }),
    grantedRes
  );
  assert.equal(grantedRes.statusCode, 200, JSON.stringify(grantedRes.body));
});


test('the catalog menu annotates seeded subcategories for the settings tree', async () => {
  const controller = require('../src/controllers/setup.controller');
  await db.collection('item_types').deleteMany({});
  await catalog.applyCatalog(db, ['inner-wear'], context);
  const req = {
    db,
    user: { license, branch_id: branch, username: 'owner' },
    tenantContext: { licenseId: String(license), branchId: String(branch), branchName: 'Main' },
  };
  const response = await new Promise((resolve) => {
    controller.catalogMenu(req, { json: resolve, status: () => ({ json: resolve }) });
  });
  const verticals = response.data.verticals;
  const clothing = verticals.find((v) => v.id === 'clothing-women') || verticals.flatMap((v) => v.subcategories).find((s) => s.id === 'inner-wear');
  const inner = verticals.flatMap((v) => v.subcategories).find((s) => s.id === 'inner-wear');
  assert.equal(inner.seeded, true, 'a seeded subcategory is marked');
  const others = verticals.flatMap((v) => v.subcategories).filter((s) => s.id !== 'inner-wear');
  assert.ok(others.every((s) => !s.seeded), 'unseeded subcategories carry no mark');
});

test('concurrent seeding of the same selection cannot duplicate records', async () => {
  await db.collection('item_types').deleteMany({});
  await db.collection('categories').deleteMany({});
  await db.collection('variants').deleteMany({});
  /* The write lock serializes the find-then-insert pairs: twelve parallel
     applications of the same subcategory create exactly one set. */
  const results = await Promise.all(
    Array.from({ length: 6 }, () => catalog.applyCatalog(db, ['inner-wear'], context))
  );
  const bras = await db.collection('item_types').countDocuments({ name: 'Bra' });
  assert.equal(bras, 1, 'no duplicate types however parallel the seeding');
  assert.equal(results.filter((r) => r.status).length, 6, 'every caller gets an honest answer');
  assert.ok(results.some((r) => r.itemTypes.created > 0), 'one of them did the creating');
});
