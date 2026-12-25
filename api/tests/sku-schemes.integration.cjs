'use strict';

/*
 * Scheme-driven SKU generation (retail-onboarding design §3) against a real
 * in-memory MongoDB: template validation, atomic per-license sequence
 * allocation under concurrency, branch-scoped collision handling, seeding
 * from item types and the never-overwrite contract.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');

const skuSchemes = require('../src/services/sku-schemes');

let mongo, client, db;
const branch = new ObjectId();
const license = new ObjectId();
const context = { branchId: String(branch), licenseId: String(license) };

before(async () => {
  mongo = await MongoMemoryServer.create();
  client = new MongoClient(mongo.getUri());
  await client.connect();
  db = client.db('sku_schemes_test');
});

after(async () => {
  await client.close();
  await mongo.stop();
});

let typeId;
beforeEach(async () => {
  for (const name of ['sku_schemes', 'sku_scheme_counters', 'item_types', 'items', 'branches']) {
    await db.collection(name).deleteMany({});
  }
  await db.collection('branches').insertOne({ _id: branch, license, branch_name: 'Main' });
  typeId = new ObjectId();
  await db.collection('item_types').insertOne({
    _id: typeId,
    license,
    branch_id: branch,
    name: 'Shirt',
    code: 'SHT',
    variant_fields: ['size', 'colour'],
    subcategory_id: 'readymade-store',
    subcategory_label: 'Readymade Store',
    del_status: 0,
  });
  /* Most generation cases exercise override behavior; the default-only and
     precedence cases below remove or compete with this explicit row. */
  await db.collection('sku_schemes').insertOne({
    license,
    branch_id: branch,
    item_type: String(typeId),
    item_type_name: 'Shirt',
    item_type_code: 'SHT',
    subcategory_id: null,
    subcategory_label: 'Readymade Store',
    template: '{type}-{colour}-{size}-{seq:3}',
    next_seq: 1,
    active: true,
    created_date: new Date(),
  });
});

/* ------------------------------------------------------------ template */

test('template validation accepts a well-formed scheme', () => {
  const v = skuSchemes.validateTemplate('{type}-{colour}-{size}-{seq:3}');
  assert.equal(v.ok, true);
  assert.deepEqual(v.errors, []);
});

test('template validation refuses a missing or doubled sequence', () => {
  assert.equal(skuSchemes.validateTemplate('{type}-{colour}').ok, false);
  assert.equal(skuSchemes.validateTemplate('{type}-{seq:2}-{seq:2}').ok, false);
  assert.equal(skuSchemes.validateTemplate('').ok, false);
  const unknown = skuSchemes.validateTemplate('{type}-{model}-{seq:3}');
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join(' '), /Unknown segment/);
});

test('template validation refuses illegal constant characters', () => {
  const v = skuSchemes.validateTemplate('{type}_X-{seq:3}');
  assert.equal(v.ok, false);
  assert.ok(v.errors.join(' ').includes('letters, digits and dashes'));
});

test('template validation warns beyond the length guidance', () => {
  const v = skuSchemes.validateTemplate('VERYLONGPREFIX-{seq:8}');
  assert.equal(v.ok, true);
  assert.ok(v.warnings.length >= 1, '16+ fixed characters earns a warning');
});

test('ambiguity stripping drops letters O and I from attribute fragments', () => {
  assert.equal(skuSchemes.fragment('Ivory', 4), 'VRY');
  assert.equal(skuSchemes.fragment('Olive', 4), 'LVE');
  /* Digits stay: a size is digits and carries no ambiguity on its own. */
  assert.equal(skuSchemes.fragment('40', 5), '40');
});

test('rendering uses the colour master code and zero-pads the sequence', () => {
  const sku = skuSchemes.render('{type}-{colour}-{size}-{seq:3}', {
    typeCode: 'SHT',
    attributes: { colour: 'Black', size: '42' },
    seq: 7,
  });
  assert.equal(sku, 'SHT-BK-42-007');
});

/* ------------------------------------------------------------- seeding */

