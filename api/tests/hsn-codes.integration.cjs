'use strict';

/*
 * HSN/SAC reference data and GST rate suggestions. No database involved -
 * the master is in-process reference data by design (see service header).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const hsn = require('../src/services/hsn-codes');

test('master loads the full official directory', () => {
  const { hsn: rows, sac } = hsn.load();
  assert.ok(rows.length > 21000, `expected 21k+ HSN rows, got ${rows.length}`);
  assert.ok(sac.length > 600, `expected 680+ SAC rows, got ${sac.length}`);
});

test('search matches code prefixes before descriptions', () => {
  const rows = hsn.search('6103');
  assert.equal(rows[0].code, '6103');
  assert.ok(rows.length <= 25);
});

test('search matches description words and caps results', () => {
  const rows = hsn.search('shirt');
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.code && r.description));
  const capped = hsn.search('a', { limit: 5 });
  assert.ok(capped.length <= 5);
});

test('blank search returns nothing rather than the whole directory', () => {
  assert.deepEqual(hsn.search(''), []);
  assert.deepEqual(hsn.search('  '), []);
});

test('apparel is 5% at or below 2500 and 18% above since GST 2.0', () => {
  const low = hsn.suggestRate('6103', 2500);
  assert.equal(low.rate, 5);
  assert.equal(low.rateBasis, 'at-or-below-threshold');
  const boundary = hsn.suggestRate('6103', 2500.01);
  assert.equal(boundary.rate, 18);
  const high = hsn.suggestRate('6204', 3000);
  assert.equal(high.rate, 18);
});

test('pre-GST-2.0 dates use the old 1000 threshold and 12% upper rate', () => {
  const before = hsn.suggestRate('6103', 1500, '2025-01-15');
  assert.equal(before.rate, 12);
  const beforeLow = hsn.suggestRate('6103', 900, '2025-01-15');
  assert.equal(beforeLow.rate, 5);
});

test('footwear follows the threshold rule per pair', () => {
  assert.equal(hsn.suggestRate('6403', 2000).rate, 5);
  assert.equal(hsn.suggestRate('6403', 5000).rate, 18);
});

test('missing sale value asks for it instead of guessing a side of the threshold', () => {
  const out = hsn.suggestRate('6103');
  assert.equal(out.rate, null);
  assert.equal(out.reason, 'sale-value-required');
  assert.equal(out.lowRate, 5);
  assert.equal(out.highRate, 18);
});

test('heading rules beat chapter rules: toothbrushes are 5% inside chapter 96', () => {
  const brush = hsn.suggestRate('96032100', 100);
  assert.equal(brush.rate, 5);
  assert.equal(brush.ruleId, 'toiletries-5');
});

test('electronics chapters carry the standard rate', () => {
  assert.equal(hsn.suggestRate('8517', 15000).rate, 18);
});

test('precious jewellery keeps the long-standing 3% rate', () => {
  assert.equal(hsn.suggestRate('7113', 50000).rate, 3);
});

test('uncovered chapters honestly return no rate', () => {
  const out = hsn.suggestRate('4707', 5000);
  assert.equal(out.found, false);
  assert.equal(out.reason, 'uncovered-chapter');
  assert.ok(out.caveat, 'the shop-confirms caveat travels with the answer');
});

test('every rate answer carries its source and caveat', () => {
  const out = hsn.suggestRate('6103', 100);
  assert.ok(out.source.includes('Notification'));
  assert.ok(out.caveat.length > 20);
  assert.equal(out.effectiveFrom, '2025-09-22');
});

test('excluded headings do not match the made-up-textiles threshold rule', () => {
  const out = hsn.suggestRate('6309', 100);
  assert.equal(out.ruleId !== 'made-up-textiles-threshold' || out.found === false, true);
});

test('SAC rows are searched too and carry their kind marker', () => {
  const { sac } = hsn.load();
  const sample = sac[0];
  const byCode = hsn.search(sample.code);
  assert.ok(byCode.some((r) => r.code === sample.code && r.kind === 'sac'), 'a SAC code prefix finds the SAC row');
  const word = sample.description.split(/\s+/).find((w) => w.length > 4);
  if (word) {
    const byDesc = hsn.search(word.toLowerCase());
    assert.ok(byDesc.length <= 25, 'the cap still holds with SAC rows included');
  }
});

test('search results do not leak the precomputed lowercase key', () => {
  const rows = hsn.search('shirt');
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.lower === undefined), 'lower is an internal scan aid, not response data');
});
