'use strict';

/*
 * The first-run wizard against a real in-memory MongoDB and a real HTTP
 * server: the full flow, the idempotent replay, the register_state crash
 * regression, and the permission surface around every setup endpoint.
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
/* Desktop mode so recovery codes are generated - POSNIC_KEY alone resolves
   the runtime to 'cloud', where the existing install behaviour is no codes. */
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
      gstin: '22AAAAA0000A1Z5',
      country: 'India',
      country_id: '101',
      /* register_state deliberately absent: validation marks it optional and
         the install service used to crash on exactly this. */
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
    skuSchemeDefault: '{type}-{brand}-{colour}-{size}-{seq:3}',
    skuSchemeOverrides: { 'inner-wear': '{type}-{size}-{seq:4}' },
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
  process.env.MONGODB_URI = mongo.getUri('install_wizard_test');
  client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  db = client.db('install_wizard_test');

  /* Point the repositories at the in-memory server. initializeDB honours the
     URI set above; the statics pin it down so nothing reconnects elsewhere. */
  const BaseModel = require('../src/models/base.model');
  BaseModel.database = db;
  BaseModel.mongoClient = client;
  BaseModel._connectedUri = process.env.MONGODB_URI;

  const app = require('express')();
  /* The PRODUCTION setting, deliberately: app.js sets `trust proxy: 1`
     behind nginx, and the bootstrap-credentials spoofing regression only
     exists under it. Testing against a friendlier setting would prove
     nothing about the deployment that was attacked. */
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

test('install/status answers only the count and needsSetup before setup', async () => {
  const { status, json } = await get('/api/install/status');
  assert.equal(status, 200);
  assert.deepEqual(json.data, { users: 0, needsSetup: true });
});

test('bootstrap-credentials answers on loopback before setup', async () => {
  /* The test server listens on 127.0.0.1 and we fetch from it, so req.ip is
     loopback; no user exists yet. */
  const res = await fetch(base + '/api/install/bootstrap-credentials');
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.data.key, POSNIC_KEY);
  assert.equal(json.data.secret, POSNIC_SECRET);
});

test('bootstrap-credentials refuses a spoofed X-Forwarded-For even from a loopback socket', async () => {
  /* The attack: with `trust proxy: 1` a remote caller sending
     X-Forwarded-For: 127.0.0.1 made req.ip read as loopback and was handed
     the install key/secret. Two independent refusals now cover it:
     the decision reads the real TCP peer (a header cannot forge it), and a
     request carrying the header at all is treated as proxied - a proxied
     request cannot prove its originator sits at this machine. Here the
     socket genuinely IS loopback (the test client is), so a refusal can
     only come from the spoofed-header logic. */
  for (const spoofed of ['127.0.0.1', '::1', '127.0.0.1, 10.0.0.9']) {
    const res = await fetch(base + '/api/install/bootstrap-credentials', {
      headers: { 'X-Forwarded-For': spoofed },
    });
    assert.equal(res.status, 403, `spoofed ${spoofed} must be refused`);
    const json = await res.json();
    assert.equal(json.data, null, 'no credentials in a refusal');
  }
  /* The genuine local browser carries no forwarding header and is answered. */
  const genuine = await fetch(base + '/api/install/bootstrap-credentials');
  assert.equal(genuine.status, 200);
  assert.equal((await genuine.json()).data.key, POSNIC_KEY);
});

test('install/catalog serves the vertical menu without authentication', async () => {
  const { status, json } = await get('/api/install/catalog');
  assert.equal(status, 200);
  assert.equal(json.data.verticals.length, 7);
  assert.ok(json.data.verticals[0].subcategories.length > 0);
});

test('the wizard refuses without the install key and secret', async () => {
  const payload = wizardPayload();
  delete payload.key;
  delete payload.secret;
  const { status } = await post('/api/install/wizard', payload);
  assert.equal(status, 401);
});

test('the wizard validates the payload before installing anything', async () => {
  const bad = wizardPayload({ businessCategories: [] });
  const res = await post('/api/install/wizard', bad);
  assert.equal(res.status, 400);

  const mismatch = wizardPayload();
  mismatch.admin.password_confirm = 'different-password';
  const res2 = await post('/api/install/wizard', mismatch);
  assert.equal(res2.status, 400);
  assert.equal(await db.collection('users').countDocuments(), 0, 'nothing half-written');
});