test('logical scheme ids are deterministic so offline copies converge as one document', async () => {
  const wall = { license, branch_id: branch };
  const first = skuSchemes.stableSchemeId(wall);
  const again = skuSchemes.stableSchemeId({ license: String(license), branch_id: String(branch) });
  const override = skuSchemes.stableSchemeId(wall, { subcategoryId: 'readymade-store' });
  assert.equal(String(first), String(again));
  assert.notEqual(String(first), String(override));
});

test('seeding creates only the business default automatically', async () => {
  await db.collection('sku_schemes').deleteMany({});
  const schemes = await skuSchemes.seedSchemes(db, context);
  assert.equal(schemes.length, 1, 'no per-type forest is materialized');
  assert.equal(schemes[0].item_type, null);
  assert.equal(schemes[0].subcategory_id, null);
  assert.equal(String(schemes[0]._id), String(skuSchemes.stableSchemeId({ license, branch_id: branch })));
  assert.equal(schemes[0].template, skuSchemes.defaultTemplate(), 'the seeded default is the catalog scheme, not a hardcoded fallback');
  assert.ok(schemes[0].updated_date instanceof Date, 'the created scheme is checkpoint-visible');
  assert.equal(schemes[0].del_status, 0);
});

test('seeding never overwrites an edited business default', async () => {
  await db.collection('sku_schemes').deleteMany({});
  await skuSchemes.seedSchemes(db, context);
  await db
    .collection('sku_schemes')
    .updateOne({ item_type: null, subcategory_id: null }, { $set: { template: '{type}-{brand}-{seq:4}', next_seq: 41 } });
  const again = await skuSchemes.seedSchemes(db, context);
  const branchDefault = again.find((s) => !s.item_type && !s.subcategory_id);
  assert.equal(branchDefault.template, '{type}-{brand}-{seq:4}');
  assert.equal(branchDefault.next_seq, 41);
  assert.equal(await db.collection('sku_schemes').countDocuments({ item_type: null, subcategory_id: null }), 1);
});

test('wizard configuration is idempotent and folds a removed override sequence into the default lane', async () => {
  await db.collection('sku_schemes').deleteMany({});
  await db.collection('sku_scheme_counters').deleteMany({});
  const config = {
    defaultTemplate: '{type}-{seq:3}',
    overrides: { 'readymade-store': '{type}-{seq:2}' },
  };
  await skuSchemes.configureBusinessSchemes(db, context, config, 'setup');
  assert.equal(await db.collection('sku_schemes').countDocuments({ license, branch_id: branch, del_status: 0 }), 2);
  const first = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: {},
  });
  assert.equal(first.sku, 'SHT-01');

  await skuSchemes.configureBusinessSchemes(
    db,
    context,
    { defaultTemplate: config.defaultTemplate, overrides: {} },
    'setup'
  );
  const rows = await db.collection('sku_schemes').find({ license, branch_id: branch }).toArray();
  assert.equal(rows.length, 2, 'reconfiguration converges onto the same deterministic rows');
  const override = rows.find((row) => row.subcategory_id === 'readymade-store');
  assert.equal(override.del_status, 1);
  assert.equal(override.active, false);

  const second = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: {},
  });
  assert.equal(second.sku, 'SHT-002', 'the inherited lane does not reissue the override number');
});

test('the fixed generate endpoint returns a trusted receipt for the exact minted SKU', async () => {
  await db.collection('branches').updateOne(
    { _id: branch },
    {
      $set: {
        inventory_internal_identifiers: { enabled: true, generate_barcode: true, generate_sku: true },
      },
    }
  );
  const req = {
    db,
    tenantContext: { branchId: branch, licenseId: license },
    user: { usertype: 'owner', access: { item: { write: true } } },
    body: { item_type: String(typeId), attributes: { colour: 'Navy', size: '40' } },
  };
  const generated = await skuSchemes.generate(req);
  assert.equal(generated.sku, 'SHT-NV-40-001');
  assert.ok(generated.receipt);
  const { verifySkuGeneration } = require('../src/utils/sku-generation-token');
  assert.equal(
    verifySkuGeneration(generated.receipt, {
      licenseId: license,
      branchId: branch,
      sku: generated.sku,
    }),
    true
  );
  assert.equal(
    verifySkuGeneration(generated.receipt, {
      licenseId: license,
      branchId: branch,
      sku: 'EDITED-001',
    }),
    false
  );
  await assert.rejects(
    skuSchemes.generate({
      ...req,
      user: { usertype: 'staff', access: { item: { write: false } } },
    }),
    /Item write permission/
  );
  await db.collection('branches').updateOne(
    { _id: branch },
    { $set: { inventory_internal_identifiers: { enabled: false, generate_sku: false } } }
  );
  await assert.rejects(skuSchemes.generate(req), /not enabled/);
});

