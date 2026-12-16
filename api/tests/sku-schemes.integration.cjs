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

test('unknown item types fall back to the branch default scheme', async () => {
  const result = await skuSchemes.generateSku(db, context, {
    itemType: String(new ObjectId()),
    attributes: {},
  });
  assert.equal(result.sku, '001', `empty type fragment leaves no dangling separator, got ${result.sku}`);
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
  /* Compression (SKU-012) shrinks realistic inputs inside the budget, so a
     warning now needs an input even full compression cannot fit: the wide
     sequence alone keeps the compressed render over 16 characters. */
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

test('the generate route refuses a non-blank SKU: never overwrite', async () => {
  await assert.rejects(
    skuSchemes.generate(fakeReq({ body: { item_type: String(typeId), sku: 'TYPED-1', attributes: {} } })),
    /never overwritten/
  );
});

test('the generate route requires item write permission', async () => {
  await assert.rejects(
    skuSchemes.generate(
      fakeReq({ user: { usertype: 'staff', access: { item: { read: true, write: false } } }, body: { item_type: String(typeId) } })
    ),
    /permission/
  );
});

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
  const branchDefault = (await skuSchemes.seedSchemes(db, context)).find((s) => !s.item_type && !s.subcategory_id);
  await assert.rejects(
    skuSchemes.remove(fakeReq({ params: { id: String(branchDefault._id) } })),
    /business default cannot be removed/
  );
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

test('the list route seeds and presents schemes with a next-sequence preview', async () => {
  const result = await skuSchemes.list(fakeReq());
  assert.ok(result.schemes.length >= 2);
  const typed = result.schemes.find((s) => s.item_type === String(typeId));
  assert.equal(typed.item_type_name, 'Shirt');
  assert.equal(typeof typed.next_seq, 'number');
  assert.equal(result.canManage, true);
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

test('SKU-012: realistic garment inputs compress inside the 16-character guidance', () => {
  const template = '{type}-{brand}-{colour}-{size}-{seq:3}';
  /* Uncompressed when it fits: legacy rendering is unchanged for common inputs. */
  assert.equal(
    skuSchemes.render(template, { typeCode: 'SHT', attributes: { brand: 'Nike', colour: 'Navy', size: 'M' }, seq: 7 }),
    'SHT-NKE-NV-M-007'
  );
  /* The round-7 benchmark input: brand Amanté, colour White, size 32-C. */
  const compressed = skuSchemes.render(template, {
    typeCode: 'BRA',
    attributes: { brand: 'Amanté', colour: 'White', size: '32-C' },
    seq: 1,
  });
  assert.ok(compressed.length <= 16, `${compressed} fits the guidance`);
  assert.ok(compressed.startsWith('BRA'), 'type segment is never compressed away');
  assert.ok(compressed.endsWith('001'), 'sequence is never compressed away');
  assert.ok(!compressed.includes('--'), 'no doubled separators');
  /* Compression is deterministic: the same input always mints the same shape. */
  assert.equal(
    compressed,
    skuSchemes.render(template, { typeCode: 'BRA', attributes: { brand: 'Amanté', colour: 'White', size: '32-C' }, seq: 1 })
  );
  /* Vowel compression keeps a brand recognisable: consonants survive. */
  assert.ok(compressed.includes('AMN'), `${compressed} keeps the consonant brand fragment`);
});

test('SKU-012: compression never applies when the natural render already fits', () => {
  const template = '{type}-{brand}-{colour}-{size}-{seq:3}';
  /* Exactly 16 uncompressed: no compression, dashes preserved. */
  const sku = skuSchemes.render(template, { typeCode: 'BRA', attributes: { brand: 'Amanté', size: '32-C' }, seq: 1 });
  assert.equal(sku, 'BRA-AMAN-32C-001');
  assert.equal(sku.length, 16);
  /* O/I ambiguity stripping is untouched by compression. */
  assert.equal(skuSchemes.fragment('Ivory', 4), 'VRY');
  assert.equal(
    skuSchemes.render(template, { typeCode: 'TOP', attributes: { brand: 'Puma', colour: 'Olive', size: '40' }, seq: 9 }),
    'TP-PM-LV-40-009'
  );
});

test('SKU-012: sale search matches item name and barcode by default, so compressed SKUs stay findable', () => {
  /* The findability contract behind compression: operators type brand or
     item text at sale time. The default sales search fields cover the item
     NAME (built from type + brand + attributes) and BARCODE
     scans always work - neither depends on how compressed the SKU is. */
  const searchFields = require('../src/helpers/sales-search-fields');
  assert.ok(searchFields.DEFAULT_SEARCH.includes('name'), 'item name is always searched');
  assert.ok(searchFields.DEFAULT_SEARCH.includes('barcode'), 'barcode is always searched');
  const conditions = searchFields.conditions(null, 'amanté', /amanté/i);
  const columns = conditions.map((clause) => Object.keys(clause)[0]);
  assert.ok(columns.includes('name'), 'item text remains searchable');
  assert.ok(columns.includes('brand'), 'a typed brand fragment matches the structured brand field too');
  assert.ok(columns.includes('barcode_id') || columns.includes('barcodes'), 'typed/scanned barcodes match');
});
