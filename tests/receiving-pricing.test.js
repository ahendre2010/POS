const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * Variant-aware receiving with margin pricing (retail-onboarding design §4).
 *
 * Three things are pinned here:
 *
 *   1. PARITY. The margin arithmetic the receiving panel shows is the same
 *      file the server's item repository computes with - not a copy, the
 *      same bytes. This matrix would catch anybody editing one side's
 *      rounding, mode branching or zero-cost handling away from the other.
 *
 *   2. THE PANEL, in the shipped markup. Variant-expanded rows, suggestions
 *      as prefill, and above all silence-is-not-consent: a row the operator
 *      never touched must never appear in the save's price_updates.
 *
 *   3. THE CAP. Selling above MRP is a blocking error on the client before
 *      the save leaves - the server blocks it again against the live catalog
 *      (covered in api/tests/receiving-pricing.integration.cjs).
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/receivings_write.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/receiving_add.js');
const HELPER = path.join(ROOT, 'api/src/helpers/margin-pricing.js');

/* ---------- 1. parity ---------- */

const client = require(HELPER);
const ItemRepository = require('../api/src/repositories/item.repository');

test('margin arithmetic is identical on the client and the server', () => {
  const modes = ['margin', 'markup'];
  const margins = [0, 5, 12.5, 33.33, 40, 75, 99.99, 150];
  const costs = [0, 0.01, 1, 24, 99.95, 100, 375.5, 10000];
  for (const mode of modes) {
    for (const margin of margins) {
      const serverCompute = ItemRepository.prototype._marginCompute(mode, margin);
      for (const cost of costs) {
        assert.strictEqual(
          client.suggest(mode, margin, cost),
          serverCompute(cost),
          `${mode} ${margin}% on cost ${cost} diverges`
        );
      }
    }
  }
  /* Zero and negative cost have no margin basis on either side. */
  assert.strictEqual(client.suggest('margin', 40, 0), null);
  assert.strictEqual(client.suggest('markup', 40, -5), null);
});

test('margin validation agrees on both sides', () => {
  for (const mode of ['margin', 'markup']) {
    for (const margin of [-1, 0, 40, 99.99, 100, 101, 'abc']) {
      assert.strictEqual(
        client.validateMargin(margin, mode) === null,
        ItemRepository.prototype._validMargin(margin, mode) === null,
        `${mode} ${margin} validity diverges`
      );
    }
  }
});

test('the MRP cap rule reads identically on both sides', () => {
  const cases = [
    { selling_price: 120, mrp_price: 100, company_price: 50 },
    { selling_price: 100, mrp_price: 100, company_price: 50 },
    { selling_price: 90, mrp_price: 100, company_price: 50 },
    { selling_price: 120, mrp_price: 0, company_price: 50 }, // no MRP set: unconfigured, not violating
    { selling_price: 40, mrp_price: 100, company_price: 50 }, // below cost is a warning-level rule
  ];
  for (const item of cases) {
    const server = ItemRepository.prototype._priceRuleViolation(item);
    const browser = client.priceRuleViolation(item);
    assert.deepEqual(browser, server, JSON.stringify(item));
  }
});

/* ---------- 2. the panel, in a real DOM ---------- */

const ITEM_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ITEM_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ITEM_C = 'cccccccccccccccccccccccc';
const GROUP = 'dddddddddddddddddddddddd';

