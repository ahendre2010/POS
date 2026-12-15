'use strict';

/*
 * The wizard's recovery from a partial failure, against a real in-memory
 * MongoDB and a real HTTP server.
 *
 * The trap under test: the install commits user accounts first and seeds
 * the catalog second, so a seed failure used to leave a shop installed but
 * uncatalogued - and every retry met "setup is already complete", forever.
 * The ledger is now the completion marker: accounts without a completed
 * submission are a half-finished install the wizard RESUMES (skipping
 * account creation) rather than refuses.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
const POSNIC_KEY = crypto.randomBytes(24).toString('hex');
const POSNIC_SECRET = crypto.randomBytes(24).toString('hex');
process.env.POSNIC_KEY = POSNIC_KEY;
process.env.POSNIC_SECRET = POSNIC_SECRET;
process.env.POSNIC_DESKTOP = '1';

const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient } = require('mongodb');

let mongo, client, db, server, base;

function wizardPayload(overrides = {}) {
  return {
    setup_id: 'setup-' + crypto.randomBytes(8).toString('hex'),
    key: POSNIC_KEY,
    secret: POSNIC_SECRET,
    shop: {
      name: 'Corner Textiles',
      address: '12 Bazaar Street',
      phone: '9876543210',
      country: 'India',
      country_id: '101',
      currency: 'INR',
    },
    admin: {
      firstname: 'Asha',
      lastname: 'Rao',
      username: 'ashaowner',
      email: 'asha@example.invalid',
      password: 'Owner!pass194',
      password_confirm: 'Owner!pass194',
    },
    businessCategories: ['inner-wear'],
    printDesign: { paper: 'thermal', header: 'Corner Textiles', footer: 'Thank you!' },
    ...overrides,
  };
}

async function post(path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

before(async () => {
  const binary = process.env.MONGOMS_SYSTEM_BINARY;
  mongo = await MongoMemoryServer.create({ binary: binary ? { systemBinary: binary } : {} });
  process.env.MONGODB_URI = mongo.getUri('install_wizard_resume_test');
  client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  db = client.db('install_wizard_resume_test');

  const BaseModel = require('../src/models/base.model');
  BaseModel.database = db;
  BaseModel.mongoClient = client;
  BaseModel._connectedUri = process.env.MONGODB_URI;

  const app = require('express')();
  app.set('trust proxy', 1);
  app.use(require('express').json());
  app.use('/api/install', require('../src/routes/install.routes'));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (client) await client.close();
  if (mongo) await mongo.stop();
});

test('a catalog seed failure is reported as failure, never as a ready shop', async () => {
  /* 'no-such-category' passes validation (a non-empty string) but matches
     nothing in the catalog, so applyCatalog answers status:false. */
  const failing = wizardPayload({ businessCategories: ['no-such-category'] });
  const { status, json } = await post('/api/install/wizard', failing);
  assert.equal(status, 400, 'a failed seed is a failed setup, not a 200');
  assert.equal(json.type, 'error');
  assert.ok(!/shop is ready/i.test(json.message || ''), 'never reports a ready shop');
  assert.match(json.message || '', /catalog/i);

  /* Nothing is in the ledger: the setup never completed. */
  assert.equal(await db.collection('setup_submissions').countDocuments(), 0);
});

test('after the seed failure the retry RESUMES instead of refusing forever', async () => {
  /* The interrupted install's accounts exist - the old code refused here
     with "setup is already complete" and the shop stayed uncatalogued. */
  assert.equal(await db.collection('users').countDocuments(), 1, 'the install committed its user');
  assert.equal(await db.collection('branches').countDocuments(), 1);

  /* The retry deliberately carries a malformed GSTIN: optional tax data must
     never block setup, so the resume completes, drops the value and says so
     in the result rather than refusing or storing a bad tax number. */
  const retry = wizardPayload({ businessCategories: ['inner-wear'] });
  retry.shop.gstin = 'not-a-real-gstin';
  const { status, json } = await post('/api/install/wizard', retry);
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.type, 'success');
  assert.equal(json.data.gstin, null, 'a malformed GSTIN is never stored');
  assert.match(json.data.gstinNote || '', /not.*saved|not look like/i, 'the drop is honest in the result');

  /* Accounts were not created again - the resume skipped straight to the
     seeding and ledger completion. */
  assert.equal(await db.collection('users').countDocuments(), 1, 'no second account');
  assert.equal(await db.collection('branches').countDocuments(), 1, 'no second branch');

  /* The catalog actually completed this time. */
  assert.ok(json.data.catalog.itemTypes >= 7, 'inner-wear item types seeded on the retry');
  const branch = await db.collection('branches').findOne({});
  const bra = await db.collection('item_types').findOne({ name: 'Bra', branch_id: branch._id });
  assert.ok(bra, 'catalog item types in the branch after the retry');

  /* The print design the retry carried landed too. */
  assert.equal(branch.print_type, 'standard');

  /* The malformed GSTIN did not. */
  assert.ok(!branch.branch_gstin_number, 'no bad tax number on the branch');

  /* And the ledger now holds the completion - setup is finished. */
  assert.equal(await db.collection('setup_submissions').countDocuments(), 1);
});

test('once the resumed setup completes the wizard refuses again', async () => {
  const { status, json } = await post('/api/install/wizard', wizardPayload());
  assert.equal(status, 403);
  assert.match(json.message, /already complete/i);
  assert.equal(await db.collection('users').countDocuments(), 1);
  assert.equal(await db.collection('branches').countDocuments(), 1);
});
