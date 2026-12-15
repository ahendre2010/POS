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

test('identifier settings routes are registered in the fixed-path items router', () => {
  /* In this fork the fixed /items paths live in sku-schemes.routes.js, mounted
     immediately before the legacy item router, so the parameterised '/:id'
     route can never claim them (see routes/index.js). */
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/sku-schemes.routes.js'), 'utf8');
  expect(source.indexOf("router.put('/internalIdentifierSettings'")).toBeGreaterThan(-1);
  expect(source.indexOf("router.get('/internalIdentifierSettings'")).toBeGreaterThan(-1);
  const index = fs.readFileSync(path.join(__dirname, '../src/routes/index.js'), 'utf8');
  expect(index.indexOf("router.use('/items', skuSchemesRoutes)")).toBeGreaterThan(-1);
  expect(index.indexOf("router.use('/items', skuSchemesRoutes)")).toBeLessThan(
    index.indexOf("router.use('/items', itemsRoutes)")
  );
});