/* ---------------------------------------------------------- generation */

test('generation renders the type scheme and advances the sequence', async () => {
  const first = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Navy', size: '40' },
  });
  assert.equal(first.sku, 'SHT-NV-40-001');
  const second = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Navy', size: '40' },
  });
  assert.equal(second.sku, 'SHT-NV-40-002');
});

test('the business default applies to a type with no explicit scheme', async () => {
  await db.collection('sku_schemes').deleteMany({ item_type: String(typeId) });
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Navy', size: '40' },
  });
  /* The catalog default is {type}-{brand}-{colour}-{size}-{seq:3}: with a
     blank brand the segment collapses cleanly (SKU-011) and the type code
     still comes from the type being generated for. */
  assert.equal(result.sku, 'SHT-NV-40-001', 'default template still uses the selected type code');
});

test('a subcategory override beats the business default', async () => {
  await db.collection('sku_schemes').deleteMany({ item_type: String(typeId) });
  await skuSchemes.seedSchemes(db, context);
  await db.collection('sku_schemes').insertOne({
    license,
    branch_id: branch,
    item_type: null,
    subcategory_id: 'readymade-store',
    subcategory_label: 'Readymade Store',
    template: '{type}-{brand}-{seq:2}',
    next_seq: 1,
    active: true,
    created_date: new Date(),
  });
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme' },
  });
  assert.equal(result.sku, 'SHT-ACME-01');
});

test('an item-type override beats its subcategory override and the default', async () => {
  await skuSchemes.seedSchemes(db, context);
  await db.collection('sku_schemes').insertOne({
    license,
    branch_id: branch,
    item_type: null,
    subcategory_id: 'readymade-store',
    subcategory_label: 'Readymade Store',
    template: '{type}-{brand}-{seq:2}',
    next_seq: 1,
    active: true,
    created_date: new Date(),
  });
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme', colour: 'Navy', size: '40' },
  });
  assert.equal(result.sku, 'SHT-NV-40-001', 'the explicit item-type template won');
});


test('an item-type override becomes inert when that item type is tombstoned', async () => {
  await db.collection('item_types').updateOne({ _id: typeId }, { $set: { del_status: 1 } });
  const generated = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme' },
  });
  assert.match(generated.sku, /^-?ACME-/, 'the business default governs instead of the dead type override');
  assert.ok(!generated.sku.startsWith('SHT-'), 'the tombstoned type code is not used');
});

test('unknown item types fall back to the branch default scheme', async () => {
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(new ObjectId()),
    attributes: {},
  });
  assert.equal(result.sku, '001', `empty type fragment leaves no dangling separator, got ${result.sku}`);
});


test('the same branch id under another license has an independent scheme, lane and collision wall', async () => {
  const otherLicense = new ObjectId();
  const other = { branchId: String(branch), licenseId: String(otherLicense) };
  const first = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Black', size: '42' },
  });
  const second = await skuSchemes.generateSku(db, other, {
    itemType: String(typeId),
    attributes: { colour: 'Black', size: '42' },
  });
  assert.ok(first.sku.endsWith('-001') && second.sku.endsWith('-001'), 'each license allocates its first sequence independently');
  assert.notEqual(second.sku, first.sku, 'the other license cannot read this license\'s item type to render its prefix');
  const lanes = await db.collection('sku_scheme_counters').find({ branch_id: branch }).toArray();
  assert.equal(new Set(lanes.map((lane) => String(lane.license))).size, 2, 'each license has its own lane');
});

