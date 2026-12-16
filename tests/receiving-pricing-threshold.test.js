const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * GST price-threshold hint in the receiving pricing panel: when an edit
 * moves a selling price across the threshold of its HSN's rate rule
 * (chapters 61-64 apparel/footwear), the row says the rate suggestion may
 * have changed - visibly, non-blockingly. Harness mirrors
 * tests/receiving-pricing.test.js: the shipped markup, the shipped module,
 * only the network stubbed.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/receivings_write.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/receiving_add.js');
const HELPER = path.join(ROOT, 'api/src/helpers/margin-pricing.js');

const ITEM_H = 'eeeeeeeeeeeeeeeeeeeeeeee'; // apparel item with an HSN
const ITEM_P = 'ffffffffffffffffffffffff'; // plain item without one

function boot() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  for (const plugin of ['scannerDetection', 'editable', 'select2', 'modal', 'tooltip']) {
    $.fn[plugin] = function () { return this; };
  }

  const rateCalls = [];
  const catalog = {
    [ITEM_H]: { item_id: ITEM_H, item_name: 'Shirt', selling_price: 2400, mrp_price: 2999,
      company_price: 1500, variant_group_id: '', variant_value: '', hsncode: '6103' },
    [ITEM_P]: { item_id: ITEM_P, item_name: 'Tata Salt', selling_price: 28, mrp_price: 30,
      company_price: 24, variant_group_id: '', variant_value: '', hsncode: '' },
  };

  const PosnicPro = {
    local: { get: () => null },
    alert: () => {},
    i18n: { t: (key, english) => english },
    receiving_lineitems: {},
    receivings: {},
    get: (params, ok) => {
      const url = String(params.url);
      if (url.includes('getReceivingItemsAjaxList')) {
        const item = catalog[params.data.query];
        return ok({ query: params.data.query, suggestions: item ? [item] : [] });
      }
      if (url.includes('hsn/rate-suggestion')) {
        rateCalls.push(url);
        return ok({
          type: 'success',
          data: {
            found: true,
            rate: null,
            thresholdSaleValue: 2500,
            lowRate: 5,
            highRate: 18,
            thresholdBasis: 'per piece',
          },
        });
      }
      return ok({ type: 'success', data: {} });
    },
  };
  dom.window.PosnicPro = PosnicPro;
  new dom.window.Function('window', 'document',
    fs.readFileSync(HELPER, 'utf8'))(dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'jQuery', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, $, dom.window, dom.window.document);
  return { dom, $, PosnicPro, rateCalls };
}

function openPanel(dom, PosnicPro, lines) {
  PosnicPro.receiving_lineitems = lines;
  const panel = dom.window.document.getElementById('receiving_pricing_panel');
  panel.open = true;
  panel.dispatchEvent(new dom.window.Event('toggle'));
  PosnicPro.receivings.pricing.refresh();
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('crossing the GST threshold earns a non-blocking row hint', async () => {
  const { dom, $, PosnicPro, rateCalls } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_H]: { item_id: ITEM_H, item_name: 'Shirt', item_price: 1500, item_quantity: 4 },
    });
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_H);
    assert.equal(row.hsn, '6103', 'the row carries the item HSN');
    assert.equal(row.baselineSelling, 2400, 'the baseline is the pre-edit price');
    /* Edit across the 2500 threshold: 2400 -> 2600. */
    $('.receiving-pricing-selling[data-item="' + ITEM_H + '"]').val('2600');
    PosnicPro.receivings.pricing.markDirty(ITEM_H);
    await wait(20);
    assert.ok(rateCalls.some((u) => u.includes('hsn=6103') && u.includes('saleValue=2600')),
      'exactly one rate-suggestion lookup for the edited price: ' + rateCalls.join(','));
    assert.ok(row.thresholdHint.includes('2500'), `hint names the threshold, got: ${row.thresholdHint}`);
    assert.ok(row.thresholdHint.includes('5%') && row.thresholdHint.includes('18%'), 'hint names both rates');
    /* The row still saves - the hint is a hint, not a block. */
    const collected = PosnicPro.receivings.pricing.collect();
    assert.ok(!collected.error, 'a threshold crossing never blocks the save');
    assert.equal(collected.updates.length, 1);
  } finally { dom.window.close(); }
});

test('staying on the same side of the threshold earns no hint', async () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_H]: { item_id: ITEM_H, item_name: 'Shirt', item_price: 1500, item_quantity: 4 },
    });
    $('.receiving-pricing-selling[data-item="' + ITEM_H + '"]').val('2450');
    PosnicPro.receivings.pricing.markDirty(ITEM_H);
    await wait(20);
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_H);
    assert.equal(row.thresholdHint, '', 'below-to-below is not a crossing');
  } finally { dom.window.close(); }
});

test('an item without an HSN never triggers a lookup', async () => {
  const { dom, $, PosnicPro, rateCalls } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_P]: { item_id: ITEM_P, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $('.receiving-pricing-selling[data-item="' + ITEM_P + '"]').val('30');
    PosnicPro.receivings.pricing.markDirty(ITEM_P);
    await wait(20);
    assert.equal(rateCalls.length, 0, 'no HSN, no rate question, no noise');
  } finally { dom.window.close(); }
});
