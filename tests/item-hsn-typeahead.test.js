'use strict';
/*
 * THE HSN FIELD SEARCHES THE MASTER, THE RATE IS ONLY EVER A SUGGESTION.
 *
 * Two contracts live here:
 *
 * 1. The HSN input is a debounced typeahead against the server's CBIC
 *    directory (/api/hsn/search). Picking fills the hidden description;
 *    typing freehand is never corrected or blocked, because plenty of shops
 *    know their four-digit heading by heart.
 * 2. The GST rate the server derives from (heading, sale value, date) is
 *    rendered as it answers - rate, price-dependent, or not covered - with
 *    its source citation and the shop-confirms caveat verbatim. The only way
 *    it reaches the item's tax is the owner pressing the button, and the
 *    button only chooses a tax group that already exists at that rate.
 *
 * Plus the papercut: the legacy blank default `0` (and an empty field) must
 * never fail the 4-8 digit validation - only a typed value is checked.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const source = read('frontend/static/script/js/modules/js/items.js').replace(/\r\n/g, '\n');

/* A page with the form bits the HSN logic touches, the real jQuery, and the
   HSN section of items.js evaluated against a scripted PosnicPro.get. */
function fixture({ answers = {}, country = 'India' } = {}) {
  const dom = new JSDOM(
    '<input type="radio" name="hsntax_radio_value" id="item_tax_default" value="default" checked>'
    + '<input type="radio" name="hsntax_radio_value" id="item_tax_hsncode" value="hsncode">'
    + '<input id="items_hsncode"><input type="hidden" id="items_hsndescription">'
    + '<input id="hsn_tax"><input id="items_selling_price"><input id="items_mrp_price">'
    + '<input id="items_name"><select class="items_category"></select>'
    + '<select id="items_tax">'
    + '<option value="1" data-tax-id="1" data-tax-name="GST 5%" data-tax-value="5">GST 5%</option>'
    + '<option value="2" data-tax-id="2" data-tax-name="GST 18%" data-tax-value="18">GST 18%</option>'
    + '</select>'
    + '<div id="hsn_suggest_row" style="display:none"></div>'
    + '<div id="hsn_rate_suggestion" style="display:none"></div>',
    { runScripts: 'outside-only', url: 'http://localhost/' }
  );
  const w = dom.window;
  w.eval(read('frontend/static/script/js/jquery.min.js'));
  const calls = [];
  w.PosnicPro = {
    items: {},
    local: { get: (key) => (key === 'country_setting' ? country : null) },
    i18n: { t: (key, fallback) => fallback },
    alert: (type, text) => { calls.push({ type: 'alert', text }); },
    get: (params, success) => {
      calls.push({ type: 'get', url: params.url });
      const body = answers[params.url];
      if (body) { success(body); }
    }
  };
  /* itemHsnAvailable() sits above the PosnicPro.items assignment. */
  w.eval(source.slice(0, source.indexOf('PosnicPro.items =')));
  const start = source.indexOf('PosnicPro.items.hsnSearch = function');
  const end = source.indexOf('$(document).ready(function ()', start);
  assert.ok(start > 0 && end > start, 'the HSN section markers moved');
  w.eval(source.slice(start, end));
  return { w, calls, dom, items: w.PosnicPro.items };
}

const rateAnswer = (data) => ({ type: 'success', data });

test('the typeahead searches the server directory by code or word', () => {
  const { w, calls, items } = fixture({
    answers: { 'hsn/search?q=electron': rateAnswer([{ code: '8517', description: 'Telephones and electronics' }]) }
  });
  let rows = null;
  items.hsnSearch('electron', (r) => { rows = r; });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, '8517');
  assert.ok(calls.some((c) => c.url === 'hsn/search?q=electron'), 'the query never reached /api/hsn/search');
  /* Free entry: nothing in the autocomplete configuration forces a pick. */
  assert.match(source, /triggerSelectOnValidInput:\s*false/);
  w.close();
});

test('picking a directory row fills code and description and asks the rate question', () => {
  const { w, calls, items } = fixture({
    answers: {
      'hsn/rate-suggestion?hsn=6204&saleValue=800': rateAnswer({
        found: true, rate: 5, lowRate: 5, highRate: 18, thresholdSaleValue: 2500,
        thresholdBasis: 'per piece', rateBasis: 'at-or-below-threshold',
        source: 'Notification 9/2025', caveat: 'Confirm with your CA.'
      })
    }
  });
  w.document.getElementById('items_selling_price').value = '800';
  items._hsnPick({ code: '6204', description: 'Women\'s suits and dresses' });
  assert.equal(w.document.getElementById('items_hsncode').value, '6204');
  assert.equal(w.document.getElementById('items_hsndescription').value, "Women's suits and dresses");
  assert.ok(calls.some((c) => c.url === 'hsn/rate-suggestion?hsn=6204&saleValue=800'),
    'the pick did not re-ask the rate question, got ' + JSON.stringify(calls));
  w.close();
});

