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
  const settings = source.indexOf("router.put('/internalIdentifierSettings'");
  const parameterized = source.indexOf("router.get('/:id'");
  expect(intake).toBeGreaterThan(-1);
  expect(settings).toBeGreaterThan(-1);
  expect(parameterized).toBeGreaterThan(-1);
  expect(intake).toBeLessThan(parameterized);
  expect(settings).toBeLessThan(parameterized);
});
