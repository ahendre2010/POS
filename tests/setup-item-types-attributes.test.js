const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { ObjectId } = require('mongodb');
const controller = require('../api/src/controllers/setup.controller');

/*
 * Item types feed purchase intake's attribute questions. The API derives the
 * questions from the effective SKU scheme as well as variant_fields, because
 * shops seeded before brand became explicit cannot rewrite their catalog just
 * to make a {brand} template answerable.
 */
function cursor(rows, withSort) {
  const chain = {
    sort: () => chain,
    limit: () => chain,
    toArray: async () => rows,
  };
  return chain;
}

test('setup item types expose scheme attribute segments even when variant_fields omit them', async () => {
  const branch = new ObjectId();
  const license = new ObjectId();
  const typeId = new ObjectId();
  const collections = {
    item_types: cursor([{ _id: typeId, name: 'Mobile Cover', variant_fields: ['model'], sku_scheme: '{type}-{seq:4}' }]),
    items: cursor([]),
    sku_schemes: cursor([]),
  };
  const res = {
    payload: null,
    json(value) { this.payload = value; return this; },
  };
  await controller.itemTypes({
    db: { collection: (name) => ({ find: () => collections[name], countDocuments: async () => 0 }) },
    tenantContext: { branchId: String(branch), licenseId: String(license) },
    user: { usertype: 'admin', access: {} },
  }, res);
  assert.equal(res.payload.type, 'success');
  assert.equal(res.payload.data.length, 1);
  /* This slice presents the catalog default template virtually. Its
     {brand}/{colour}/{size} segments join the declared variant_fields, which
     is exactly the union contract intake consumes. */
  assert.deepEqual(res.payload.data[0].attribute_fields, ['brand', 'colour', 'size', 'model']);
  assert.equal(res.payload.data[0].sku_scheme, '{type}-{brand}-{colour}-{size}-{seq:3}');
});

test('setup item types present the business fallback without writing schemes on a read', async () => {
  const branch = new ObjectId();
  const license = new ObjectId();
  const typeId = new ObjectId();
  const collections = {
    item_types: cursor([{ _id: typeId, name: 'Rice', code: 'RIC', variant_fields: [], subcategory_id: 'grocery-staples' }]),
    /* Deliberately no write methods: the old lazy seeding path would throw
       here, proving this GET is presentation-only. */
    items: cursor([]),
    sku_schemes: cursor([]),
  };
  const res = {
    payload: null,
    json(value) { this.payload = value; return this; },
  };
  await controller.itemTypes({
    db: { collection: (name) => ({ find: () => collections[name], countDocuments: async () => 0 }) },
    tenantContext: { branchId: String(branch), licenseId: String(license) },
    user: { usertype: 'admin', access: {} },
  }, res);
  assert.equal(res.payload.type, 'success');
  /* The virtual fallback is the catalog default, presented without writing
     scheme collection. It reads existing configuration but never writes it. */
  assert.equal(res.payload.data[0].sku_scheme, '{type}-{brand}-{colour}-{size}-{seq:3}');
  assert.equal(res.payload.data[0].sku_scheme_scope, 'default');
});


test('setup item types present the effective item-type and subcategory overrides', async () => {
  const branch = new ObjectId();
  const license = new ObjectId();
  const typeId = new ObjectId();
  const collections = {
    item_types: cursor([{ _id: typeId, name: 'Formal Shirt', code: 'FSH', variant_fields: [], subcategory_id: 'readymade-store' }]),
    items: cursor([]),
    sku_schemes: cursor([
      { item_type: String(typeId), subcategory_id: null, template: '{type}-{size}-{seq:2}', active: true, del_status: 0 },
    ]),
  };
  const res = { payload: null, json(value) { this.payload = value; return this; } };
  await controller.itemTypes({
    db: { collection: (name) => ({ find: () => collections[name], countDocuments: async () => 0 }) },
    tenantContext: { branchId: String(branch), licenseId: String(license) },
    user: { usertype: 'admin', access: {} },
  }, res);
  assert.equal(res.payload.data[0].sku_scheme, '{type}-{size}-{seq:2}');
  assert.equal(res.payload.data[0].sku_scheme_scope, 'item-type');
  assert.deepEqual(res.payload.data[0].attribute_fields, ['size']);
});

test('the seed catalog carries no per-type or per-subcategory scheme ownership', () => {
  const catalog = JSON.parse(fs.readFileSync(require.resolve('../api/src/data/business-catalog.json'), 'utf8'));
  const problems = [];
  for (const vertical of catalog.verticals || []) {
    if (vertical.suggestedSkuScheme && typeof vertical.suggestedSkuScheme !== 'string') {
      problems.push(`${vertical.id}: suggestion is not one scalar pattern`);
    }
    for (const sub of vertical.subcategories || []) {
      if ('skuScheme' in sub) problems.push(`${sub.id}: subcategory scheme ownership remains`);
      for (const type of sub.itemTypes || []) {
        if ('skuScheme' in type) problems.push(`${type.name}: item-type scheme ownership remains`);
      }
    }
  }
  const garment = (catalog.verticals || []).find((v) => v.id === 'garment-apparel');
  assert.match(garment.suggestedSkuScheme || '', /\{brand\}/, 'apparel suggestion keeps universal brand semantics');
  assert.deepEqual(problems, []);
});
