'use strict';

/*
 * Migration 005 (sku-scheme-backstops): duplicate collapse, unique index
 * backstops, one-off counter-lane seeding, idempotency. Against a real
 * in-memory MongoDB.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');

const migrate = require('../src/db/migrations/sku-scheme-backstops');

let mongo, client, db;
const branch = new ObjectId();
const license = new ObjectId();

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
  for (const name of ['sku_schemes', 'sku_scheme_counters']) {
    await db.collection(name).deleteMany({});
    try { await db.collection(name).dropIndexes(); } catch (e) { /* no indexes yet */ }
  }
});

const typeId = new ObjectId();
function schemeDoc(overrides = {}) {
  return {
    license,
    branch_id: branch,
    item_type: String(typeId),
    template: '{type}-{seq:3}',
    next_seq: 7,
    active: true,
    created_date: new Date('2024-01-01'),
    ...overrides,
  };
}

test('lanes seed from embedded counters and the unique indexes appear', async () => {
  await db.collection('sku_schemes').insertOne(schemeDoc());
  await migrate(db);
  const scheme = await db.collection('sku_schemes').findOne({});
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: scheme._id });
  assert.ok(lane, 'lane seeded');
  assert.equal(lane.next_seq, 7, 'the sequence continues where the embedded counter stopped');
  const schemeIndexes = await db.collection('sku_schemes').indexes();
  assert.ok(schemeIndexes.some((i) => i.unique && i.key.item_type), 'unique type-per-branch index exists');
  const laneIndexes = await db.collection('sku_scheme_counters').indexes();
  assert.ok(laneIndexes.some((i) => i.unique && i.key.scheme_id), 'unique lane index exists');
});

test('the unique index enforces one scheme per type including the null default', async () => {
  await db.collection('sku_schemes').insertOne(schemeDoc());
  await migrate(db);
  await assert.rejects(
    db.collection('sku_schemes').insertOne(schemeDoc()),
    /duplicate key/
  );
  await db.collection('sku_schemes').insertOne(schemeDoc({ item_type: null }));
  await assert.rejects(
    db.collection('sku_schemes').insertOne(schemeDoc({ item_type: null })),
    /duplicate key/,
    'null item_type is indexed as a value: one branch default, no sentinel needed'
  );
});

test('legacy duplicates collapse to the scheme that did the most work', async () => {
  await db.collection('sku_schemes').insertMany([
    schemeDoc({ next_seq: 3, template: '{type}-{seq:3}', created_date: new Date('2024-01-01') }),
    schemeDoc({ next_seq: 41, template: '{type}-{seq:4}', created_date: new Date('2024-06-01') }),
  ]);
  await migrate(db);
  const survivors = await db.collection('sku_schemes').find({ item_type: String(typeId) }).toArray();
  assert.equal(survivors.length, 1, 'duplicates collapsed');
  assert.equal(survivors[0].next_seq, 41, 'the survivor is the most-allocated scheme, so the fewest existing SKUs re-collide');
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: survivors[0]._id });
  assert.equal(lane.next_seq, 41);
});

test('the migration is idempotent', async () => {
  await db.collection('sku_schemes').insertOne(schemeDoc());
  await migrate(db);
  await migrate(db);
  assert.equal(await db.collection('sku_schemes').countDocuments({}), 1);
  assert.equal(await db.collection('sku_scheme_counters').countDocuments({}), 1);
});

test('lane seeding never overwrites a lane the installation already uses', async () => {
  const inserted = await db.collection('sku_schemes').insertOne(schemeDoc({ next_seq: 7 }));
  await db.collection('sku_scheme_counters').insertOne({
    license, branch_id: branch, scheme_id: inserted.insertedId, next_seq: 90,
  });
  await migrate(db);
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: inserted.insertedId });
  assert.equal(lane.next_seq, 90, '$setOnInsert upsert leaves a live lane alone');
});
