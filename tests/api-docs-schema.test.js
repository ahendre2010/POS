'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs/openapi.json'), 'utf8'));

test('generated OpenAPI distinguishes object wildcards from array wildcards', () => {
  const install = spec.paths['/install/wizard'].post.requestBody.content['application/json'].schema.properties;

  assert.equal(install.skuSchemeOverrides.type, 'object');
  assert.equal(install.skuSchemeOverrides.additionalProperties.type, 'string');
  assert.equal(install.skuSchemeOverrides.items, undefined);

  assert.equal(install.businessCategories.type, 'array');
  assert.equal(install.businessCategories.items.type, 'string');

  const receivings = spec.paths['/receivings'].post.requestBody.content['application/json'].schema.properties;
  assert.equal(receivings.price_updates.type, 'array');
  assert.equal(receivings.price_updates.items.type, 'object');
  assert.equal(receivings.price_updates.items.properties.item_id.format, 'objectid');

  const operations = Object.values(spec.paths).flatMap((pathItem) => Object.values(pathItem));
  const bodyCount = operations.filter((operation) => operation.requestBody).length;
  const apiDoc = fs.readFileSync(path.join(__dirname, '..', 'docs/API.md'), 'utf8');
  const summary = apiDoc.match(/\*\*(\d+) include a JSON request-body schema\*\*/);
  assert.equal(Number(summary && summary[1]), bodyCount);
});
