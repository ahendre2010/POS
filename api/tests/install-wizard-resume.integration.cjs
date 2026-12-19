'use strict';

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
const { MongoClient, ObjectId } = require('mongodb');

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

async function get(path) {
  const res = await fetch(base + path);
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

async function removeEveryDocument() {
  const collections = await db.listCollections().toArray();
  for (const collection of collections) {
    await db.collection(collection.name).deleteMany({});
  }
}

test('a pre-branch partial account is removed so setup can start over', async () => {
  await db.collection('users').insertOne({
    license: new ObjectId(),
    username: 'partial-owner',
    email: 'partial@example.invalid',
    password: 'not-a-usable-login',
  });
  await db.collection('setup_submissions').insertOne({
    setup_id: 'setup-pre-branch-interruption',
    state: 'pending',
    created_date: new Date(),
  });

  try {
    const businessCatalog = require('../src/services/business-catalog');
    const originalApplyCatalog = businessCatalog.applyCatalog;
    businessCatalog.applyCatalog = async () => {
      throw new Error('synthetic catalog seed failure');
    };
    let first;
    try {
      first = await post('/api/install/wizard', wizardPayload());
    } finally {
      businessCatalog.applyCatalog = originalApplyCatalog;
    }
    assert.equal(first.status, 400, JSON.stringify(first.json));
    assert.equal(
      await db.collection('users').countDocuments({ username: 'partial-owner' }),
      0,
      'the pre-shop debris account is gone'
    );
    assert.equal(await db.collection('users').countDocuments(), 1, 'exactly one recovered owner');
    assert.equal(
      await db.collection('branches').countDocuments(),
      1,
      'the restarted install writes its branch'
    );
    const branch = await db.collection('branches').findOne({});
    const pending = await db.collection('setup_submissions').findOne({
      state: 'pending',
      license: String(branch.license),
    });
    assert.ok(pending, 'the restarted attempt leaves a matching resume marker');

    const repaired = wizardPayload();
    const second = await post('/api/install/wizard', repaired);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(
      second.json.data.username,
      repaired.admin.username,
      'the resubmitted owner is installed'
    );
  } finally {
    await removeEveryDocument();
  }
});

test('a pending marker for another license cannot commandeer an installed shop', async () => {
  const shopLicense = new ObjectId();
  await db.collection('users').insertOne({
    license: shopLicense,
    username: 'real-owner',
    email: 'real@example.invalid',
  });
  await db.collection('branches').insertOne({
    license: shopLicense,
    branch_name: 'Real Shop',
  });
  await db.collection('setup_submissions').insertOne({
    setup_id: 'setup-stale-interruption',
    license: String(new ObjectId()),
    state: 'pending',
    created_date: new Date(),
  });

  try {
    const state = await get('/api/install/status');
    assert.deepEqual(
      state.json.data,
      { users: 1, needsSetup: false },
      'a foreign pending marker does not reopen setup'
    );
    const { status, json } = await post('/api/install/wizard', wizardPayload());
    assert.equal(status, 403, JSON.stringify(json));
    assert.match(json.message || '', /already complete/i);
    assert.equal(
      await db.collection('users').countDocuments({ username: 'real-owner' }),
      1,
      'the existing owner is untouched'
    );
    assert.equal(await db.collection('item_types').countDocuments(), 0, 'nothing is reseeded');
  } finally {
    await removeEveryDocument();
  }
});

test('a catalog seed failure is reported as failure, never as a ready shop', async () => {
  const businessCatalog = require('../src/services/business-catalog');
  const originalApplyCatalog = businessCatalog.applyCatalog;
  businessCatalog.applyCatalog = async () => {
    throw new Error('synthetic catalog seed failure');
  };
  let status, json;
  try {
    ({ status, json } = await post('/api/install/wizard', wizardPayload()));
  } finally {
    businessCatalog.applyCatalog = originalApplyCatalog;
  }
  assert.equal(status, 400, 'a failed seed is a failed setup, not a 200');
  assert.equal(json.type, 'error');
  assert.ok(!/shop is ready/i.test(json.message || ''), 'never reports a ready shop');
  assert.match(json.message || '', /catalog/i);

  assert.equal(await db.collection('setup_submissions').countDocuments({ state: 'completed' }), 0);
  assert.equal(await db.collection('setup_submissions').countDocuments({ state: 'pending' }), 1);
  const statusResponse = await get('/api/install/status');
  assert.deepEqual(statusResponse.json.data, { users: 1, needsSetup: true });
  const bootstrapResponse = await get('/api/install/bootstrap-credentials');
  assert.equal(
    bootstrapResponse.status,
    200,
    'a refreshed local browser can still prove this machine'
  );
});

test('after the seed failure the retry RESUMES instead of refusing forever', async () => {
  assert.equal(await db.collection('users').countDocuments(), 1, 'the install committed its user');
  assert.equal(await db.collection('branches').countDocuments(), 1);

  await db.collection('setup_submissions').insertOne({
    setup_id: 'setup-stale-pre-user-attempt',
    license: String(new ObjectId()),
    state: 'pending',
    created_date: new Date(),
  });
  const retry = wizardPayload({ businessCategories: ['inner-wear'] });
  retry.admin.username = 'different-user';
  retry.admin.email = 'different@example.invalid';
  retry.shop.gstin = 'not-a-real-gstin';
  const beforeRetry = new Date();
  const { status, json } = await post('/api/install/wizard', retry);
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.type, 'success');
  assert.equal(
    json.data.username,
    'different-user',
    'the resubmitted owner identity is authoritative'
  );
  assert.ok(
    Array.isArray(json.data.recoveryCodes) && json.data.recoveryCodes.length > 0,
    'resume reissues recovery codes once'
  );
  assert.equal(json.data.gstin, null, 'a malformed GSTIN is never stored');
  assert.match(
    json.data.gstinNote || '',
    /not.*saved|not look like/i,
    'the drop is honest in the result'
  );

  assert.equal(await db.collection('users').countDocuments(), 1, 'no second account');
  const user = await db.collection('users').findOne({});
  assert.equal(user.username, 'different-user');
  assert.equal(user.email, 'different@example.invalid');
  assert.equal(user.authVersion, 1, 'rotating the password revokes pre-resume sessions');
  assert.ok(
    await require('../src/utils/password-match').passwordMatches(
      retry.admin.password,
      user.password
    ),
    'the resubmitted password signs in'
  );
  assert.equal(await db.collection('branches').countDocuments(), 1, 'no second branch');

  assert.ok(json.data.catalog.itemTypes >= 7, 'inner-wear item types seeded on the retry');
  const branch = await db.collection('branches').findOne({});
  const bra = await db.collection('item_types').findOne({ name: 'Bra', branch_id: branch._id });
  assert.ok(bra, 'catalog item types in the branch after the retry');

  assert.equal(branch.print_type, 'standard');
  assert.equal(branch.time_zone, 'Asia/Kolkata');
  assert.equal(
    json.data.locale.country,
    'India',
    'a resumed completion carries the locale handoff'
  );
  assert.equal(json.data.locale.time_zone, 'Asia/Kolkata');
  assert.equal(json.data.locale.currency_type, '₹');
  assert.ok(branch.updated_date >= beforeRetry, 'wizard branch writes advance the sync checkpoint');

  assert.ok(!branch.branch_gstin_number, 'no bad tax number on the branch');

  assert.equal(await db.collection('setup_submissions').countDocuments({ state: 'completed' }), 1);
  assert.equal(await db.collection('setup_submissions').countDocuments({ state: 'pending' }), 0);
  const statusResponse = await get('/api/install/status');
  assert.deepEqual(statusResponse.json.data, { users: 1, needsSetup: false });
  const bootstrapResponse = await get('/api/install/bootstrap-credentials');
  assert.equal(bootstrapResponse.status, 403);
});

test('once the resumed setup completes the wizard refuses again', async () => {
  const { status, json } = await post('/api/install/wizard', wizardPayload());
  assert.equal(status, 403);
  assert.match(json.message, /already complete/i);
  assert.equal(await db.collection('users').countDocuments(), 1);
  assert.equal(await db.collection('branches').countDocuments(), 1);
});