function boot(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  /* Plugin stubs: the module wires scannerDetection/editable/select2/modal at
     load time. The panel under test uses none of them, but the file has to
     load whole, exactly as it ships. */
  for (const plugin of ['scannerDetection', 'editable', 'select2', 'modal', 'tooltip']) {
    $.fn[plugin] = function () { return this; };
  }

  const alerts = [];
  const gets = [];
  /* The catalog as the item endpoints would answer it: a plain item and a
     two-member variant family (size M and L of one shirt). */
  const catalog = {
    [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', selling_price: 28, mrp_price: 30,
      company_price: 24, variant_group_id: '', variant_value: '' },
    [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', selling_price: 500, mrp_price: 599,
      company_price: 300, variant_group_id: GROUP, variant_value: 'M' },
  };
  const family = [
    { id: ITEM_B, name: 'Shirt M', variant_value: 'M', selling_price: 500, mrp_price: 599, company_price: 300 },
    { id: ITEM_C, name: 'Shirt L', variant_value: 'L', selling_price: 520, mrp_price: 599, company_price: 310 },
  ];

  const PosnicPro = {
    local: { get: (k) => (k === 'general_settings' ? JSON.stringify(options.settings || {}) : null) },
    alert: (type, message) => alerts.push(type + ': ' + message),
    i18n: { t: (key, english) => english },
    receiving_lineitems: {},
    receivings: {},
    get: (params, ok) => {
      gets.push(params);
      const url = String(params.url);
      if (url.includes('getReceivingItemsAjaxList')) {
        const item = catalog[params.data.query];
        return ok({ query: params.data.query, suggestions: item ? [item] : [] });
      }
      if (url.includes('family')) {
        return ok({ type: 'success', data: family });
      }
      return ok({ type: 'success', data: {} });
    },
  };
  dom.window.PosnicPro = PosnicPro;

  /* The shared margin helper, loaded the way the bundle ships it. */
  new dom.window.Function('window', 'document',
    fs.readFileSync(HELPER, 'utf8'))(dom.window, dom.window.document);
  /* The module itself. */
  new dom.window.Function('PosnicPro', '$', 'jQuery', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, $, dom.window, dom.window.document);

  return { dom, $, PosnicPro, alerts, gets };
}

function openPanel(dom, PosnicPro, lines) {
  PosnicPro.receiving_lineitems = lines;
  const panel = dom.window.document.getElementById('receiving_pricing_panel');
  panel.open = true;
  panel.dispatchEvent(new dom.window.Event('toggle'));
  PosnicPro.receivings.pricing.refresh();
}

test('the pricing panel exists in the shipped receiving page', () => {
  const { dom } = boot();
  try {
    assert.ok(dom.window.document.getElementById('receiving_pricing_panel'), 'panel');
    assert.ok(dom.window.document.getElementById('receiving_pricing_rows'), 'rows body');
    assert.ok(dom.window.document.getElementById('receiving_price_margin_pct'), 'margin input');
    assert.ok(dom.window.document.getElementById('receiving_price_margin_mode'), 'mode select');
    /* It starts closed - silence is the default, never consent. */
    assert.equal(dom.window.document.getElementById('receiving_pricing_panel').open, false);
  } finally { dom.window.close(); }
});

test('a plain item shows as one row; a variant item expands to one row per family member', () => {
  const { dom, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 4 },
    });
    const rows = PosnicPro.receivings.pricing.rows;
    assert.equal(rows.length, 3, `expected 3 rows (1 plain + 2 variant members), got ${rows.length}`);
    const ids = rows.map((r) => r.itemId).sort();
    assert.deepEqual(ids, [ITEM_A, ITEM_B, ITEM_C].sort());
    /* Quantity received belongs to the line that arrived - the sibling
       variant shows none. */
    assert.equal(rows.find((r) => r.itemId === ITEM_B).qty, 4);
    assert.equal(rows.find((r) => r.itemId === ITEM_C).qty, 0);
    /* Rows start at the item's CURRENT selling price - the honest baseline. */
    assert.equal(rows.find((r) => r.itemId === ITEM_B).selling, 500);
    assert.equal(rows.find((r) => r.itemId === ITEM_B).mrp, 599);
  } finally { dom.window.close(); }
});

test('blank branch default shows no suggestion until the operator picks a margin', () => {
  const { dom, $, PosnicPro } = boot({ settings: {} });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(24), null,
      'no margin picked - no suggestion');
    $('#receiving_price_margin_pct').val('50').trigger('input');
    /* margin mode: 24 / (1 - 50/100) = 48 exactly as the server computes. */
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(24), 48);
    $('#receiving_price_margin_mode').val('markup').trigger('change');
    /* markup mode: 24 * 1.5 = 36. */
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(24), 36);
  } finally { dom.window.close(); }
});

test('the branch default margin prefills the picker when one is configured', () => {
  const { dom, $, PosnicPro } = boot({
    settings: { receiving_default_margin: 40, receiving_margin_mode: 'markup' },
  });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    assert.equal($('#receiving_price_margin_pct').val(), '40');
    assert.equal($('#receiving_price_margin_mode').val(), 'markup');
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(100), 140);
  } finally { dom.window.close(); }
});