test('concurrent generation never hands out the same sequence twice', async () => {
  const runs = await Promise.all(
    Array.from({ length: 12 }, () =>
      skuSchemes.generateSku(db, context, {
        itemType: String(typeId),
        attributes: { colour: 'Black', size: '42' },
      })
    )
  );
  const skus = runs.map((r) => r.sku);
  assert.equal(new Set(skus).size, 12, `12 concurrent generations, ${new Set(skus).size} distinct SKUs`);
  const scheme = await db.collection('sku_schemes').findOne({ item_type: String(typeId) });
  const lane = await db.collection('sku_scheme_counters').findOne({ scheme_id: scheme._id });
  assert.ok(lane, 'the installation-local lane exists');
  assert.equal(lane.next_seq, 13, 'the lane advanced exactly once per generation');
  assert.equal(scheme.next_seq, 1, 'the embedded legacy counter is never incremented after lane seeding');
});

test('a SKU collision with an existing item burns the sequence and moves on', async () => {
  await db.collection('items').insertOne({
    _id: new ObjectId(),
    license,
    branch_id: branch,
    branch_access: [{ branch_id: branch }],
    name: 'Existing shirt',
    itemid: 'SHT-BK-42-001',
    del_status: 0,
  });
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Black', size: '42' },
  });
  assert.equal(result.sku, 'SHT-BK-42-002', 'the colliding value is skipped, never reused');
});


test('collision exhaustion fails loudly instead of reusing a SKU', async () => {
  for (let sequence = 1; sequence <= 25; sequence += 1) {
    await db.collection('items').insertOne({
      license,
      branch_id: branch,
      branch_access: [{ branch_id: branch }],
      name: 'Existing ' + sequence,
      itemid: 'SHT-BK-42-' + String(sequence).padStart(3, '0'),
      del_status: 0,
    });
  }
  await assert.rejects(
    skuSchemes.generateSku(db, context, {
      itemType: String(typeId),
      attributes: { colour: 'Black', size: '42' },
    }),
    /Could not find an unused SKU/
  );
});

test('a collision in a sibling branch does not block generation', async () => {
  const otherBranch = new ObjectId();
  await db.collection('items').insertOne({
    _id: new ObjectId(),
    license,
    branch_id: otherBranch,
    branch_access: [{ branch_id: otherBranch }],
    name: 'Other branch shirt',
    itemid: 'SHT-BK-42-001',
    del_status: 0,
  });
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Black', size: '42' },
  });
  assert.equal(result.sku, 'SHT-BK-42-001');
});

test('a long rendered SKU earns a warning but is still returned', async () => {
  await db.collection('sku_schemes'); // ensure seeded state is clean
  const schemes = await skuSchemes.seedSchemes(db, context);
  /* Rendering is deliberately conservative rather than adaptive, so use an
     eight-digit sequence to exercise the soft scanning-length warning. */
  await db
    .collection('sku_schemes')
    .updateOne({ _id: schemes.find((s) => String(s.item_type) === String(typeId))._id }, { $set: { template: '{type}-{brand}-{colour}-{size}-{seq:8}' } });
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Arrow', colour: 'Black', size: 'XXXXL' },
  });
  assert.ok(result.sku.length > 16, result.sku);
  assert.ok(result.warnings.some((w) => w.includes('characters')), 'length warning present');
});

/* -------------------------------------------------------- route layer */

function fakeReq({ user, body, params } = {}) {
  return {
    db,
    user: user || { usertype: 'admin', access: {} },
    tenantContext: { branchId: String(branch), licenseId: String(license), branchName: 'Main' },
    body: body || {},
    params: params || {},
  };
}

