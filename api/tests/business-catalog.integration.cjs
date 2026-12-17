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

test('the garment taxonomy covers the Indian depth a shopkeeper expects', () => {
  const garment = catalog.catalog().verticals.find((v) => v.id === 'garment-apparel');
  const subIds = garment.subcategories.map((s) => s.id);
  for (const id of [
    'women-ethnic-wear',
    'women-western-wear',
    'mens-ethnic-wear',
    'school-uniforms',
    'infant-wear',
    'winterwear',
  ]) {
    assert.ok(subIds.includes(id), `missing garment line ${id}`);
  }
  const names = new Set(garment.subcategories.flatMap((s) => (s.itemTypes || []).map((t) => t.name)));
  for (const name of [
    'Salwar', 'Churidar', 'Palazzo', 'Lehenga Choli', 'Dupatta', 'Shawl',
    'Jumpsuit', 'Jeggings', 'Co-ord Set', 'Shapewear', 'Thermal Top', 'Nightdress',
    'Kurta Pyjama Set', 'Sherwani', 'Nehru Jacket', 'School Uniform Set',
    'Kids Coordinated Set', 'Infant Gift Set', 'Sports Jersey', 'Swimwear', 'Sweater',
  ]) {
    assert.ok(names.has(name), `missing garment type ${name}`);
  }
  assert.ok(names.size >= 120, `garment should feel complete, got ${names.size} unique types`);
});

