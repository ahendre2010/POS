'use strict';

/*
 * Route isolation and ordering regression for scheme-driven SKU generation.
 * The mounted API prefix must remain /items because the settings screen and
 * item creation and settings call items/skuSchemes and the review calls repair-legacy-skus.
 * routes/index.js starts database machinery when required in a bare process,
 * so its mount order is checked as source; the isolated router itself is
 * required and inspected as a real Express router.
 */
const { test } = require('node:test');
const { expect } = require('expect');
const fs = require('node:fs');
const path = require('node:path');

const itemsPath = path.join(__dirname, '../src/routes/items.routes.js');
const indexPath = path.join(__dirname, '../src/routes/index.js');
const skuRoutesPath = path.join(__dirname, '../src/routes/sku-schemes.routes.js');

test('the isolated SKU router exposes exactly the preserved item-prefixed endpoints', () => {
  const router = require('../src/routes/sku-schemes.routes');
  const paths = router.stack
    .filter((layer) => layer.route)
    .map((layer) => `${Object.keys(layer.route.methods)[0]} ${layer.route.path}`);
  expect(paths).toEqual([
    'get /skuSchemes',
    'post /skuSchemes',
    'put /skuSchemes/:id',
    'delete /skuSchemes/:id',
    'post /generate-sku',
    'get /internalIdentifierSettings',
    'post /generate-barcodes',
    'get /repair-legacy-skus',
    'post /repair-legacy-skus',
  ]);
});

test('legacy repair passes operator row decisions through the fixed route', () => {
  const source = fs.readFileSync(skuRoutesPath, 'utf8');
  expect(source).toContain('decisions: body.decisions');
});

test('the hot legacy item router no longer owns SKU scheme routes', () => {
  const source = fs.readFileSync(itemsPath, 'utf8');
  expect(source.includes('skuSchemes')).toBe(false);
  expect(source.includes('generate-sku')).toBe(false);
});

test('the fixed SKU mount is registered before the parameterised legacy item router', () => {
  const source = fs.readFileSync(indexPath, 'utf8');
  const skuMount = source.indexOf("router.use('/items', skuSchemesRoutes);");
  const itemMount = source.indexOf("router.use('/items', itemsRoutes);");
  expect(skuMount).toBeGreaterThan(-1);
  expect(itemMount).toBeGreaterThan(-1);
  expect(skuMount).toBeLessThan(itemMount);
});

test('the mounted pipeline preserves public fallthrough and captures fixed SKU paths first', async () => {
  const express = require('express');
  const skuRouter = require('../src/routes/sku-schemes.routes');
  const app = express();
  app.use('/items', skuRouter);
  const legacy = express.Router();
  legacy.post('/accesskiosk', (req, res) => res.status(209).json({ reached: 'legacy-public' }));
  legacy.get('/:id', (req, res) => res.status(418).json({ reached: 'legacy-parameterized' }));
  app.use('/items', legacy);

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const port = server.address().port;
    const kiosk = await fetch(`http://127.0.0.1:${port}/items/accesskiosk`, { method: 'POST' });
    expect(kiosk.status).toBe(209);
    const fixed = await fetch(`http://127.0.0.1:${port}/items/skuSchemes`);
    /* No credential is present, so the fixed SKU endpoint itself must answer
       with its authentication refusal. 418 would mean ordering regressed and
       the legacy '/:id' route swallowed "skuSchemes" as an item id. */
    expect([401, 403]).toContain(fixed.status);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('authentication is endpoint-specific so public item storefront routes still fall through', () => {
  const router = require('../src/routes/sku-schemes.routes');
  const { protect } = require('../src/middleware/auth');
  /* A router-wide protect would run for every /items/* request before the
     legacy router, including accesskiosk/accessQr/accessMobileApp, whose
     devices authenticate with their own headers. Guard only the fixed identifier
     endpoints themselves. */
  expect(router.stack.some((layer) => !layer.route)).toBe(false);
  const endpoints = router.stack.filter((layer) => layer.route);
  expect(endpoints.length).toBe(9);
  for (const layer of endpoints) {
    expect(layer.route.stack.some((handler) => handler.handle === protect)).toBe(true);
  }
});
