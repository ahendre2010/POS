// Focused inventory-onboarding intake contract tests. Uses an in-memory Mongo
// database only; no shop database or customer records are involved.
const { test, before: beforeAll, after: afterAll, beforeEach } = require('node:test');
const { expect } = require('expect');
const jest = require('jest-mock');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient, ObjectId } = require('mongodb');
const BaseModel = require('../src/models/base.model');
const Branch = require('../src/models/branch.model');
const identifierSettings = require('../src/services/internal-identifier-settings');
const intake = require('../src/services/item-intake-batches');
const internalIdentifiers = require('../src/services/internal-identifiers');

let mem;
let client;
let db;
let ctx;

const references = async () => {
  const docs = {};
  for (const [name, doc] of Object.entries({
    categories: { name: 'Grocery' },
    unit: { name: 'piece', value: 'piece' },
    grouptax: { name: 'GST 5%', rate: 5, tax_group: 'yes', tax_fields: [] },
    suppliers: { name: 'ABC Traders' },
  })) {
    const result = await db.collection(name).insertOne({
      ...doc,
      branch_id: ctx.branchId,
      license: ctx.licenseId,
      created_date: new Date(),
      updated_date: new Date(),
    });
    docs[name] = result.insertedId;
  }
  return docs;
};

const row = (overrides = {}) => ({
  row_key: 'r1',
  name: 'Tata Salt 1kg',
  sku: '91123456',
  barcode: '8901234567890',
  alternate_barcodes: [],
  selling_price: 28,
  cost_price: 24,
  mrp_price: 30,
  category: 'Grocery',
  unit: 'piece',
  tax: 'GST 5%',
  supplier: 'ABC Traders',
  generate: { sku: false, barcode: false },
  ...overrides,
});

const create = (rows, batchId = 'batch-test-1', options = {}) =>
  intake.createBatch(rows, ctx, { batchId, allowGeneration: true, ...options });