test('a rate answer renders rate, threshold outcome, source and caveat verbatim', () => {
  const caveat = 'Rates are indicative only; confirm the current slab with your CA before filing.';
  const { w, items } = fixture({});
  items.renderHsnRateSuggestion({
    found: true, rate: 18, lowRate: 5, highRate: 18, thresholdSaleValue: 2500,
    thresholdBasis: 'per piece', rateBasis: 'above-threshold',
    description: 'Apparel, not knitted', source: 'Notification 9/2025-Central Tax (Rate), eff. 22 Sep 2025',
    caveat
  });
  const panel = w.document.getElementById('hsn_rate_suggestion');
  const text = panel.textContent;
  assert.ok(text.includes('18%'), 'the rate itself is missing: ' + text);
  assert.ok(text.includes('2500'), 'the threshold outcome is missing: ' + text);
  assert.ok(text.includes('Notification 9/2025'), 'the source citation is missing: ' + text);
  assert.ok(text.includes(caveat), 'the caveat is not verbatim: ' + text);
  assert.notEqual(panel.style.display, 'none');
  assert.ok(panel.querySelector('.hsn-rate-apply'), 'there is no apply button for a rate answer');
  w.close();
});

test('sale-value-required is rendered honestly with both rates and no apply button', () => {
  const { w, items } = fixture({});
  items.renderHsnRateSuggestion({
    found: true, rate: null, reason: 'sale-value-required', lowRate: 5, highRate: 18,
    thresholdSaleValue: 2500, thresholdBasis: 'per piece',
    source: 'Notification 9/2025', caveat: 'Confirm with your CA.'
  });
  const panel = w.document.getElementById('hsn_rate_suggestion');
  const text = panel.textContent;
  assert.ok(text.includes('5%'), text);
  assert.ok(text.includes('18%'), text);
  assert.ok(text.includes('2500'), text);
  assert.equal(panel.querySelector('.hsn-rate-apply'), null, 'a null rate must never carry an apply button');
  assert.ok(text.includes('Confirm with your CA.'), 'the caveat is missing');
  w.close();
});

test('uncovered-chapter says there is no curated rate instead of guessing', () => {
  const { w, items } = fixture({});
  items.renderHsnRateSuggestion({ found: false, reason: 'uncovered-chapter', caveat: 'Confirm with your CA.' });
  const panel = w.document.getElementById('hsn_rate_suggestion');
  const text = panel.textContent;
  assert.ok(/no curated gst rate/i.test(text), text);
  assert.ok(text.includes('Confirm with your CA.'), 'the caveat is missing');
  assert.equal(panel.querySelector('.hsn-rate-apply'), null);
  assert.notEqual(panel.style.display, 'none');
  w.close();
});

test('apply fills the HSN-mode rate field, and only on the button press', () => {
  const { w, items } = fixture({});
  w.document.getElementById('item_tax_hsncode').checked = true;
  w.document.getElementById('item_tax_default').checked = false;
  items.renderHsnRateSuggestion({ found: true, rate: 5, source: 's', caveat: 'c' });
  assert.equal(w.document.getElementById('hsn_tax').value, '', 'the rate was applied without a press');
  items.applyHsnRate(5);
  assert.equal(w.document.getElementById('hsn_tax').value, '5');
  w.close();
});

test('apply in default mode chooses the matching tax group and nothing else', () => {
  const { w, items, calls } = fixture({});
  items.applyHsnRate(18);
  assert.equal(w.document.getElementById('items_tax').value, '2', 'the 18% group was not chosen');
  /* No matching group: say so, change nothing. */
  w.document.getElementById('items_tax').value = '1';
  items.applyHsnRate(40);
  assert.equal(w.document.getElementById('items_tax').value, '1', 'a nonexistent rate still moved the selector');
  assert.ok(calls.some((c) => c.type === 'alert' && /no tax group/i.test(c.text)), 'the miss was silent');
  w.close();
});

test('blank and the legacy 0 default pass validation; typed values must be 4-8 digits', () => {
  const { w, items } = fixture({});
  for (const ok of ['', ' ', '0', null, undefined, '1234', '12345', '12345678']) {
    assert.equal(items.hsnCodeValid(ok), true, JSON.stringify(ok) + ' should pass');
  }
  for (const bad of ['1', '123', '123456789', 'abcd', '12a4', '00', '01']) {
    assert.equal(items.hsnCodeValid(bad), false, JSON.stringify(bad) + ' should fail');
  }
  /* The wiring: the form validator uses the method, not bare length rules. */
  assert.match(source, /items_hsncode:\s*\{\s*hsnCodeOrEmpty:\s*true/);
  assert.match(source, /\$\.validator\.addMethod\("hsnCodeOrEmpty"/);
  w.close();
});

test('the suggestion panel exists beside the tax selector in the form', () => {
  const html = read('frontend/modules/items_write.html');
  const tax = html.indexOf('id="items_tax"');
  const panel = html.indexOf('id="hsn_rate_suggestion"');
  assert.ok(tax > 0 && panel > tax, 'the panel is missing or not beside the tax selector');
});

test('a refresh without a valid HSN hides the panel and never asks the server', () => {
  const { w, items, calls } = fixture({});
  w.document.getElementById('items_hsncode').value = 'abc';
  items.refreshHsnRateSuggestion();
  assert.equal(w.document.getElementById('hsn_rate_suggestion').style.display, 'none');
  assert.equal(calls.filter((c) => c.type === 'get').length, 0, 'a partial code still hit the server');
  /* `0` is not a code either. */
  w.document.getElementById('items_hsncode').value = '0';
  items.refreshHsnRateSuggestion();
  assert.equal(calls.filter((c) => c.type === 'get').length, 0);
  w.close();
});

test('outside India nothing is searched or suggested', () => {
  const { w, items, calls } = fixture({ country: 'United Kingdom' });
  let rows = 'unset';
  items.hsnSearch('shirt', (r) => { rows = r; });
  assert.equal(rows.length, 0);
  assert.equal(calls.filter((c) => c.type === 'get').length, 0);
  w.close();
});
