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
    sku_schemes: cursor([{ item_type: String(typeId), template: '{type}-{brand}-{seq:3}' }]),
  };
  const res = {
    payload: null,
    json(value) { this.payload = value; return this; },
  };
  await controller.itemTypes({
    db: { collection: (name) => ({ find: () => collections[name] }) },
    tenantContext: { branchId: String(branch), licenseId: String(license) },
    user: {},
  }, res);
  assert.equal(res.payload.type, 'success');
  assert.equal(res.payload.data.length, 1);
  assert.deepEqual(res.payload.data[0].attribute_fields, ['brand', 'model']);
  assert.equal(res.payload.data[0].sku_scheme, '{type}-{brand}-{seq:3}');
});

test('the seed catalog is consistent: every inherited {brand} scheme exposes a brand attribute', () => {
  const catalog = JSON.parse(fs.readFileSync(require.resolve('../api/src/data/business-catalog.json'), 'utf8'));
  const missing = [];
  for (const vertical of catalog.verticals || []) {
    for (const sub of vertical.subcategories || []) {
      for (const type of sub.itemTypes || []) {
        const scheme = type.skuScheme || sub.skuScheme || catalog.defaultSkuScheme || '';
        if (scheme.includes('{brand}') && !(type.variantFields || []).includes('brand')) {
          missing.push(type.name);
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});