test('silence is not consent: untouched rows never appear in price_updates', () => {
  const { dom, PosnicPro } = boot({ settings: { receiving_default_margin: 50 } });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    /* The operator opens the panel, LOOKS, and saves without touching a thing. */
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.deepEqual(out.updates, [], 'an untouched panel writes nothing');
  } finally { dom.window.close(); }
});

test('a panel that was never opened collects nothing at all', () => {
  const { PosnicPro } = boot();
  try {
    PosnicPro.receiving_lineitems = {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    };
    const out = PosnicPro.receivings.pricing.collect();
    assert.deepEqual(out.updates, []);
  } finally { /* nothing opened */ }
});

test('editing a row marks it and only it for the save', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 4 },
    });
    const input = $(`.receiving-pricing-selling[data-item="${ITEM_C}"]`);
    input.val('550').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.equal(out.updates.length, 1, 'only the edited row writes');
    assert.equal(out.updates[0].item_id, ITEM_C);
    assert.equal(out.updates[0].selling_price, 550);
    /* The MRP input carried the item's current MRP, so it rides along. */
    assert.equal(out.updates[0].mrp_price, 599);
  } finally { dom.window.close(); }
});

test('suggest prices prefills final selling prices with the exact server arithmetic', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 4 },
    });
    $('#receiving_price_margin_pct').val('40').trigger('input');
    PosnicPro.receivings.pricing.applySuggestions();
    /* 300 / (1 - 0.40) = 500 exactly, computed by the same helper the server
       uses. Both family members carry a cost, so both are prefilled - the
       click was the operator's explicit decision for every row it touched. */
    const rowM = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_B);
    assert.strictEqual(rowM.selling, 500);
    assert.equal(rowM.dirty, true, 'an applied suggestion is an explicit decision');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.equal(out.updates.length, 2, 'both variant rows carry a cost and both were explicitly suggested');
    assert.strictEqual(out.updates.find((u) => u.item_id === ITEM_B).selling_price, 500);
    /* 310 / 0.6 = 516.67 rounded exactly like the server. */
    assert.strictEqual(out.updates.find((u) => u.item_id === ITEM_C).selling_price, 516.67);
  } finally { dom.window.close(); }
});

test('a zero-cost line yields no suggestion and is never prefill-written', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    /* Force the cost to zero - nothing to base a margin on. */
    PosnicPro.receivings.pricing.rows[0].cost = 0;
    $('#receiving_price_margin_pct').val('40').trigger('input');
    PosnicPro.receivings.pricing.applySuggestions();
    const out = PosnicPro.receivings.pricing.collect();
    assert.deepEqual(out.updates, [], 'no cost, no suggestion, nothing written');
  } finally { dom.window.close(); }
});

test('selling above the MRP blocks the save client-side with a named error', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    /* MRP is 30 for this item; pricing it at 35 breaks the cap. */
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('35').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ok(out.error, 'the cap is a blocking error, not a warning');
    assert.match(out.error, /above the MRP/);
    assert.match(out.error, /Tata Salt/);
  } finally { dom.window.close(); }
});

test('a blank MRP input never zeroes an existing MRP', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`).val('').trigger('input');
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('29').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.equal(out.updates.length, 1);
    assert.equal(out.updates[0].mrp_price, undefined,
      'blank means "not decided here" - the stored MRP survives');
  } finally { dom.window.close(); }
});

test('the receiving controller gates price_updates behind item write permission', () => {
  /* A cashier who may receive goods but may not edit items must not use the
     receiving save as a back door into the item master. Both create and
     update carry the same gate before any write is attempted. */
  const fsx = require('fs');
  const px = require('path');
  const src = fsx.readFileSync(
    px.join(__dirname, '..', 'api', 'src', 'controllers', 'receivings.controller.js'), 'utf8');
  const gates = src.match(/data\.price_updates[\s\S]{0,220}checkPermission\('item', 'write'/g) || [];
  assert.equal(gates.length, 2, 'create and update both gate price decisions on item write');
});