test('every garment type has structural integrity and the garment suggestion carries brand', () => {
  const rates = require('../src/data/gst-rate-table.json');
  const rateIds = new Set(rates.rules.map((r) => r.id));
  const garment = catalog.catalog().verticals.find((v) => v.id === 'garment-apparel');
  const problems = [];
  const codeNames = new Map();
  const definitionsByName = new Map();
  if (!(garment.suggestedSkuScheme || '').includes('{brand}')) problems.push('garment vertical suggestion lacks brand');
  if ((garment.suggestedSkuScheme.match(/\{/g) || []).length < 2) problems.push('garment vertical suggestion is not a useful pattern');
  for (const sub of garment.subcategories) {
    if ('skuScheme' in sub) problems.push(`${sub.id}: subcategory still owns a scheme`);
    const namesInSub = new Set();
    for (const type of sub.itemTypes || []) {
      const where = `${sub.id}/${type.name}`;
      if (!type.name) problems.push(`${where}: missing name`);
      if (!/^[A-Z0-9]{2,4}$/.test(type.code || '')) problems.push(`${where}: bad code ${type.code}`);
      if (!Array.isArray(type.variantFields) || !type.variantFields.length) problems.push(`${where}: missing variantFields`);
      if (!(type.variantFields || []).includes('brand')) problems.push(`${where}: brand missing from attributes`);
      if (!Array.isArray(type.sizes)) problems.push(`${where}: sizes is not a list`);
      if ((type.variantFields || []).includes('size') && !(type.sizes || []).length) {
        problems.push(`${where}: sized type without a size run`);
      }
      if (!/^\d{4,8}$/.test(type.hsn || '')) problems.push(`${where}: bad HSN hint ${type.hsn}`);
      if (!rateIds.has(type.gstRule)) problems.push(`${where}: bad gstRule ${type.gstRule}`);
      if (namesInSub.has(type.name)) problems.push(`${where}: duplicate inside subcategory`);
      namesInSub.add(type.name);
      const definition = JSON.stringify([type.code, type.variantFields, type.sizes, type.hsn, type.gstRule]);
      if (definitionsByName.has(type.name) && definitionsByName.get(type.name) !== definition) {
        problems.push(`${where}: same type has a different definition in another garment line`);
      }
      definitionsByName.set(type.name, definition);
      if (!codeNames.has(type.code)) codeNames.set(type.code, new Set());
      codeNames.get(type.code).add(type.name);
    }
  }
  for (const [code, names] of codeNames) {
    if (names.size > 1) problems.push(`garment code ${code} is ambiguous: ${[...names].join('/')}`);
  }
  assert.deepEqual(problems, []);
});

test('apparel and footwear types carry brand attributes and their vertical suggestions keep brand', () => {
  const problems = [];
  for (const vertical of catalog.catalog().verticals) {
    let verticalHasApparel = false;
    for (const sub of vertical.subcategories) {
      if ('skuScheme' in sub) problems.push(`${vertical.id}/${sub.id}: subcategory still owns a scheme`);
      for (const type of sub.itemTypes || []) {
        if (!/^(61|62|64)/.test(type.hsn || '')) continue;
        verticalHasApparel = true;
        const where = `${vertical.id}/${sub.id}/${type.name}`;
        if (!(type.variantFields || []).includes('brand')) problems.push(`${where}: attributes lack brand`);
      }
    }
    if (verticalHasApparel && !(vertical.suggestedSkuScheme || '').includes('{brand}')) {
      problems.push(`${vertical.id}: vertical suggestion lacks brand`);
    }
  }
  assert.deepEqual(problems, []);
});

test('a type code names exactly one type across the whole catalog', () => {
  /* Codes become SKU prefixes if a SKU-scheme engine is introduced later, so two
     unrelated types sharing one code (Fish vs Formal Shirt both claiming
     FSH) is a data defect even before any engine consumes it. The same
     type name repeating across subcategories with the same code is the
     intentional sharing case and is not a collision. */
  const namesByCode = new Map();
  for (const v of catalog.catalog().verticals) {
    for (const s of v.subcategories) {
      for (const t of s.itemTypes || []) {
        if (!namesByCode.has(t.code)) namesByCode.set(t.code, new Set());
        namesByCode.get(t.code).add(t.name);
      }
    }
  }
  const ambiguous = [];
  for (const [code, names] of namesByCode) {
    if (names.size > 1) ambiguous.push(`${code}: ${[...names].join('/')}`);
  }
  assert.deepEqual(ambiguous, []);
});

test('empty HSN hints only appear on generic catch-all types outside garment', () => {
  /* A catch-all like "Grocery Item" or "Pooja Article" spans many HSN
     chapters, so a single hint would be wrong rather than helpful; the
     operator fills HSN per item. Every specific type must carry a hint. */
  const empty = [];
  for (const v of catalog.catalog().verticals) {
    for (const s of v.subcategories) {
      for (const t of s.itemTypes || []) {
        if (!t.hsn) empty.push(`${v.id}/${s.id}/${t.name}`);
      }
    }
  }
  assert.deepEqual(empty.sort(), [
    'devotional-ngo/devotional-articles/Pooja Article',
    'devotional-ngo/pooja-sahitya/Pooja Kit',
    'mobile-machines-tools/home-decor/Decor Item',
    'supermarket-daily-needs/frozen-food/Frozen Food',
    'supermarket-daily-needs/gift-novelty/Gift Item',
    'supermarket-daily-needs/organic-food/Organic Product',
    'supermarket-daily-needs/packed-food/Packed Food',
    'supermarket-daily-needs/pet-store/Pet Accessory',
    'supermarket-daily-needs/supermarket/Grocery Item',
    'supermarket-daily-needs/supermarket/Household Item',
    'supermarket-daily-needs/supermarket/Packaged Food',
    'supermarket-daily-needs/supermarket/Personal Care',
  ]);
});

test('the catalog schema documents why brand is universal rather than a separate shop model', () => {
  const cat = catalog.catalog();
  assert.match(cat.schemaNotes?.brand || '', /universal free-text item attribute/);
  assert.match(cat.schemaNotes?.brand || '', /single-brand shop simply enters the same brand/);
  assert.match(cat.schemaNotes?.brand || '', /not a separate multibrand-store data model/);
  const menu = catalog.listVerticals();
  assert.equal(menu.schemaNotes.brand, cat.schemaNotes.brand, 'the wizard/settings menu carries the note with the schema');
});

test('seeding creates categories, variant masters and item types', async () => {
  const result = await catalog.applyCatalog(db, ['inner-wear'], context);
  assert.equal(result.status, true);
  assert.ok(result.categories.created >= 3, 'innerwear has 3 categories');
  assert.ok(result.itemTypes.created >= 7, 'bra/panty/vest etc');
  const bra = await db.collection('item_types').findOne({ name: 'Bra' });
  assert.equal(bra.code, 'BRA');
  assert.ok(bra.updated_date instanceof Date, 'item-type create advances the sync checkpoint');
  const seededCategory = await db.collection('categories').findOne({ name: 'Hosiery' });
  assert.equal(seededCategory.is_active, true, 'seeded categories satisfy the category model shape');
  assert.equal(seededCategory.is_deleted, false);
  assert.equal(seededCategory.sort_order, 0);
  assert.equal(seededCategory.discount_amount, 0);
  assert.equal(seededCategory.discount_percentage, 0);
  assert.ok(seededCategory.updated_date instanceof Date, 'category create advances the sync checkpoint');
  const seededVariant = await db.collection('variants').findOne({ name: 'Size' });
  assert.ok(seededVariant.updated_date instanceof Date, 'variant create advances the sync checkpoint');
  assert.equal(bra.hsn, '6212');
  assert.deepEqual(bra.variant_fields, ['brand', 'size', 'colour']);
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

test('re-seeding an expanded subcategory adds missing types without touching existing ones', async () => {
  await db.collection('item_types').updateOne({ name: 'Bra' }, { $set: { operator_note: 'kept' } });
  await db.collection('item_types').deleteOne({ name: 'Shapewear' });
  const result = await catalog.applyCatalog(db, ['inner-wear'], context);
  assert.equal(result.status, true);
  assert.ok(result.itemTypes.names.some((n) => n.name === 'Shapewear' && n.status === 'created'),
    'the expansion addition is created');
  assert.ok(result.itemTypes.names.some((n) => n.name === 'Bra' && n.status === 'existing'),
    'the existing type is only matched');
  const bra = await db.collection('item_types').findOne({ name: 'Bra' });
  assert.equal(bra.operator_note, 'kept', 'operator data survived the additive refresh');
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
  assert.ok(names.includes('5') && names.includes('75'), 'size master extended, not duplicated');
});


test('variant extension advances updated_date for synchronization', async () => {
  const size = await db.collection('variants').findOne({ name: 'Size' });
  assert.ok(size, 'the earlier seed created the size master');
  const checkpoint = new Date('2020-01-01T00:00:00.000Z');
  await db.collection('variants').updateOne(
    { _id: size._id },
    { $set: { updated_date: checkpoint, fields: size.fields.filter((field) => field.name !== '75') } }
  );
  const result = await catalog.applyCatalog(db, ['inner-wear'], context);
  assert.equal(result.status, true);
  const extended = await db.collection('variants').findOne({ _id: size._id });
  assert.ok(extended.updated_date > checkpoint, 'the extension write stamps a fresh sync checkpoint');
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
  assert.equal(inner.newTypesAvailable, false, 'a just-seeded subcategory has nothing new to pick up');
  assert.equal(inner.newTypeCount, 0);
  const others = verticals.flatMap((v) => v.subcategories).filter((s) => s.id !== 'inner-wear');
  assert.ok(others.every((s) => !s.seeded), 'unseeded subcategories carry no mark');

  /* Catalog growth is the reseed case: when the branch no longer carries
     every type the catalog lists - here one type is simply missing - the
     menu must say so, or the settings tree can never offer the additive
     refresh. */
  const seededType = await db.collection('item_types').findOne({ subcategory_id: 'inner-wear' });
  assert.ok(seededType, 'the seed wrote types');
  await db.collection('item_types').deleteOne({ _id: seededType._id });
  const grown = await new Promise((resolve) => {
    controller.catalogMenu(req, { json: resolve, status: () => ({ json: resolve }) });
  });
  const grownInner = grown.data.verticals.flatMap((v) => v.subcategories).find((s) => s.id === 'inner-wear');
  assert.equal(grownInner.seeded, true, 'still marked seeded - the operator must not lose that fact');
  assert.equal(grownInner.newTypesAvailable, true, 'the missing type reads as available additions');
  assert.equal(grownInner.newTypeCount, 1, 'exactly the missing count');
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


test('preexisting complete types count as a completed seed even without provenance rows', async () => {
  const controller = require('../src/controllers/setup.controller');
  const isolated = {
    branchId: String(new ObjectId()),
    branchName: 'Preexisting',
    licenseId: String(new ObjectId()),
    userName: 'owner',
  };
  const scope = {
    branch_id: new ObjectId(isolated.branchId),
    license: new ObjectId(isolated.licenseId),
    del_status: 0,
  };
  await db.collection('item_types').insertOne({
    ...scope,
    name: 'Organic Product',
    code: 'OPR',
    /* Deliberately no subcategory_id: this row predates catalog seeding. */
  });
  const applied = await catalog.applyCatalog(db, ['organic-food'], isolated);
  assert.equal(applied.status, true);
  assert.equal(applied.itemTypes.created, 0, 'the existing row means nothing is created');
  assert.equal(applied.itemTypes.existing, 1);
  const response = await new Promise((resolve) => {
    controller.catalogMenu(
      {
        db,
        user: { license: scope.license, branch_id: scope.branch_id, username: 'owner' },
        tenantContext: { licenseId: isolated.licenseId, branchId: isolated.branchId, branchName: isolated.branchName },
      },
      { json: resolve, status: () => ({ json: resolve }) }
    );
  });
  const organic = response.data.verticals.flatMap((v) => v.subcategories).find((sub) => sub.id === 'organic-food');
  assert.equal(organic.seeded, true, 'complete branch presence is completion, with or without provenance');
  assert.equal(organic.newTypesAvailable, false);
  assert.equal(organic.newTypeCount, 0);
});

test('shared type names count once branch-wide across subcategories', async () => {
  const controller = require('../src/controllers/setup.controller');
  const isolated = {
    branchId: String(new ObjectId()),
    branchName: 'Shared',
    licenseId: String(new ObjectId()),
    userName: 'owner',
  };
  const applied = await catalog.applyCatalog(db, ['mens-clothing', 'mens-ethnic-wear'], isolated);
  assert.equal(applied.status, true);
  const rows = await db.collection('item_types').find({
    branch_id: new ObjectId(isolated.branchId),
    license: new ObjectId(isolated.licenseId),
    del_status: { $nin: [1, '1', true] },
  }).toArray();
  assert.equal(rows.filter((row) => row.name === 'Kurta').length, 1, 'the shared Kurta is one branch row');
  assert.equal(rows.filter((row) => row.name === 'Dhoti').length, 1, 'the shared Dhoti is one branch row');
  assert.equal(rows.length, 18, '13 + 7 catalog entries less two intentional shared names');
  const response = await new Promise((resolve) => {
    controller.catalogMenu(
      {
        db,
        user: { license: new ObjectId(isolated.licenseId), branch_id: new ObjectId(isolated.branchId), username: 'owner' },
        tenantContext: { licenseId: isolated.licenseId, branchId: isolated.branchId, branchName: isolated.branchName },
      },
      { json: resolve, status: () => ({ json: resolve }) }
    );
  });
  const subs = response.data.verticals.flatMap((v) => v.subcategories);
  for (const id of ['mens-clothing', 'mens-ethnic-wear']) {
    const sub = subs.find((row) => row.id === id);
    assert.equal(sub.seeded, true, `${id} is complete`);
    assert.equal(sub.newTypeCount, 0, `${id} has no phantom shared-name additions`);
    assert.equal(sub.newTypesAvailable, false);
  }
});

test('every seeded garment and footwear type exposes brand to purchase intake through its effective scheme', async () => {
  const controller = require('../src/controllers/setup.controller');
  const garment = catalog.catalog().verticals.find((v) => v.id === 'garment-apparel');
  const lifestyle = catalog.catalog().verticals.find((v) => v.id === 'jewellery-lifestyle');
  const footwear = lifestyle.subcategories.find((s) => s.id === 'footwear-store');
  const selection = garment.subcategories.map((s) => s.id).concat(['footwear-store']);
  const seeded = await catalog.applyCatalog(db, selection, context);
  assert.equal(seeded.status, true);
  /* The item-types endpoint presents the catalog default template virtually;
     that default carries {brand}, which is what this test proves reaches
     intake without any future scheme-engine machinery. */
  assert.ok(String(catalog.catalog().defaultSkuScheme).includes('{brand}'),
    'the catalog default scheme carries brand');
  const res = {
    payload: null,
    json(value) { this.payload = value; return this; },
  };
  await controller.itemTypes({
    db,
    user: { license, branch_id: branch, username: 'owner' },
    tenantContext: { licenseId: String(license), branchId: String(branch), branchName: 'Main' },
  }, res);
  assert.equal(res.payload.type, 'success');
  const rowsByName = new Map(res.payload.data.map((row) => [row.name, row]));
  const names = [...new Set(garment.subcategories.concat([footwear]).flatMap((s) => (s.itemTypes || []).map((t) => t.name)))];
  const missing = [];
  const missingBrand = [];
  for (const name of names) {
    const row = rowsByName.get(name);
    if (!row) {
      missing.push(name);
      continue;
    }
    if (!String(row.sku_scheme || '').includes('{brand}') || !(row.attribute_fields || []).includes('brand')) {
      missingBrand.push(name);
    }
  }
  assert.deepEqual(missing, [], 'all expanded garment types seeded');
  assert.deepEqual(missingBrand, [],
    'the API sends brand as an intake attribute for every one; purchase-intake-sku.test.js proves that attribute renders as an input');
  assert.ok(names.length >= 120, `coverage ran over the expanded catalog (${names.length} unique types)`);
});
