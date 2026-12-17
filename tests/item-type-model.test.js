const test = require('node:test');
const assert = require('node:assert/strict');
const ItemType = require('../api/src/models/item-type.model');

test('item type model owns tenant indexes and sync timestamp shape', () => {
  const paths = ItemType.schema.paths;
  for (const field of [
    'license',
    'branch_id',
    'name',
    'code',
    'variant_fields',
    'sizes',
    'subcategory_id',
    'del_status',
    'created_date',
    'updated_date',
    'deleted_date',
  ]) {
    assert.ok(paths[field], `missing schema field ${field}`);
  }
  const doc = new ItemType({ license: null, branch_id: null, name: 'Shape Check' });
  assert.equal(doc.del_status, 0);
  assert.deepEqual(doc.variant_fields, []);
  assert.deepEqual(doc.sizes, []);
  assert.deepEqual(ItemType.schema.options.timestamps, { createdAt: 'created_date', updatedAt: 'updated_date' });

  const indexes = ItemType.schema.indexes().map(([fields]) => fields);
  assert.ok(indexes.some((fields) => fields.license === 1 && fields.branch_id === 1 && fields.name === 1));
  assert.ok(indexes.some((fields) => fields.license === 1 && fields.branch_id === 1 && fields.subcategory_id === 1));
  assert.ok(indexes.some((fields) => fields.license === 1 && fields.branch_id === 1 && fields.updated_date === 1));
});
