'use strict';

/* Migration 005: one correct business default, synchronization timestamps,
   unique backstops, installation-local lane seeding, and no identifier
   consent backfill. Real in-memory MongoDB, including partial indexes. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');

const migrate = require('../src/db/migrations/sku-scheme-backstops');
const { stableSchemeId } = require('../src/services/sku-scheme-identity');
const { defaultTemplate } = require('../src/services/sku-schemes');

let mongo, client, db;
const branch = new ObjectId();
const license = new ObjectId();
const wall = { license, branch_id: branch };

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = new MongoClient(mongo.getUri());
  await client.connect();
  db = client.db('sku_migration_test');
});

after(async () => {
  await client.close();
  await mongo.stop();
});

beforeEach(async () => {
  for (const name of ['sku_schemes', 'sku_scheme_counters', 'item_types', 'branches']) {
    await db.collection(name).deleteMany({});
    try { await db.collection(name).dropIndexes(); } catch (e) { /* no indexes yet */ }
  }
});

function itemType(id = new ObjectId()) {
  return {
    _id: id,
    ...wall,
    name: 'Formal Shirt',
    code: 'FSH',
    subcategory_id: 'readymade-store',
    subcategory_label: 'Readymade Store',
    del_status: 0,
  };
}

test('a branch with item types gets the catalog default, sync timestamp, lane, and no consent backfill', async () => {
  await db.collection('item_types').insertOne(itemType());
  await db.collection('branches').insertOne({ _id: branch, license, branch_name: 'Main' });

  await migrate(db);

  const scheme = await db.collection('sku_schemes').findOne({
    ...wall,
    item_type: null,
    subcategory_id: null,
  });
  assert.ok(scheme, 'business default exists');
  assert.equal(String(scheme._id), String(stableSchemeId(wall)));
  assert.equal(scheme.template, defaultTemplate());
  assert.equal(scheme.del_status, 0);
  assert.ok(scheme.created_date instanceof Date);
  assert.ok(scheme.updated_date instanceof Date, 'checkpoint-visible write timestamp');
  const lane = await db.collection('sku_scheme_counters').findOne({
    ...wall,
    scheme_id: scheme._id,
  });
  assert.equal(lane.next_seq, 1);
  const branchRow = await db.collection('branches').findOne({ _id: branch });
  assert.equal(branchRow.inventory_internal_identifiers, undefined, 'migration never opts a branch into generation');
});

test('migration is idempotent and preserves an existing sequence high-water mark', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(itemType(typeId));
  await migrate(db);
  const first = await db.collection('sku_schemes').findOne({ ...wall, item_type: null });
  await db.collection('sku_scheme_counters').updateOne(
    { ...wall, scheme_id: first._id },
    { $set: { next_seq: 42 } }
  );

  await migrate(db);

  assert.equal(await db.collection('sku_schemes').countDocuments({ ...wall, item_type: null }), 1);
  const lane = await db.collection('sku_scheme_counters').findOne({ ...wall, scheme_id: first._id });
  assert.equal(lane.next_seq, 42, 'lane seeding never rewinds the local sequence');
});

test('unique indexes enforce one row per default, item type, subcategory, and lane', async () => {
  const typeId = new ObjectId();
  await db.collection('item_types').insertOne(itemType(typeId));
  await migrate(db);
  await assert.rejects(
    db.collection('sku_schemes').insertOne({
      ...wall,
      item_type: null,
      subcategory_id: null,
      template: '{type}-{seq:3}',
    }),
    /duplicate key/
  );
  const override = {
    ...wall,
    item_type: String(typeId),
    subcategory_id: null,
    template: '{type}-{seq:3}',
  };
  await db.collection('sku_schemes').insertOne(override);
  await assert.rejects(db.collection('sku_schemes').insertOne(override), /duplicate key/);
  const subcategory = {
    ...wall,
    item_type: null,
    subcategory_id: 'readymade-store',
    template: '{type}-{seq:3}',
  };
  await db.collection('sku_schemes').insertOne(subcategory);
  await assert.rejects(db.collection('sku_schemes').insertOne(subcategory), /duplicate key/);
  const scheme = await db.collection('sku_schemes').findOne({ ...wall, item_type: null });
  await assert.rejects(
    db.collection('sku_scheme_counters').insertOne({
      ...wall,
      scheme_id: scheme._id,
      next_seq: 9,
    }),
    /duplicate key/
  );
});