test('a broken SKU template override is refused with a clear message before anything is written', async () => {
  /* No {seq:n} segment - the template can never stay unique, and a new shop
     must not be seeded with it. The message names the subcategory so the
     operator knows which input to fix. */
  const bad = wizardPayload({
    skuSchemeOverrides: { 'inner-wear': '{type}-{colour}-{size}' },
  });
  const res = await post('/api/install/wizard', bad);
  assert.equal(res.status, 400);
  const readable = (res.json.data && res.json.data.readable) || res.json.message || '';
  assert.match(readable, /inner-wear/);
  assert.match(readable, /seq/);
  assert.equal(await db.collection('users').countDocuments(), 0, 'nothing half-written');

  /* An over-long template string is a payload-shape refusal. */
  const long = wizardPayload({
    skuSchemeOverrides: { 'inner-wear': '{type}-{seq:3}-' + 'X'.repeat(200) },
  });
  const res2 = await post('/api/install/wizard', long);
  assert.equal(res2.status, 400);
  assert.equal(await db.collection('users').countDocuments(), 0);

  const badDefault = wizardPayload({ skuSchemeDefault: '{type}-{brand}' });
  const res3 = await post('/api/install/wizard', badDefault);
  assert.equal(res3.status, 400);
  assert.match((res3.json.data && res3.json.data.readable) || res3.json.message || '', /Business SKU scheme/);
  assert.equal(await db.collection('users').countDocuments(), 0);
});

test('full wizard flow: user, branch, catalog seed and print design, no register_state crash', async () => {
  const payload = wizardPayload();
  const { status, json } = await post('/api/install/wizard', payload);
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.type, 'success');
  assert.equal(json.data.username, 'ashaowner');
  assert.ok(
    Array.isArray(json.data.recoveryCodes) && json.data.recoveryCodes.length > 0,
    'recovery codes are in the first answer'
  );

  const user = await db.collection('users').findOne({ username: 'ashaowner' });
  assert.ok(user, 'admin user exists');
  const branch = await db.collection('branches').findOne({ license: user.license });
  assert.ok(branch, 'branch exists');
  assert.equal(branch.branch_name, 'Corner Textiles');
  assert.equal(branch.state, '', 'absent register_state installs as empty, no crash');

  /* The register_state regression precisely: default customer/supplier carry
     the optional state without throwing. */
  const customer = await db.collection('customers').findOne({ branch_id: branch._id });
  assert.equal(customer.state, '');
  const supplier = await db.collection('suppliers').findOne({ branch_id: branch._id });
  assert.equal(supplier.state, '');

  /* Catalog seeding landed. */
  assert.ok(json.data.catalog.itemTypes >= 7, 'inner-wear item types seeded');
  const bra = await db.collection('item_types').findOne({ name: 'Bra', branch_id: branch._id });
  assert.ok(bra, 'catalog item types in the new branch');

  /* SKU ownership landed as one business default plus the explicit
     subcategory exception - never as a template copied onto every item type. */
  assert.equal(bra.sku_scheme, undefined, 'item types do not own schemes');
  const skuWall = { branch_id: branch._id, license: user.license };
  const businessDefault = await db.collection('sku_schemes').findOne({ ...skuWall, item_type: null, subcategory_id: null });
  assert.equal(businessDefault.template, '{type}-{brand}-{colour}-{size}-{seq:3}', 'business default saved');
  const subcategoryOverride = await db.collection('sku_schemes').findOne({ ...skuWall, item_type: null, subcategory_id: 'inner-wear' });
  assert.equal(subcategoryOverride.template, '{type}-{size}-{seq:4}', 'explicit exception saved');
  assert.equal(await db.collection('sku_schemes').countDocuments({ ...skuWall, item_type: { $exists: true, $ne: null } }), 0,
    'no per-item-type scheme forest');
  assert.deepEqual(branch.inventory_internal_identifiers, {
    enabled: true,
    generate_barcode: true,
    generate_sku: true,
  }, 'wizard-enabled SKU generation with the whole printable chain (SKU and barcode)');

  /* The GSTIN round-tripped onto the branch's existing tax field - the same
     one branch settings edits and invoice printing reads. */
  assert.equal(json.data.gstin, '22AAAAA0000A1Z5', 'GSTIN in the wizard result');
  assert.equal(branch.branch_gstin_number, '22AAAAA0000A1Z5', 'GSTIN stored on the branch');

  /* Print design landed on the branch. */
  assert.equal(branch.print_type, 'standard', 'thermal paper maps onto the standard print type');
  assert.equal(branch.header_print, 'Corner Textiles');
  assert.equal(branch.footer_print, 'Thank you!');

  /* Status flips once a user exists. */
  const after1 = await get('/api/install/status');
  assert.deepEqual(after1.json.data, { users: 1, needsSetup: false });
});

