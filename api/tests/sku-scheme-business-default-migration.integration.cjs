'use strict';

/* Migration 006: redundant per-type SKU schemes collapse into the business
   default; genuinely different uniform catalog hints consolidate into one
   subcategory override. Real in-memory MongoDB, including partial indexes. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');

const migrate = require('../src/db/migrations/sku-scheme-business-default');
const { stableSchemeId } = require('../src/services/sku-scheme-identity');

let mongo, client, db;
const branch = new ObjectId();
const license = new ObjectId();
const wall = { license, branch_id: branch };

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = new MongoClient(mongo.getUri());
  await client.connect();
  db = client.db('sku_business_default_migration_test');
});

after(async () => {
  await client.close();
  await mongo.stop();
});

beforeEach(async () => {
  for (const name of ['sku_schemes', 'sku_scheme_counters', 'item_types']) {
    await db.collection(name).deleteMany({});
    try { await db.collection(name).dropIndexes(); } catch (e) { /* absent */ }
  }
});

function type(id, code, template, subcategory = 'readymade-store') {
  return {
    _id: id,
    ...wall,
    name: code,
    code,
    sku_scheme: template,
    subcategory_id: subcategory,
    subcategory_label: 'Readymade Store',
    del_status: 0,
  };
}

function scheme(overrides = {}) {
  return {
    ...wall,
    item_type: null,
    subcategory_id: null,
    template: '{type}-{seq:4}',
    next_seq: 1,
    active: true,
    created_date: new Date('2024-01-01'),
    ...overrides,
  };
}

test('active per-type copies identical to the default collapse and preserve the sequence high-water mark', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(type(typeId, 'SHT', '{type}-{seq:4}'));
  const def = await db.collection('sku_schemes').insertOne(scheme({ next_seq: 4 }));
  const copy = await db.collection('sku_schemes').insertOne(scheme({ item_type: String(typeId), next_seq: 19 }));
  await db.collection('sku_scheme_counters').insertOne({
    license,
    branch_id: branch,
    scheme_id: copy.insertedId,
    next_seq: 19,
  });

  await migrate(db);

  assert.equal(await db.collection('sku_schemes').countDocuments({ item_type: String(typeId) }), 0);
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: def.insertedId });
  assert.equal(lane.next_seq, 19, 'the default never rewinds behind the collapsed copy');
  const typeRow = await db.collection('item_types').findOne({ _id: typeId });
  assert.equal(typeRow.sku_scheme, undefined, 'obsolete embedded hint removed');
});

test('uniform differing legacy hints consolidate into one subcategory override', async () => {
  const shirt = new ObjectId();
  const trouser = new ObjectId();
  await db.collection('item_types').insertMany([
    type(shirt, 'SHT', '{type}-{brand}-{colour}-{size}-{seq:3}'),
    type(trouser, 'TRS', '{type}-{brand}-{colour}-{size}-{seq:3}'),
  ]);
  await db.collection('sku_schemes').insertOne(scheme());
  await db.collection('sku_schemes').insertOne(scheme({ item_type: String(shirt), template: '{type}-{brand}-{colour}-{size}-{seq:3}', next_seq: 8 }));

  await migrate(db);

  const overrides = await db.collection('sku_schemes').find({ subcategory_id: 'readymade-store' }).toArray();
  assert.equal(overrides.length, 1, 'one override serves the whole subcategory');
  assert.equal(overrides[0].template, '{type}-{brand}-{colour}-{size}-{seq:3}');
  assert.equal(String(overrides[0]._id), String(stableSchemeId(wall, { subcategoryId: 'readymade-store' })),
    'independent offline migrations converge on one logical override document');
  assert.equal(await db.collection('sku_schemes').countDocuments({ item_type: String(shirt) }), 0);
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: overrides[0]._id });
  assert.equal(lane.next_seq, 8, 'the consolidated lane starts at the replaced row high-water mark');
});

test('non-uniform differences remain item-type overrides instead of being forced together', async () => {
  const shirt = new ObjectId();
  const trouser = new ObjectId();
  await db.collection('item_types').insertMany([
    type(shirt, 'SHT', '{type}-{brand}-{seq:3}'),
    type(trouser, 'TRS', '{type}-{size}-{seq:3}'),
  ]);
  await db.collection('sku_schemes').insertOne(scheme());

  await migrate(db);

  assert.equal(await db.collection('sku_schemes').countDocuments({ subcategory_id: 'readymade-store' }), 0);
  assert.equal(await db.collection('sku_schemes').countDocuments({ item_type: { $exists: true, $ne: null } }), 2);
});