beforeAll(
  async () => {
    mem = await MongoMemoryServer.create();
    client = await MongoClient.connect(mem.getUri());
    db = client.db('item-intake-test');
    BaseModel.database = db;
    jest.spyOn(Branch, 'findOne').mockImplementation((filter) => ({
      select: () => ({ lean: () => db.collection('branches').findOne(filter) }),
    }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
  },
  { timeout: 120000 }
);

beforeEach(async () => {
  await db.dropDatabase();
  ctx = {
    branchId: new ObjectId(),
    licenseId: new ObjectId(),
    userName: 'Test operator',
    userId: new ObjectId(),
  };
  await db.collection('branches').insertOne({
    _id: ctx.branchId,
    license: ctx.licenseId,
    branch_name: 'Main',
    item_stock_default: 'track_quantities',
    inventory_internal_identifiers: {
      enabled: true,
      generate_barcode: true,
      generate_sku: true,
    },
  });
  await references();
});

afterAll(async () => {
  Branch.findOne.mockRestore();
  console.log.mockRestore();
  BaseModel.database = null;
  await client?.close();
  await mem?.stop();
});

test('the HTTP controller refuses callers without item write permission', async () => {
  const controller = require('../src/controllers/items.controller');
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  await controller.intakeBatch(
    { user: { access: { item: { write: false } } }, body: { rows: [] } },
    res
  );
  expect(res.statusCode).toBe(403);
});

test('internal identifier candidates use their non-sequential eight-digit ranges', () => {
  for (let i = 0; i < 30; i += 1) {
    expect(internalIdentifiers.candidate()).toMatch(/^2\d{7}$/);
    expect(internalIdentifiers.candidate('sku')).toMatch(/^9\d{7}$/);
  }
});

test('direct identifier generation accepts sku requests without confusing them for barcodes', async () => {
  const result = await internalIdentifiers.generateValues({
    collection: db.collection('items'),
    branchId: ctx.branchId,
    licenseId: ctx.licenseId,
    requests: [{ rowKey: 'sku-row', kind: 'sku' }],
  });
  expect(result.errors['sku-row']).toBeUndefined();
  expect(result.values['sku-row'].kind).toBe('sku');
  expect(result.values['sku-row'].value).toMatch(/^9\d{7}$/);
  expect(result.values['sku-row'].symbology).toBeNull();
});

test('direct identifier generation refuses duplicate row keys rather than overwriting a value', async () => {
  const result = await internalIdentifiers.generateValues({
    collection: db.collection('items'),
    branchId: ctx.branchId,
    licenseId: ctx.licenseId,
    requests: [
      { rowKey: 'same-row', kind: 'barcode' },
      { rowKey: 'same-row', kind: 'barcode' },
    ],
  });
  expect(result.values['same-row']).toBeUndefined();
  expect(result.errors['same-row'].code).toBe('invalid-request');
});

test('identifier consent persists on the synchronized branch document and reads normalize it', async () => {
  const SettingModel = require('../src/models/setting.model');
  const model = new SettingModel();
  model.setContext({
    branchId: ctx.branchId,
    licenseId: ctx.licenseId,
    user: { _id: new ObjectId(), username: 'Test operator', access: {} },
  });
  const consent = { enabled: true, generate_barcode: true, generate_sku: false };
  const saved = await model.updateCommonSettings({ inventory_internal_identifiers: consent });
  expect(saved.status).toBe(true);
  expect(await db.collection('branch_preferences').countDocuments()).toBe(0);
  const branch = await db.collection('branches').findOne({ _id: ctx.branchId });
  expect(branch.inventory_internal_identifiers).toEqual(consent);

  const req = {
    db,
    tenantContext: { branchId: ctx.branchId, licenseId: ctx.licenseId },
    user: {
      usertype: 'staff',
      access: { item: { read: true }, branch: { read: true, write: true } },
    },
  };
  const loaded = await identifierSettings.read(req);
  expect(loaded.values).toEqual(consent);
  expect(loaded.canManage).toBe(true);
});

test('batch id, row count and repeated row keys reject before any write', async () => {
  const badBatch = await create([row()], 'bad!');
  expect(badBatch.status).toBe('rejected');
  expect(badBatch.rows[0].errors[0].field).toBe('batch_id');

  const tooMany = await intake.createBatch(
    Array.from({ length: 501 }, (_, index) => row({ row_key: `r${index}` })),
    ctx,
    { batchId: 'batch-too-many', allowGeneration: true }
  );
  expect(tooMany.status).toBe('rejected');
  expect(tooMany.rows[0].errors[0].field).toBe('rows');

  const repeated = await create(
    [row({ row_key: 'same' }), row({ row_key: 'same', name: 'Repeated key' })],
    'batch-repeated-key'
  );
  expect(repeated.status).toBe('rejected');
  expect(repeated.rows[1].errors[0].field).toBe('row_key');
  expect(await db.collection('items').countDocuments()).toBe(0);
});

test('ordinary invalid rows write nothing and return row-specific errors', async () => {
  const result = await create([
    row({ row_key: 'bad-price', selling_price: 'oops' }),
    row({
      row_key: 'bad-schema',
      name: { bad: true },
      alternate_barcodes: 'not-a-list',
      generate: 'yes',
    }),
    row({ row_key: 'bad-reference', category: 'No such category' }),
    row({ row_key: 'dupe-a', sku: 'SAME', barcode: 'SAMEBC' }),
    row({ row_key: 'dupe-b', sku: 'SAME', barcode: 'SAMEBC', name: 'Other' }),
  ]);
  expect(result.status).toBe('rejected');
  expect(result.rows.find((r) => r.row_key === 'bad-price').errors[0].field).toBe('selling_price');
  expect(result.rows.find((r) => r.row_key === 'bad-schema').errors.map((e) => e.field)).toEqual(
    expect.arrayContaining(['name', 'alternate_barcodes', 'generate'])
  );
  expect(result.rows.find((r) => r.row_key === 'bad-reference').errors[0].field).toBe('category');
  expect(result.rows.find((r) => r.row_key === 'dupe-b').errors.length).toBeGreaterThan(0);
  expect(await db.collection('items').countDocuments()).toBe(0);
  expect(await db.collection('stocklogs').countDocuments()).toBe(0);
});

test('generation composes the nested write lock without deadlock and fills only opted-in blanks', async () => {
  const result = await create(
    [
      row({
        sku: '',
        barcode: '',
        generate: { sku: true, barcode: true },
      }),
    ],
    'batch-generate'
  );
  expect(result.status).toBe('created');
  /* Scheme-rendered, never the bare numeric fallback: the batch delegates SKU
     generation to the branch default scheme, whose blank type/brand/colour/
     size segments collapse away and leave the zero-padded sequence. The
     barcode has no scheme and still comes from the reserved numeric range. */
  expect(result.rows[0].itemid).toBe('001');
  expect(result.rows[0].barcode_id).toMatch(/^2\d{7}$/);
  const item = await db.collection('items').findOne({ _id: new ObjectId(result.rows[0].item_id) });
  expect(item.available_quantity).toBe(0);
  expect(typeof item.unit_id).toBe('string');
  expect(item.intake_batch_id).toBe('batch-generate');
  expect(item.intake_row_key).toBe('r1');
  expect(item.identifier_provenance).toEqual({
    sku: 'generated-internal',
    barcode: 'generated-internal',
  });
  expect(await db.collection('stocklogs').countDocuments()).toBe(0);
});

test('a simple name and price row can save without references or identifiers', async () => {
  const simple = row({
    sku: '',
    barcode: '',
    category: '',
    unit: '',
    tax: '',
    supplier: '',
    generate: { sku: false, barcode: false },
  });
  delete simple.cost_price;
  delete simple.mrp_price;
  const result = await create([simple], 'batch-simple');
  expect(result.status).toBe('created');
  expect(result.rows[0].itemid).toBe('1');
  const item = await db.collection('items').findOne({ _id: new ObjectId(result.rows[0].item_id) });
  expect(item.category_id).toBe('');
  expect(item.supplier_id).toBe('');
  expect(item.barcode_id).toBe('');
  expect(item.identifier_provenance).toEqual({ sku: 'generated-internal', barcode: null });
});

test('ordinary item writes cannot forge intake provenance or batch identity', async () => {
  const ItemRepository = require('../src/repositories/item.repository');
  const repository = new ItemRepository();
  const result = await repository.upsertItem(
    {
      name: 'Ordinary form item',
      sku_id: 'ORDINARY1',
      barcode_id: 'ORDINARYBC',
      selling_price: 10,
      company_price: 8,
      mrp_price: 10,
      identifier_provenance: { sku: 'generated-internal', barcode: 'generated-internal' },
    },
    '',
    { ...ctx, loggedUserName: 'Test operator', loggedUserId: ctx.userId }
  );
  expect(result.status).toBe(true);
  const item = await db.collection('items').findOne({ itemid: 'ORDINARY1' });
  expect(item.intake_batch_id).toBeUndefined();
  expect(item.intake_row_key).toBeUndefined();
  /* The forged generated-internal provenance in the payload does not survive.
     In this port the ordinary create path records its own honest provenance
     for operator-typed identifiers (see _applyCreateIdentifierPolicy); what
     matters for the forgery guard is that it can never claim generation. */
  expect(item.identifier_provenance).toEqual({ sku: 'operator', barcode: 'operator' });
});

test('a browser-generated SKU with its server receipt persists generated provenance', async () => {
  const { signSkuGeneration } = require('../src/utils/sku-generation-token');
  const sku = 'SHT-NAVY-001';
  const receipt = signSkuGeneration({
    licenseId: ctx.licenseId,
    branchId: ctx.branchId,
    sku,
    schemeId: 'scheme-1',
    sequence: 1,
  });
  const generated = await create([
    row({ sku, barcode: '8900000000011', sku_generation_receipt: receipt }),
  ]);
  expect(generated.status).toBe('created');
  const trusted = await db.collection('items').findOne({ itemid: sku });
  expect(trusted.identifier_provenance.sku).toBe('generated-internal');

  const edited = await create(
    [row({ row_key: 'edited-row', name: 'Edited SKU item', sku, barcode: '8900000000028' })],
    'batch-edited-sku'
  );
  expect(edited.status).toBe('rejected');
  expect(edited.rows[0].errors[0].field).toBe('sku');

  const manualSku = 'MANUAL-001';
  const manual = await create(
    [
      row({
        row_key: 'manual-row',
        name: 'Manual SKU item',
        sku: manualSku,
        barcode: '8900000000035',
        sku_generation_receipt: receipt,
      }),
    ],
    'batch-manual-sku'
  );
  expect(manual.status).toBe('created');
  const manualItem = await db.collection('items').findOne({ itemid: manualSku });
  expect(manualItem.identifier_provenance.sku).toBe('operator');
});

test('operator and manufacturer identifiers are never replaced by generation', async () => {
  const result = await create([row({ generate: { sku: true, barcode: true } })], 'batch-preserve');
  expect(result.status).toBe('created');
  expect(result.rows[0].itemid).toBe('91123456');
  expect(result.rows[0].barcode_id).toBe('8901234567890');
  const item = await db.collection('items').findOne({ itemid: '91123456' });
  expect(item.identifier_provenance).toEqual({ sku: 'operator', barcode: 'operator' });
});

test('generation is off when the setting has never been saved', async () => {
  await db
    .collection('branches')
    .updateOne({ _id: ctx.branchId }, { $unset: { inventory_internal_identifiers: '' } });
  const result = await create(
    [row({ sku: '', barcode: '', generate: { sku: true, barcode: true } })],
    'batch-setting-unset'
  );
  expect(result.status).toBe('rejected');
  expect(result.rows[0].errors.some((e) => e.field === 'generate.sku')).toBe(true);
  expect(await db.collection('items').countDocuments()).toBe(0);
});

test('saved generation setting is required even when a row asks for generation', async () => {
  await db.collection('branches').updateOne(
    { _id: ctx.branchId },
    {
      $set: {
        inventory_internal_identifiers: {
          enabled: false,
          generate_barcode: true,
          generate_sku: true,
        },
      },
    }
  );
  const result = await create(
    [row({ sku: '', barcode: '', generate: { sku: true, barcode: true } })],
    'batch-setting-off'
  );
  expect(result.status).toBe('rejected');
  expect(result.rows[0].errors.some((e) => e.field === 'generate.sku')).toBe(true);
  expect(result.rows[0].errors.some((e) => e.field === 'generate.barcode')).toBe(true);
  expect(await db.collection('items').countDocuments()).toBe(0);
});

test('a retried batch reuses the row idempotency key instead of duplicating the item', async () => {
  const first = await create([row()], 'batch-retry');
  expect(first.status).toBe('created');
  await db.collection('categories').deleteMany({});
  const second = await create([row()], 'batch-retry');
  expect(second.rows[0].status).toBe('existing');
  expect(second.rows[0].item_id).toBe(first.rows[0].item_id);
  expect(await db.collection('items').countDocuments()).toBe(1);
});

test('a retry with edited content rejects instead of silently reusing the written row', async () => {
  const first = await create([row()], 'batch-edited-retry');
  expect(first.status).toBe('created');
  const written = await db.collection('items').findOne({ _id: new ObjectId(first.rows[0].item_id) });
  expect(written.intake_row_fingerprint).toMatch(/^[a-f0-9]{64}$/);

  const retry = await create([row({ name: 'Corrected Salt 1kg' })], 'batch-edited-retry');
  expect(retry.status).toBe('rejected');
  expect(retry.rows[0].status).toBe('rejected');
  expect(retry.rows[0].errors[0].message).toContain('already written with different reviewed content');
  const after = await db.collection('items').findOne({ _id: new ObjectId(first.rows[0].item_id) });
  expect(after.name).toBe('Tata Salt 1kg');
  expect(await db.collection('items').countDocuments()).toBe(1);
});

test('a retry still reports its existing row if an external write later introduced a conflict', async () => {
  const first = await create([row()], 'batch-corrupted-retry');
  expect(first.status).toBe('created');
  await db.collection('items').insertOne({
    license: ctx.licenseId,
    branch_id: ctx.branchId,
    branch_access: [{ branch_id: ctx.branchId, branch_name: 'Main' }],
    name: 'Externally written conflict',
    itemid: '91123456',
    barcode_id: '8901234567890',
    selling_price: 1,
    company_price: 1,
    mrp_price: 1,
  });
  const retry = await create([row()], 'batch-corrupted-retry');
  expect(retry.status).toBe('created');
  expect(retry.rows[0].status).toBe('existing');
  expect(retry.rows[0].item_id).toBe(first.rows[0].item_id);
});

test('concurrent retries of the same batch converge on one item', async () => {
  const [first, second] = await Promise.all([
    create([row()], 'batch-concurrent'),
    create([row()], 'batch-concurrent'),
  ]);
  expect(first.status).toBe('created');
  expect(second.status).toBe('created');
  expect([first.rows[0].status, second.rows[0].status].sort()).toEqual(['created', 'existing']);
  expect(first.rows[0].item_id).toBe(second.rows[0].item_id);
  expect(await db.collection('items').countDocuments()).toBe(1);
});

test('exact catalogue duplicates reject during validation rather than after earlier writes', async () => {
  const inBatch = await create(
    [
      row({ row_key: 'same-a', sku: 'EXACTA', barcode: '' }),
      row({ row_key: 'same-b', sku: 'EXACTB', barcode: '' }),
    ],
    'batch-exact-in-batch'
  );
  expect(inBatch.status).toBe('rejected');
  expect(inBatch.rows[1].errors.some((e) => e.field === 'name')).toBe(true);
  expect(await db.collection('items').countDocuments()).toBe(0);

  const first = await create(
    [row({ row_key: 'first-copy', sku: 'EXACTA', barcode: '' })],
    'batch-exact-first'
  );
  expect(first.status).toBe('created');
  const secondBatch = await create(
    [
      row({ row_key: 'new-batch-copy', sku: 'EXACTB', barcode: '' }),
      row({ row_key: 'clean-row', name: 'Clean row', sku: 'CLEAN', barcode: 'CLEANBC' }),
    ],
    'batch-exact-second'
  );
  expect(secondBatch.status).toBe('rejected');
  expect(secondBatch.rows[0].errors.some((e) => e.field === 'name')).toBe(true);
  expect(await db.collection('items').countDocuments()).toBe(1);
});

test('database barcode and SKU conflicts reject the batch before writing', async () => {
  const first = await create([row()], 'batch-first');
  expect(first.status).toBe('created');
  const conflict = await create(
    [
      row({ row_key: 'r2', name: 'Barcode clash', sku: 'DIFFERENT' }),
      row({ row_key: 'r3', name: 'Sku clash', barcode: 'DIFFERENTBC' }),
    ],
    'batch-conflict'
  );
  expect(conflict.status).toBe('rejected');
  expect(conflict.rows.find((r) => r.row_key === 'r2').errors[0].field).toBe('barcode');
  expect(conflict.rows.find((r) => r.row_key === 'r3').errors[0].field).toBe('sku');
  expect(await db.collection('items').countDocuments()).toBe(1);
});

test('a brand supplied as a scheme attribute is written to the item brand field', async () => {
  const result = await create(
    [
      row({
        row_key: 'brand-row',
        name: 'Bra Amante 34',
        attributes: { brand: 'Amante', size: '34' },
      }),
    ],
    'batch-brand-attribute'
  );
  expect(result.status).toBe('created');
  const item = await db.collection('items').findOne({ _id: new ObjectId(result.rows[0].item_id) });
  expect(item.brand).toBe('Amante');
});

test('a swallowed post-insert repository failure is reported as an existing written row', async () => {
  const ItemRepository = require('../src/repositories/item.repository');
  const original = ItemRepository.prototype.upsertItem;
  ItemRepository.prototype.upsertItem = async function upsertItem(payload, id, context) {
    const inserted = await db.collection('items').insertOne({
      license: ctx.licenseId,
      branch_id: ctx.branchId,
      branch_access: [{ branch_id: ctx.branch_id || ctx.branchId }],
      name: payload.name,
      itemid: payload.sku_id,
      barcode_id: payload.barcode_id,
      selling_price: payload.selling_price,
      company_price: payload.company_price,
      mrp_price: payload.mrp_price,
      intake_batch_id: String(context.intakeBatchId),
      intake_row_key: String(context.intakeRowKey),
      del_status: 0,
    });
    return { status: false, data: null, message: 'post-insert sharing failed', insertedId: inserted.insertedId };
  };
  try {
    const result = await create([row()], 'batch-swallowed-postinsert');
    expect(result.status).toBe('partial-failure');
    expect(result.rows[0].status).toBe('existing');
    expect(result.rows[0].item_id).toBeTruthy();
  } finally {
    ItemRepository.prototype.upsertItem = original;
  }

  const retry = await create([row()], 'batch-swallowed-postinsert');
  expect(retry.status).toBe('created');
  expect(retry.rows[0].status).toBe('existing');
  expect(await db.collection('items').countDocuments({})).toBe(1);
});

test('an escaping post-insert repository exception still names the written row', async () => {
  const ItemRepository = require('../src/repositories/item.repository');
  const original = ItemRepository.prototype.upsertItem;
  ItemRepository.prototype.upsertItem = async function upsertItem(payload, id, context) {
    await db.collection('items').insertOne({
      license: ctx.licenseId,
      branch_id: ctx.branchId,
      branch_access: [{ branch_id: ctx.branchId }],
      name: payload.name,
      itemid: payload.sku_id,
      barcode_id: payload.barcode_id,
      intake_batch_id: String(context.intakeBatchId),
      intake_row_key: String(context.intakeRowKey),
      del_status: 0,
    });
    throw new Error('post-insert exception');
  };
  try {
    const result = await create([row()], 'batch-thrown-postinsert');
    expect(result.status).toBe('partial-failure');
    expect(result.rows[0].status).toBe('existing');
    expect(result.rows[0].row_key).toBe('r1');
    expect(result.rows.some((entry) => entry.status === 'rejected')).toBe(true);
  } finally {
    ItemRepository.prototype.upsertItem = original;
  }
});
