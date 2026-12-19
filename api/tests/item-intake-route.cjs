// Route-order regression for the reviewed item intake endpoint. Requiring the
// legacy item router starts unrelated connection machinery in a bare test
// process, so this checks the declaration itself rather than booting Express.
const { test } = require('node:test');
const { expect } = require('expect');
const fs = require('node:fs');
const path = require('node:path');

test('POST /intake-batches is registered before parameterized item routes', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/items.routes.js'), 'utf8');
  const intake = source.indexOf("router.post('/intake-batches'");
  const parameterized = source.indexOf("router.get('/:id'");
  expect(intake).toBeGreaterThan(-1);
  expect(parameterized).toBeGreaterThan(-1);
  expect(intake).toBeLessThan(parameterized);
});

test('identifier settings read is registered in the fixed-path items router', () => {
  /* Fixed /items paths live in sku-schemes.routes.js so the parameterised
     legacy '/:id' route can never claim them. Writes go through the core
     settings save and are permission-tested there. */
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/sku-schemes.routes.js'), 'utf8');
  expect(source).toMatch(/router\.get\(\s*['"]\/internalIdentifierSettings['"]/);
  expect(source).not.toMatch(/router\.put\(\s*['"]\/internalIdentifierSettings['"]/);
  const index = fs.readFileSync(path.join(__dirname, '../src/routes/index.js'), 'utf8');
  const skuMount = index.indexOf("router.use('/items', skuSchemesRoutes);");
  const itemMount = index.indexOf("router.use('/items', itemsRoutes);");
  expect(skuMount).toBeGreaterThan(-1);
  expect(itemMount).toBeGreaterThan(-1);
  expect(skuMount).toBeLessThan(itemMount);
});