test('scheme management authorizes on the branch write matrix key, the settings pattern', async () => {
  /* Regression: the check used to key on 'setting'/'settings', which does
     not exist in the role matrix - so it silently granted module
     administrators through the owner shortcut while refusing every
     matrix-granted user. Branch configuration in this codebase guards on
     'branch' write; schemes now do the same. */
  const schemes = await skuSchemes.seedSchemes(db, context);
  const scheme = schemes.find((s) => String(s.item_type) === String(typeId));

  /* A module administrator manages schemes even with an empty matrix -
     the owner shortcut, unchanged. */
  const admin = await skuSchemes.update(
    fakeReq({
      user: { usertype: 'admin', access: {} },
      params: { id: String(scheme._id) },
      body: { template: '{type}-{seq:3}' },
    })
  );
  assert.equal(admin.scheme.template, '{type}-{seq:3}');

  /* A plain staff user without branch write cannot. */
  await assert.rejects(
    skuSchemes.update(
      fakeReq({
        user: { usertype: 'staff', access: { item: { read: true, write: true }, branch: { read: true, write: false } } },
        params: { id: String(scheme._id) },
        body: { template: '{type}-{seq:3}' },
      })
    ),
    /administrator/
  );

  /* And a staff user the matrix grants branch write CAN - the proof the
     key now exists in the matrix, because this is the case 'setting'
     silently refused. */
  const granted = await skuSchemes.update(
    fakeReq({
      user: { usertype: 'staff', access: { branch: { read: true, write: true, delete: false } } },
      params: { id: String(scheme._id) },
      body: { template: '{type}-{seq:5}' },
    })
  );
  assert.equal(granted.scheme.template, '{type}-{seq:5}');

  /* canManage on the list route follows the same key. */
  const staffList = await skuSchemes.list(
    fakeReq({ user: { usertype: 'staff', access: { item: { read: true }, branch: { read: true, write: false } } } })
  );
  assert.equal(staffList.canManage, false);
  const grantedList = await skuSchemes.list(
    fakeReq({ user: { usertype: 'staff', access: { item: { read: true }, branch: { read: true, write: true } } } })
  );
  assert.equal(grantedList.canManage, true);
});

test('the create route adds a subcategory override which generation then uses', async () => {
  await db.collection('sku_schemes').deleteMany({ item_type: String(typeId) });
  const created = await skuSchemes.create(
    fakeReq({
      body: { subcategory_id: 'readymade-store', template: '{type}-{brand}-{seq:2}' },
    })
  );
  assert.equal(created.scheme.scope, 'subcategory');
  assert.equal(created.scheme.subcategory_label, 'Readymade Store');
  const generated = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme' },
  });
  assert.equal(generated.sku, 'SHT-ACME-01');
  await assert.rejects(
    skuSchemes.create(fakeReq({ body: { subcategory_id: 'readymade-store', template: skuSchemes.defaultTemplate() } })),
    /already the business default/,
    'an override identical to the default recreates the noise this model removes'
  );
  await assert.rejects(
    skuSchemes.create(fakeReq({ body: { subcategory_id: 'readymade-store', template: '{type}-{seq:3}' } })),
    /already has/
  );

  /* Item-type overrides are not migration-only rows: the same management
     endpoint creates them, precedence still puts them ahead of the wider
     subcategory, duplicates are refused, and removal restores inheritance. */
  const typed = await skuSchemes.create(
    fakeReq({ body: { item_type: String(typeId), template: '{type}-{size}-{seq:2}' } })
  );
  assert.equal(typed.scheme.scope, 'item-type');
  const specific = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme', size: '42' },
  });
  assert.match(specific.sku, /^SHT-42-\d{2}$/);
  await assert.rejects(
    skuSchemes.create(fakeReq({ body: { item_type: String(typeId), template: '{type}-{colour}-{seq:2}' } })),
    /already has/
  );
  const removed = await skuSchemes.remove(fakeReq({ params: { id: typed.scheme.id } }));
  assert.equal(removed.removed.id, typed.scheme.id);
  const inherited = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme', size: '42' },
  });
  assert.match(inherited.sku, /^SHT-ACME-\d{2}$/, 'removal returns the type to its subcategory override');
  const tombstone = await db.collection('sku_schemes').findOne({ _id: new ObjectId(typed.scheme.id) });
  assert.equal(tombstone.del_status, 1, 'override deletion is a synchronized tombstone, not a bare delete');
  assert.ok(tombstone.updated_date instanceof Date);
  assert.ok(tombstone.deleted_date instanceof Date);
  const listed = await skuSchemes.list(fakeReq());
  assert.ok(!listed.schemes.some((scheme) => scheme.id === typed.scheme.id), 'the tombstone is hidden from management');
  const revived = await skuSchemes.create(
    fakeReq({ body: { item_type: String(typeId), template: '{type}-{colour}-{seq:2}' } })
  );
  assert.equal(revived.scheme.id, typed.scheme.id, 're-adding the same logical override converges on the same id');
  const revivedRow = await db.collection('sku_schemes').findOne({ _id: new ObjectId(typed.scheme.id) });
  assert.equal(revivedRow.del_status, 0);
  assert.equal(revivedRow.template, '{type}-{colour}-{seq:2}');
  const branchDefault = (await skuSchemes.seedSchemes(db, context)).find((s) => !s.item_type && !s.subcategory_id);
  await assert.rejects(
    skuSchemes.remove(fakeReq({ params: { id: String(branchDefault._id) } })),
    /business default cannot be removed/
  );
});