test('a repeated setup_id replays the original result and creates nothing twice', async () => {
  const ledger = await db.collection('setup_submissions').findOne({});
  assert.ok(ledger, 'the first submit was recorded');
  assert.equal(ledger.result.recoveryCodes, null, 'plaintext recovery codes are not kept');
  assert.equal(ledger.result.gstin, '22AAAAA0000A1Z5', 'the GSTIN is part of the ledgered result');

  /* The same setup_id coming back over HTTP - the double-clicked submit. It
     replays even though a user now exists, because that user is its own. */
  const usersBefore = await db.collection('users').countDocuments();
  const branchesBefore = await db.collection('branches').countDocuments();
  const again = await post('/api/install/wizard', {
    ...wizardPayload(),
    setup_id: ledger.setup_id,
  });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.data.replayed, true);
  assert.equal(again.json.data.recoveryCodes, null, 'codes are shown once, never replayed');
  assert.match(again.json.data.recoveryNote, /shown once/);
  assert.equal(await db.collection('users').countDocuments(), usersBefore);
  assert.equal(await db.collection('branches').countDocuments(), branchesBefore);
});

test('once any user exists the wizard refuses with 403', async () => {
  const { status, json } = await post('/api/install/wizard', wizardPayload());
  assert.equal(status, 403);
  assert.match(json.message, /already complete/i);
  assert.equal(await db.collection('users').countDocuments(), 1, 'no second account');
  assert.equal(await db.collection('branches').countDocuments(), 1, 'no second branch');
});

test('bootstrap-credentials is loopback-only and dies after setup', async () => {
  /* After setup it refuses even from loopback. */
  const res = await fetch(base + '/api/install/bootstrap-credentials');
  assert.equal(res.status, 403);
});

test('status never leaks shop details', async () => {
  const { json } = await get('/api/install/status');
  assert.deepEqual(Object.keys(json.data).sort(), ['needsSetup', 'users']);
});

test('dropdown-derived country_id, state and currency round-trip into the installed shop', async () => {
  /* The shared install above deliberately omits register_state - it is the
     absent-state crash regression. The wizard refuses a second install on
     the same database by design, so the dropdown round-trip gets its own
     empty database on the same in-memory server: BaseModel.database is the
     process-wide handle the repositories read per call, and it goes back
     afterwards. */
  const BaseModel = require('../src/models/base.model');
  const originalDb = BaseModel.database;
  const fresh = client.db('install_wizard_roundtrip');
  BaseModel.database = fresh;
  try {
    const payload = wizardPayload();
    payload.shop.state = 'Tamil Nadu';
    payload.shop.country = 'India';
    payload.shop.country_id = '101';
    payload.shop.currency = 'INR';
    const { status, json } = await post('/api/install/wizard', payload);
    assert.equal(status, 200, JSON.stringify(json));

    const branch = await fresh.collection('branches').findOne({});
    assert.ok(branch, 'branch installed');
    assert.equal(branch.country, 'India', 'the country name round-trips');
    assert.equal(branch.country_id, '101', 'the dropdown country_id round-trips as a string');
    assert.equal(branch.state, 'Tamil Nadu', 'the dropdown state round-trips');

    /* The money: register_currency is the ISO-4217 code the currency
       dropdown carries, and the install resolves it against currency.json -
       code and symbol land on the branch. */
    const money = branch.currency_value && branch.currency_value[0];
    assert.equal(money.currency_text, 'INR', 'the ISO code resolved');
    assert.equal(money.currency_sign, '₹', 'its symbol came with it');

    /* The seeded default parties carry the same state, the path the original
       crash regression walked. */
    const customer = await fresh.collection('customers').findOne({ branch_id: branch._id });
    assert.equal(customer.state, 'Tamil Nadu');
    const supplier = await fresh.collection('suppliers').findOne({ branch_id: branch._id });
    assert.equal(supplier.state, 'Tamil Nadu');
  } finally {
    BaseModel.database = originalDb;
  }
});

test('an explicit currency override wins over the country default at install', async () => {
  /* The wizard auto-selects the country's currency but the operator can
     override it; the install must honour that override (a USD-priced shop
     in India). Same isolated-database arrangement as above. */
  const BaseModel = require('../src/models/base.model');
  const originalDb = BaseModel.database;
  const fresh = client.db('install_wizard_override');
  BaseModel.database = fresh;
  try {
    const payload = wizardPayload();
    payload.shop.state = 'Tamil Nadu';
    payload.shop.currency = 'USD';
    const { status, json } = await post('/api/install/wizard', payload);
    assert.equal(status, 200, JSON.stringify(json));
    const branch = await fresh.collection('branches').findOne({});
    const money = branch.currency_value && branch.currency_value[0];
    assert.equal(money.currency_text, 'USD', 'the override, not the country default');
    assert.equal(money.currency_sign, '$');
  } finally {
    BaseModel.database = originalDb;
  }
});
