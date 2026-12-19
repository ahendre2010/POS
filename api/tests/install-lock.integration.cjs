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
      username: 'asha' + crypto.randomBytes(4).toString('hex'),
      email: 'asha' + crypto.randomBytes(4).toString('hex') + '@example.invalid',
      password: 'Owner!pass194',
      password_confirm: 'Owner!pass194',
    },
    businessCategories: ['inner-wear'],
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
  process.env.MONGODB_URI = mongo.getUri('install_lock_test');
  client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  db = client.db('install_lock_test');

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

test('the lock document is mutually exclusive and releasable', async () => {
  const InstallRepository = require('../src/repositories/install.repository');
  const repo = new InstallRepository();

  const first = await repo.acquireInstallLock();
  assert.equal(first.acquired, true, 'first acquisition wins');
  const second = await repo.acquireInstallLock();
  assert.equal(second.acquired, false, 'a held lock refuses the second acquirer');

  await repo.releaseInstallLock(first.owner);
  const third = await repo.acquireInstallLock();
  assert.equal(third.acquired, true, 'a released lock can be taken again');
  await repo.releaseInstallLock(third.owner);
});

test('a stale lock from a crashed installer is reclaimed', async () => {
  const InstallRepository = require('../src/repositories/install.repository');
  const repo = new InstallRepository();

  await db.collection('install_state').insertOne({
    _id: 'install-lock',
    acquired_at: new Date(Date.now() - 20 * 60 * 1000),
  });
  const reclaimed = await repo.acquireInstallLock();
  assert.equal(reclaimed.acquired, true, 'a lease older than 15 minutes is debris');
  assert.ok(reclaimed.owner, 'the reclaimed lock has an owner token');
  await repo.releaseInstallLock(reclaimed.owner);

  await db.collection('install_state').insertOne({
    _id: 'install-lock',
    acquired_at: new Date(),
  });
  const refused = await repo.acquireInstallLock();
  assert.equal(refused.acquired, false, 'a live install keeps its lock');
  await db.collection('install_state').deleteMany({});
});

test('a corrupt lock timestamp is treated as crashed-installer debris', async () => {
  const InstallRepository = require('../src/repositories/install.repository');
  const repo = new InstallRepository();
  await db
    .collection('install_state')
    .insertOne({ _id: 'install-lock', owner: 'broken', acquired_at: 'not-a-date' });
  const lock = await repo.acquireInstallLock();
  assert.equal(lock.acquired, true);
  assert.ok(lock.owner);
  await repo.releaseInstallLock(lock.owner);
});

test('an older owner cannot release a reclaimed lock', async () => {
  const InstallRepository = require('../src/repositories/install.repository');
  const repo = new InstallRepository();

  const first = await repo.acquireInstallLock();
  assert.equal(first.acquired, true);
  await db.collection('install_state').deleteOne({ _id: 'install-lock' });
  await db.collection('install_state').insertOne({
    _id: 'install-lock',
    owner: 'new-owner',
    acquired_at: new Date(),
  });

  await repo.releaseInstallLock(first.owner);
  assert.equal(
    await db.collection('install_state').countDocuments(),
    1,
    'the new owner keeps the lock'
  );
  await repo.releaseInstallLock('new-owner');
  assert.equal(
    await db.collection('install_state').countDocuments(),
    0,
    'the owning installer releases it'
  );
});

test('two concurrent wizard submits install exactly one shop', async () => {
  const [a, b] = await Promise.all([
    post('/api/install/wizard', wizardPayload()),
    post('/api/install/wizard', wizardPayload()),
  ]);

  const outcomes = [a, b];
  const successes = outcomes.filter((o) => o.status === 200);
  const refusals = outcomes.filter((o) => o.status !== 200);
  assert.equal(
    successes.length,
    1,
    'exactly one submit installs: ' +
      JSON.stringify(outcomes.map((o) => [o.status, o.json.message]))
  );
  assert.equal(refusals.length, 1, 'the other is refused');
  assert.ok(
    /in progress|already contains a shop|already complete/i.test(refusals[0].json.message || ''),
    'the refusal is plain about why: ' + refusals[0].json.message
  );

  assert.equal(await db.collection('users').countDocuments(), 1, 'one user, not two');
  assert.equal(await db.collection('branches').countDocuments(), 1, 'one branch, not two');

  assert.equal(await db.collection('install_state').countDocuments(), 0, 'the lock is released');
});

test('a wizard submit racing /install/add still installs exactly one shop', async () => {
  const installPayload = {
    key: POSNIC_KEY,
    secret: POSNIC_SECRET,
    register_license: crypto.randomBytes(12).toString('hex'),
    register_companyname: 'Race Shop',
    register_address: '1 Street',
    register_fullnumber: '9876543210',
    register_userphone: '9876543210',
    register_country: 'India',
    register_countryid: '101',
    register_currency: 'INR',
    register_username: 'racer' + crypto.randomBytes(4).toString('hex'),
    register_useremail: 'racer' + crypto.randomBytes(4).toString('hex') + '@example.invalid',
    register_userpassword: 'Owner!pass194',
    register_password_confirm: 'Owner!pass194',
    register_firstname: 'Race',
    register_lastname: 'Racer',
    register_demo: false,
  };
  const [wiz, add] = await Promise.all([
    post('/api/install/wizard', wizardPayload()),
    post('/api/install/add', installPayload),
  ]);
  assert.notEqual(wiz.status, 200, 'the wizard refuses over a finished shop');
  assert.notEqual(add.status, 200, 'install/add refuses over an existing shop');
  assert.equal(await db.collection('users').countDocuments(), 1, 'still one user');
  assert.equal(await db.collection('branches').countDocuments(), 1, 'still one branch');
});