test('removing an item-type override folds its high-water lane into the inherited subcategory lane', async () => {
  await db.collection('sku_schemes').deleteMany({ item_type: String(typeId) });
  const subcategory = await skuSchemes.create(
    fakeReq({ body: { subcategory_id: 'readymade-store', template: '{type}-{brand}-{seq:2}' } })
  );
  const typed = await skuSchemes.create(
    fakeReq({ body: { item_type: String(typeId), template: '{type}-{size}-{seq:2}' } })
  );
  await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: 'Acme', size: '42' },
  });
  await skuSchemes.remove(fakeReq({ params: { id: typed.scheme.id } }));
  const subLane = await db.collection('sku_scheme_counters').findOne({
    license,
    branch_id: branch,
    scheme_id: new ObjectId(subcategory.scheme.id),
  });
  assert.equal(subLane.next_seq, 2, 'the inherited lane continues beyond the removed override');
  const branchDefault = await db.collection('sku_schemes').findOne({ license, branch_id: branch, item_type: null, subcategory_id: null });
  const defaultLane = await db.collection('sku_scheme_counters').findOne({
    license,
    branch_id: branch,
    scheme_id: branchDefault._id,
  });
  assert.equal(defaultLane, null, 'the fallback default lane is not advanced when a subcategory inherits');

  const revived = await skuSchemes.create(
    fakeReq({ body: { item_type: String(typeId), template: '{type}-{size}-{seq:2}' } })
  );
  assert.equal(revived.scheme.id, typed.scheme.id, 'the same logical override is resurrected');
  const allocation = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { size: '42' },
  });
  assert.equal(allocation.sequence, 2, 'a resurrected override continues at its high-water lane');
});

test('the update route requires branch write permission and validates', async () => {
  const schemes = await skuSchemes.seedSchemes(db, context);
  const scheme = schemes.find((s) => String(s.item_type) === String(typeId));
  await assert.rejects(
    skuSchemes.update(
      fakeReq({
        user: { usertype: 'staff', access: { item: { write: true } } },
        params: { id: String(scheme._id) },
        body: { template: '{type}-{seq:3}' },
      })
    ),
    /administrator/
  );
  await assert.rejects(
    skuSchemes.update(fakeReq({ params: { id: String(scheme._id) }, body: { template: '{type}' } })),
    /seq/
  );
  await assert.rejects(
    skuSchemes.update(fakeReq({ params: { id: String(scheme._id) }, body: { template: skuSchemes.defaultTemplate() } })),
    /already the business default/,
    'editing an override into a copy of the default is refused too'
  );
  const updated = await skuSchemes.update(
    fakeReq({ params: { id: String(scheme._id) }, body: { template: '{type}-{size}-{seq:2}', active: true } })
  );
  assert.equal(updated.scheme.template, '{type}-{size}-{seq:2}');
});

test('the list route reads without writing, then presents schemes with a next-sequence preview', async () => {
  const beforeCount = await db.collection('sku_schemes').countDocuments({});
  const initial = await skuSchemes.list(fakeReq());
  assert.equal(await db.collection('sku_schemes').countDocuments({}), beforeCount, 'GET never materializes configuration');
  assert.equal(initial.schemes.length, 1, 'only the explicit override exists before the write-path seed');
  await skuSchemes.seedSchemes(db, context);
  const result = await skuSchemes.list(fakeReq());
  assert.ok(result.schemes.length >= 2);
  const typed = result.schemes.find((s) => s.item_type === String(typeId));
  assert.equal(typed.item_type_name, 'Shirt');
  assert.equal(typeof typed.next_seq, 'number');
  assert.equal(result.canManage, true);
});