test('an existing different subcategory override does not erase unmaterialized legacy type hints', async () => {
  const shirt = new ObjectId();
  const trouser = new ObjectId();
  await db.collection('item_types').insertMany([
    type(shirt, 'SHT', '{type}-{brand}-{seq:3}'),
    type(trouser, 'TRS', '{type}-{brand}-{seq:3}'),
  ]);
  await db.collection('sku_schemes').insertOne(scheme());
  await db.collection('sku_schemes').insertOne(scheme({
    subcategory_id: 'readymade-store',
    template: '{type}-{size}-{seq:3}',
  }));

  await migrate(db);

  assert.equal(await db.collection('sku_schemes').countDocuments({ subcategory_id: 'readymade-store' }), 1,
    'the operator-visible subcategory override is not rewritten');
  const typeRows = await db.collection('sku_schemes').find({ item_type: { $type: 'string' } }).toArray();
  assert.equal(typeRows.length, 2, 'legacy differing hints become item-type exceptions');
  assert.ok(typeRows.every((row) => row.template === '{type}-{brand}-{seq:3}'));
});

test('a legacy hint already represented by its subcategory override is not materialized again', async () => {
  const shirt = new ObjectId();
  await db.collection('item_types').insertOne(type(shirt, 'SHT', '{type}-{brand}-{seq:3}'));
  await db.collection('sku_schemes').insertOne(scheme());
  await db.collection('sku_schemes').insertOne(scheme({
    subcategory_id: 'readymade-store',
    template: '{type}-{brand}-{seq:3}',
  }));

  await migrate(db);

  assert.equal(await db.collection('sku_schemes').countDocuments({ item_type: String(shirt) }), 0,
    'the wider override already owns exactly that template');
  assert.equal(await db.collection('sku_schemes').countDocuments({ subcategory_id: 'readymade-store' }), 1);
});

test('inactive per-type rows are operator decisions and are not collapsed', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(type(typeId, 'SHT', '{type}-{seq:4}'));
  await db.collection('sku_schemes').insertOne(scheme());
  await db.collection('sku_schemes').insertOne(scheme({ item_type: String(typeId), active: false }));

  await migrate(db);

  const inactive = await db.collection('sku_schemes').findOne({ item_type: String(typeId) });
  assert.ok(inactive, 'inactive override remains');
  assert.equal(inactive.active, false);
});

test('legacy duplicate schemes collapse to the lane that allocated furthest without rewinding it', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(type(typeId, 'SHT', '{type}-{seq:4}', ''));
  await db.collection('sku_schemes').insertMany([
    scheme({ item_type: String(typeId), template: '{type}-{brand}-{seq:3}', next_seq: 4, created_date: new Date('2024-01-01') }),
    scheme({ item_type: String(typeId), template: '{type}-{size}-{seq:3}', next_seq: 9, created_date: new Date('2024-06-01') }),
  ]);

  await migrate(db);

  const survivors = await db.collection('sku_schemes').find({ item_type: String(typeId) }).toArray();
  assert.equal(survivors.length, 1);
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: survivors[0]._id });
  assert.ok((lane ? lane.next_seq : survivors[0].next_seq) >= 9);
});

test('the new partial indexes allow one default plus many subcategory overrides and reject duplicates', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(type(typeId, 'SHT', '{type}-{brand}-{seq:3}'));
  await db.collection('sku_schemes').insertOne(scheme());
  await migrate(db);

  await db.collection('sku_schemes').insertOne(scheme({ subcategory_id: 'other-sub', template: '{type}-{seq:3}' }));
  await assert.rejects(
    db.collection('sku_schemes').insertOne(scheme({ subcategory_id: 'other-sub', template: '{type}-{seq:3}' })),
    /duplicate key/
  );
  await assert.rejects(
    db.collection('sku_schemes').insertOne(scheme()),
    /duplicate key/,
    'still exactly one business default'
  );
});

test('migration 006 is idempotent', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(type(typeId, 'SHT', '{type}-{brand}-{seq:3}'));
  await db.collection('sku_schemes').insertOne(scheme());
  await migrate(db);
  const count = await db.collection('sku_schemes').countDocuments({});
  await migrate(db);
  assert.equal(await db.collection('sku_schemes').countDocuments({}), count);
});