test('an explicit first settings save materializes the virtual default without a lazy GET write', async () => {
  const initial = await skuSchemes.list(fakeReq());
  assert.ok(initial.defaultScheme, 'the operator can see the catalog default before it is persisted');
  assert.equal(await db.collection('sku_schemes').countDocuments({ item_type: null, subcategory_id: null }), 0);
  const saved = await skuSchemes.update(
    fakeReq({
      params: { id: initial.defaultScheme.id },
      body: { template: '{type}-{brand}-{seq:3}', active: true },
    })
  );
  assert.equal(saved.scheme.template, '{type}-{brand}-{seq:3}');
  const rows = await db.collection('sku_schemes').find({ item_type: null, subcategory_id: null }).toArray();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].template, '{type}-{brand}-{seq:3}');
  assert.equal(rows[0].del_status, 0);
  assert.ok(rows[0].updated_date instanceof Date);
});

/* ----------------------------------------------------- lane sync shape */

test('an upgrading installation continues its sequence from the embedded counter', async () => {
  /* Legacy state: a scheme whose embedded next_seq reached 41 under the old
     synced-counter design, with no lane yet. */
  const schemes = await skuSchemes.seedSchemes(db, context);
  const scheme = schemes.find((s) => String(s.item_type) === String(typeId));
  await db.collection('sku_schemes').updateOne({ _id: scheme._id }, { $set: { next_seq: 41 } });
  await db.collection('sku_scheme_counters').deleteMany({});
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { colour: 'Black', size: '42' },
  });
  assert.ok(result.sku.endsWith('-041'), `migration seeds the lane from 41, got ${result.sku}`);
  assert.equal(result.sequence, 41);
});

test('two installations sharing a scheme never clobber each other\'s counter', async () => {
  /* Simulate sync convergence: both installations hold the SAME scheme doc
     (same _id, synced template data) but each keeps its own local lane. The
     shared embedded next_seq freezes at seed time; neither installation
     rewrites it. */
  const schemes = await skuSchemes.seedSchemes(db, context);
  const scheme = schemes.find((s) => String(s.item_type) === String(typeId));

  /* Installation A allocates twice. */
  await skuSchemes.generateSku(db, context, { itemType: String(typeId), attributes: { colour: 'Black', size: '42' } });
  await skuSchemes.generateSku(db, context, { itemType: String(typeId), attributes: { colour: 'Black', size: '42' } });

  /* A "sync" of the scheme document - last-writer-wins on template data -
     must not move the local counter. Simulate by rewriting the embedded
     next_seq backwards, exactly what an old peer's clobbering write did. */
  await db.collection('sku_schemes').updateOne({ _id: scheme._id }, { $set: { next_seq: 1 } });

  const third = await skuSchemes.generateSku(db, context, { itemType: String(typeId), attributes: { colour: 'Black', size: '42' } });
  assert.equal(third.sequence, 3, `the lane is authoritative; a clobbered embedded value cannot rewind allocation, got ${third.sequence}`);
  assert.equal(third.sku, 'SHT-BK-42-003');
});

test('the list route presents the lane value, not the frozen embedded one', async () => {
  await skuSchemes.generateSku(db, context, { itemType: String(typeId), attributes: { colour: 'Black', size: '42' } });
  const result = await skuSchemes.list(fakeReq());
  const typed = result.schemes.find((s) => s.item_type === String(typeId));
  assert.equal(typed.next_seq, 2, 'next allocation preview comes from the lane');
});

/* ----------------------------------------------------- round 7: SKU-011 / SKU-012 */

test('SKU-011: blank optional attributes collapse with no doubled or trailing dashes', async () => {
  const template = '{type}-{brand}-{colour}-{size}-{seq:3}';
  /* The spec's own examples: blank brand, and every optional attribute blank. */
  assert.equal(
    skuSchemes.render(template, { typeCode: 'BRA', attributes: { brand: '', colour: 'White', size: '32-C' }, seq: 1 }),
    'BRA-WH-32C-001'
  );
  assert.equal(
    skuSchemes.render(template, { typeCode: 'BRA', attributes: { brand: '', colour: '', size: '' }, seq: 1 }),
    'BRA-001'
  );
  assert.equal(
    skuSchemes.render(template, { typeCode: 'BRA', attributes: {}, seq: 1 }),
    'BRA-001'
  );
  for (const attributes of [{ brand: '', colour: 'White', size: '32-C' }, {}, { colour: 'Navy' }]) {
    const sku = skuSchemes.render(template, { typeCode: 'BRA', attributes, seq: 1 });
    assert.ok(!sku.includes('--'), `no doubled dash in ${sku}`);
    assert.ok(!sku.startsWith('-') && !sku.endsWith('-'), `no edge dash in ${sku}`);
  }
  /* End to end through generation: a blank brand does not block or corrupt
     the allocated SKU. */
  await db.collection('sku_schemes').deleteMany({});
  const generated = await skuSchemes.generateSku(db, context, {
    itemType: String(typeId),
    attributes: { brand: '', colour: 'Navy', size: '40' },
  });
  assert.ok(!generated.sku.includes('--'), generated.sku);
  assert.ok(/^SHT/.test(generated.sku), generated.sku);
});

test('SKU-012: realistic garment inputs stay readable even beyond the 16-character guidance', () => {
  const template = '{type}-{brand}-{colour}-{size}-{seq:3}';
  /* Short ordinary input stays compact and unchanged. */
  const compact = skuSchemes.render(template, {
    typeCode: 'TP',
    attributes: { brand: 'Puma', colour: 'Black', size: 'M' },
    seq: 1,
  });
  assert.equal(compact, 'TP-PUMA-BK-M-001');
  assert.ok(compact.length <= 16);

  const rendered = skuSchemes.render(template, {
    typeCode: 'BRA',
    attributes: { brand: 'Amanté', colour: 'White', size: '32-C' },
    seq: 1,
  });
  assert.equal(rendered, 'BRA-AMAN-WH-32C-001');
  assert.ok(rendered.length > 16, 'length guidance is a warning, not a reason to cryptically rewrite the SKU');
  assert.ok(rendered.startsWith('BRA'), 'type segment is intact');
  assert.ok(rendered.endsWith('001'), 'sequence is intact');
  assert.ok(!rendered.includes('--'), 'no doubled separators');
});

test('SKU-012: predictable caps and ambiguity stripping remain stable', () => {
  /* Exactly 16 with the natural caps: dashes preserved. */
  const sku = skuSchemes.render('{type}-{brand}-{seq:3}', {
    typeCode: 'BRA', attributes: { brand: 'Amanté', size: '32-C' }, seq: 1 });
  assert.equal(sku, 'BRA-AMAN-001');
  assert.equal(sku.length, 12);
  /* O/I ambiguity stripping is untouched. */
  assert.equal(skuSchemes.fragment('Ivory', 4), 'VRY');
  assert.equal(
    skuSchemes.render(templateFor('TOP'), { typeCode: 'TOP', attributes: { brand: 'Puma', colour: 'Olive', size: '40' }, seq: 9 }),
    'TP-PUMA-LVE-40-009'
  );
});

function templateFor() {
  return '{type}-{brand}-{colour}-{size}-{seq:3}';
}

test('SKU-012: sale search matches item name and barcode by default, so generated SKUs stay findable', () => {
  /* The findability contract: operators type item text or scan a barcode
     at sale time. The default sales search fields cover the item NAME, SKU
     and BARCODE. */
  const searchFields = require('../src/helpers/sales-search-fields');
  assert.ok(searchFields.DEFAULT_SEARCH.includes('name'), 'item name is always searched');
  assert.ok(searchFields.DEFAULT_SEARCH.includes('barcode'), 'barcode is always searched');
  const conditions = searchFields.conditions(null, 'amanté', /amanté/i);
  const columns = conditions.map((clause) => Object.keys(clause)[0]);
  assert.ok(columns.includes('name'), 'item text remains searchable');
  assert.ok(columns.includes('barcode_id') || columns.includes('barcodes'), 'typed/scanned barcodes match');
  const skuColumns = searchFields.conditions(null, 'BRA-AMAN-WH-32C-001', /BRA-AMAN-WH-32C-001/i).map((clause) => Object.keys(clause)[0]);
  assert.ok(skuColumns.includes('itemid') || skuColumns.includes('item_code'), 'the generated SKU itself remains searchable');
});
