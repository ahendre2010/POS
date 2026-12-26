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
 *   1. PARITY. The exact margin arithmetic is the same file the server's item
 *      repository computes with - not a copy, the same bytes. Receiving adds
 *      an explicit opt-in retail rounding layer on top; server bulk
 *      margin operations intentionally keep exact cent arithmetic.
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
const ITEM_D = 'ffffffffffffffffffffffff';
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
    [ITEM_C]: { item_id: ITEM_C, item_name: 'Shirt L', selling_price: 520, mrp_price: 599,
      company_price: 310, variant_group_id: GROUP, variant_value: 'L' },
    [ITEM_D]: { item_id: ITEM_D, item_name: 'New Chocolate', selling_price: 0, mrp_price: 0,
      company_price: 20, variant_group_id: '', variant_value: '' },
  };
  const family = [
    { id: ITEM_B, name: 'Shirt M', variant_value: 'M', selling_price: 500, mrp_price: 599, company_price: 300 },
    { id: ITEM_C, name: 'Shirt L', variant_value: 'L', selling_price: 520, mrp_price: 599, company_price: 310 },
  ];

  const cachedSettings = options.cachedSettings !== undefined ? options.cachedSettings : (options.settings || {});
  const storage = {
    general_settings: JSON.stringify(cachedSettings),
    branch_id_set: options.branchId || 'eeeeeeeeeeeeeeeeeeeeeeee',
  };
  const PosnicPro = {
    local: { get: (k) => (storage[k] === undefined ? null : storage[k]), set: (k, v) => { storage[k] = v; } },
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
      return ok({ type: 'success', data: options.settings || {} });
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
    const supplierIcon = dom.window.document.querySelector('#button-addon-supplier i');
    assert.equal(supplierIcon.getAttribute('title'), 'Add new supplier');
    assert.equal(supplierIcon.dataset.tTitle, 'lang_add_new_supplier_easily');
    const card = dom.window.document.getElementById('receiving_pricing_card');
    assert.equal(card.dataset.module, 'item');
    assert.equal(card.dataset.access, 'write', 'receiving-only staff never see an item-price editor');
    /* It starts closed - silence is the default, never consent. */
    assert.equal(dom.window.document.getElementById('receiving_pricing_panel').open, false);
    const suggest = dom.window.document.getElementById('receiving_pricing_suggest');
    assert.equal(suggest.dataset.tTitle, 'lang_suggestion_is_prefill', 'the explanatory copy rides as a tooltip');
    assert.equal(suggest.parentElement.querySelector('small.form-text'), null,
      'no explanatory paragraph hangs below the button');
    assert.equal(dom.window.document.getElementById('receiving_pricing_hint').textContent.trim(),
      'Grey is suggested; dark is defined. Only your changes are saved.',
      'the panel explains the grey/dark price language without rounding promises');
    assert.equal(dom.window.document.getElementById('receiving_pricing_hint').textContent.includes('round up'), false,
      'panel copy does not promise rounding when no step is configured');
    assert.equal(suggest.getAttribute('title').includes('shop currency'), false,
      'suggestion copy does not promise currency-based rounding');
    const headings = [...dom.window.document.querySelectorAll('#receiving_pricing_table th')].map((th) => th.textContent.trim());
    assert.deepEqual(headings.slice(0, 5), ['Items', 'Qty', 'Cost', 'Selling', 'MRP'],
      'the upstream price columns are preserved without a separate suggestion column');
    assert.equal(headings.includes('Suggested'), false);
    const css = fs.readFileSync(path.join(ROOT, 'frontend/static/style/css/modules/receiving.css'), 'utf8');
    assert.match(css, /#receiving_pricing_table input\.form-control-sm \{\s*[^}]*color: var\(--theme-text-primary/,
      "defined input values use the theme's dark primary text");
    assert.match(css, /#receiving_pricing_table input\.form-control-sm::placeholder \{\s*color: var\(--theme-text-muted[^\n]*!important/,
      'suggestions stay visibly grey rather than browser-faint placeholder text');
  } finally { dom.window.close(); }
});

test('the legacy mark-received refresh reaches the unified purchase list', () => {
  const { dom, PosnicPro } = boot();
  try {
    let page = null;
    PosnicPro.purchaseorders.loadList = function (requested) { page = requested; };
    PosnicPro.receivings.receivingsTable('receivings');
    assert.equal(page, 1, 'the old callback API refreshes the visible purchase list instead of throwing');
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

test('two received members of one variant family produce one pricing row each', () => {
  const { dom, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 4 },
      [ITEM_C]: { item_id: ITEM_C, item_name: 'Shirt L', item_price: 310, item_quantity: 2 },
    });
    const rows = PosnicPro.receivings.pricing.rows;
    assert.equal(rows.length, 2, `family expansion must not duplicate rows, got ${rows.map((r) => r.itemId).join(',')}`);
    assert.equal(rows.find((r) => r.itemId === ITEM_B).qty, 4);
    assert.equal(rows.find((r) => r.itemId === ITEM_B).cost, 300);
    assert.equal(rows.find((r) => r.itemId === ITEM_C).qty, 2);
    assert.equal(rows.find((r) => r.itemId === ITEM_C).cost, 310);
  } finally { dom.window.close(); }
});

test('quantity and cost edits use the current table snapshot rather than stale line blobs', () => {
  const { dom, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 1 },
      [ITEM_C]: { item_id: ITEM_C, item_name: 'Shirt L', item_price: 310, item_quantity: 1 },
    });
    PosnicPro.receivings.addLineReceivingTable = [
      { item_id: ITEM_B, item_name: 'Shirt M', item_price: '305', item_quantity: '2' },
      { item_id: ITEM_C, item_name: 'Shirt L', item_price: '315', item_quantity: '3' },
    ];
    PosnicPro.receivings.pricing.refresh();
    const rows = PosnicPro.receivings.pricing.rows;
    assert.equal(rows.find((r) => r.itemId === ITEM_B).qty, 2);
    assert.equal(rows.find((r) => r.itemId === ITEM_B).cost, 305);
    assert.equal(rows.find((r) => r.itemId === ITEM_C).qty, 3);
    assert.equal(rows.find((r) => r.itemId === ITEM_C).cost, 315);
  } finally { dom.window.close(); }
});

test('a visible quantity edit retriggers the pricing panel refresh', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    $('#receiving_print tbody').append(
      '<tr id="receiving_row_' + ITEM_A + '"><td><input id="addReceivingLineItemQty_' + ITEM_A + '" value="3"></td></tr>'
    );
    let calls = 0;
    PosnicPro.receivings.pricing.onLinesChanged = function () { calls += 1; };
    PosnicPro.receivings.receivingTextboxQtyChange(3, ITEM_A);
    assert.equal(calls, 1);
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

test('branch pricing defaults are fetched even before the settings page is opened', async () => {
  const serverSettings = {
    receiving_default_margin: 35,
    receiving_margin_mode: 'markup',
    receiving_price_rounding_step: 1,
  };
  const { dom, $, PosnicPro, gets } = boot({
    cachedSettings: {},
    settings: serverSettings,
  });
  try {
    /* The cache starts empty in production until Core Settings is opened; the
       panel must ask the branch document itself rather than silently use blank. */
    PosnicPro.receivings.pricing.activate('receiving', null, true);
    await Promise.resolve();
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    assert.equal($('#receiving_price_margin_pct').val(), '35');
    assert.equal($('#receiving_price_margin_mode').val(), 'markup');
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(100), 135);
    const branchReads = gets.filter((params) => params.url === 'branches/getOneStore');
    assert.equal(branchReads.length, 1);
    serverSettings.receiving_default_margin = 15;
    serverSettings.receiving_margin_mode = 'margin';
    PosnicPro.receivings.pricing.activate('receiving', null, true);
    assert.equal(gets.filter((params) => params.url === 'branches/getOneStore').length, 2,
      'each activation revalidates the branch posture so a settings save cannot go stale');
    assert.equal($('#receiving_price_margin_pct').val(), '15',
      'an untouched stale margin is replaced by the revalidated branch default');
    assert.equal($('#receiving_price_margin_mode').val(), 'margin');
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(20), 24,
      'the configured whole-rupee branch step is fetched with the pricing defaults');
    const cachedAfterFetch = JSON.parse(PosnicPro.local.get('general_settings'));
    assert.equal(cachedAfterFetch.receiving_price_rounding_step, '1',
      'the configured step is cached for offline suggestions');

    $('#receiving_price_margin_pct').val('22').trigger('input');
    serverSettings.receiving_default_margin = 18;
    serverSettings.receiving_price_rounding_step = '';
    PosnicPro.receivings.pricing.activate('receiving', null, true);
    assert.equal($('#receiving_price_margin_pct').val(), '22',
      'an operator-touched margin is preserved across revalidation');
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(20), 25.64,
      'clearing the configured step disables retail rounding');

    PosnicPro.local.set('branch_id_set', 'ffffffffffffffffffffffff');
    PosnicPro.local.set('general_settings', '{}');
    assert.equal(PosnicPro.receivings.pricing.defaults().margin, '',
      'one branch\'s fetched default is not reused after a branch switch');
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
    assert.equal(out.updates[0].mrp_price, undefined, 'an untouched field is not rewritten');
  } finally { dom.window.close(); }
});

test('editing only the MRP writes only the MRP', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`).val('32').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.equal(out.updates.length, 1);
    assert.equal(out.updates[0].mrp_price, 32);
    assert.equal(out.updates[0].selling_price, undefined, 'the selling price is not rewritten');
  } finally { dom.window.close(); }
});

test('opening a different receiving for edit starts without prior price decisions', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('29').trigger('input');
    assert.equal(PosnicPro.receivings.pricing.collect().updates.length, 1);

    PosnicPro.receivings.configureEntry('edit');
    assert.equal(dom.window.document.getElementById('receiving_pricing_panel').open, false);
    assert.equal(PosnicPro.receivings.pricing.rows.length, 0);
    assert.equal(PosnicPro.receivings.pricing.collect().updates.length, 0,
      'a dirty decision from another receiving cannot ride into an edit');
  } finally { dom.window.close(); }
});

test('reset after save clears pricing state before a purchase-order context switch', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('29').trigger('input');
    assert.equal(PosnicPro.receivings.pricing.collect().updates.length, 1);

    PosnicPro.receivings.pricing.reset();
    PosnicPro.receivings.pricing.activate('purchaseOrder', 'po_receive_pricing_slot', true);
    PosnicPro.receivings.pricing.activate('receiving');

    assert.equal(dom.window.document.getElementById('receiving_pricing_panel').open, false);
    assert.equal(PosnicPro.receivings.pricing.rows.length, 0);
    assert.equal(PosnicPro.receivings.pricing.collect().updates.length, 0,
      'a saved receipt decision cannot reappear after leaving the PO overlay');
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

test('suggestions round only the selling price and never touch an existing MRP', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $('#receiving_price_margin_pct').val('12.5').trigger('input');
    const rowHtml = dom.window.document.getElementById('rp_' + ITEM_A).innerHTML;
    assert.ok(rowHtml.indexOf('receiving-pricing-selling') < rowHtml.indexOf('receiving-pricing-mrp'),
      'the rendered input order matches the selling-first column order');
    PosnicPro.receivings.pricing.applySuggestions();

    /* 24 / (1 - 0.125) = 27.428571..., rounded for the selling price. */
    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val(), '27.43');
    assert.equal($(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`).val(), '30',
      'the existing catalog MRP is visible as the defined value');
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(row.sellingDirty, true);
    assert.equal(row.mrpDirty, false, 'the suggestion is not an MRP decision');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.equal(out.updates.length, 1);
    assert.equal(out.updates[0].selling_price, 27.43);
    assert.equal(out.updates[0].mrp_price, undefined, 'no MRP write rides along');
  } finally { dom.window.close(); }
});

test('retail suggestions use exact cent prices unless a rounding step is configured', () => {
  assert.equal(client.suggestRetail('margin', 10, 20), 22.22,
    'blank rounding leaves the exact cent suggestion');
  assert.equal(client.suggestRetail('margin', 10, 20, ''), 22.22,
    'an explicitly blank step also disables retail rounding');
  assert.equal(client.suggestRetail('margin', 10, 22.5), 25,
    'an exact cent result remains unchanged');
  assert.equal(client.suggestRetail('margin', 10, 20, 1), 23,
    'a configured whole-unit step rounds 22.22 upward to 23');
  assert.equal(client.suggestRetail('margin', 10, 20, 10), 30,
    'a configured ten-unit step rounds 22.22 upward to 30');
  assert.equal(client.suggestRetail('margin', 10, 20, 0.5), 22.5,
    'a configured half-unit step can end at one decimal');
  assert.equal(client.suggestRetail('margin', 10, 27, 10), 30,
    'an exact multiple of the configured step is not bumped again');
  assert.equal(client.normalizeCashStep('1.005'), null, 'the POS cent catalog cannot represent sub-cent steps');
  assert.equal(client.normalizeCashStep('0'), null, 'zero is invalid; blank disables retail rounding');
  assert.equal(client.normalizeCashStep(''), '', 'blank means no retail rounding');
  assert.equal(client.normalizeCashStep(131072.05), 131072.05,
    'large valid cent steps are not rejected for floating-point representation noise');
  assert.equal(client.normalizeCashStep(131072.050001), null,
    'large sub-cent steps remain invalid');
  assert.equal(client.normalizeCashStep(true), null, 'booleans are not numeric rounding steps');
  assert.equal(client.normalizeCashStep([1]), null, 'arrays are not numeric rounding steps');
  assert.equal(client.cashDigits(''), 2);
  assert.equal(client.cashDigits(0.5), 1);
  assert.equal(client.cashDigits(1), 0);
  assert.equal(client.suggestRetail('markup', 0, 1020.000001, 10), 1030,
    'a real excess above a configured step is not mistaken for floating-point noise');
  assert.equal(client.suggestRetail('markup', 0, 1020, 10), 1020,
    'an exact configured step remains unchanged');
  assert.equal(client.suggestRetail('markup', 0, 1020.000001, ''), 1020,
    'without a configured step the price is represented at cent precision');
  assert.equal(client.suggestRetail('markup', 25, 1.02, ''), 1.28,
    'exact half-cent results round up without binary floating-point noise');
  assert.equal(client.suggestRetail('markup', 10, 0.004, ''), null,
    'a positive sub-cent result never becomes a zero selling suggestion');
  assert.equal(client.suggestRetail('margin', 33.33, 16.6675, 5), 25,
    'representation noise below an exact configured step does not bump the suggestion');
  assert.equal(client.suggestRetail('margin', 96.7, 3.3, 5), 100,
    'high-margin exact configured steps are not bumped by binary arithmetic noise');
});

test('blank rounding keeps exact selling cent prices while MRP stays defined and unwritten', () => {
  const { dom, $, PosnicPro } = boot({
  });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val(), '28',
      'a defined catalog selling price is shown as the dark input value');
    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).attr('placeholder'), '',
      'no grey suggestion competes with a defined selling price');
    $('#receiving_price_margin_pct').val('10').trigger('input');
    PosnicPro.receivings.pricing.applySuggestions();

    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val(), '26.67',
      'blank rounding leaves the exact cent suggestion');
  } finally { dom.window.close(); }
});

test('blank rounding is visible and written only as exact selling price', () => {
  const { dom, $, PosnicPro } = boot({
  });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 20, item_quantity: 10 },
    });
    $('#receiving_price_margin_pct').val('10').trigger('input');
    PosnicPro.receivings.pricing.applySuggestions();

    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val(), '22.22',
      '20 cost at 10% margin stays exact when rounding is blank');
    assert.equal($(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`).val(), '30');
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(row.mrpDirty, false);
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.deepEqual(out.updates, [{ item_id: ITEM_A, selling_price: 22.22 }]);

    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('23.45').trigger('input');
    const manual = PosnicPro.receivings.pricing.collect();
    assert.ifError(manual.error);
    assert.deepEqual(manual.updates, [{ item_id: ITEM_A, selling_price: 23.45 }],
      'the shop can still choose an unrounded selling price manually');
  } finally { dom.window.close(); }
});

test('a configured rounding step applies upward for suggestions only', () => {
  const { dom, $, PosnicPro } = boot({
    cachedSettings: {
      receiving_price_rounding_step: 1,
    },
  });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 20, item_quantity: 10 },
    });
    $('#receiving_price_margin_pct').val('10').trigger('input');
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(20), 23,
      'the shop-configured whole-unit step rounds the exact suggestion upward');
    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).attr('placeholder'), '',
      'a defined selling price does not show a grey suggestion');
    PosnicPro.receivings.pricing.applySuggestions();
    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val(), '23');

    PosnicPro.local.set('general_settings', JSON.stringify({
      receiving_price_rounding_step: 0.5,
    }));
    $('#receiving_price_margin_pct').val('10').trigger('input');
    assert.strictEqual(PosnicPro.receivings.pricing.suggestion(20), 22.5);

    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('23.45').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.deepEqual(out.updates, [{ item_id: ITEM_A, selling_price: 23.45 }],
      'the configured step never constrains a manual selling price');
  } finally { dom.window.close(); }
});

test('accepting a grey suggestion converts it into a dark defined selling value', () => {
  const { dom, $, PosnicPro } = boot({
    cachedSettings: {
      receiving_price_rounding_step: 1,
    },
  });
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_D]: { item_id: ITEM_D, item_name: 'New Chocolate', item_price: 20, item_quantity: 10 },
    });
    const input = $(`.receiving-pricing-selling[data-item="${ITEM_D}"]`);
    assert.equal(input.val(), '', 'an item without a selling price starts undecided');
    $('#receiving_price_margin_pct').val('10').trigger('input');
    assert.equal(input.attr('placeholder'), '23',
      'the suggestion is grey placeholder text inside the selling-price column');
    assert.equal($(`.receiving-pricing-mrp[data-item="${ITEM_D}"]`).val(), '',
      'an item without MRP keeps the MRP box empty');

    PosnicPro.receivings.pricing.applySuggestions();

    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_D}"]`).val(), '23',
      'the explicit suggestion action turns it into a defined input value');
    assert.equal($(`.receiving-pricing-selling[data-item="${ITEM_D}"]`).attr('step'), '0.01',
      'manual selling prices are not forced onto the suggestion increment');
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_D);
    assert.equal(row.sellingDirty, true);
    assert.equal($(`#${row.key} .receiving-pricing-will-save`).text(), 'Will be saved');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.deepEqual(out.updates, [{ item_id: ITEM_D, selling_price: 23 }]);
  } finally { dom.window.close(); }
});

test('clearing a manual price returns the row to keep-current rather than pending write', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    const input = $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`);
    input.val('29').trigger('input');
    let row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(row.dirty, true);
    assert.equal($(`#${row.key} .receiving-pricing-will-save`).text(), 'Will be saved',
      'typing a decision immediately shows the visible save indicator');
    input.val('').trigger('input');
    row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(row.sellingDirty, false);
    assert.equal(input.val(), '',
      'clearing does not restore the old value while the operator is still editing');
    input.val('29').trigger('input');
    row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(row.selling, 29, 'the next keystrokes replace the price instead of editing the restored one');

    input.val('').trigger('input');
    input.trigger('focusout');
    row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(input.val(), '28',
      'leaving a cleared defined price visibly restores the catalog value instead of looking like deletion');
    assert.equal(row.dirty, false, 'a blank decision is not advertised as Will be saved');
    assert.equal($(`#${row.key} .receiving-pricing-will-save`).length, 0,
      'clearing the decision removes the visible save indicator without a rerender');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ifError(out.error);
    assert.deepEqual(out.updates, []);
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

test('editing a valid second row does not hide another row\'s live MRP warning', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 1 },
    });
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('35').trigger('input');
    assert.equal($('#receiving_pricing_error').hasClass('d-none'), false);
    assert.match($('#receiving_pricing_error').text(), /Tata Salt/);

    $(`.receiving-pricing-selling[data-item="${ITEM_B}"]`).val('500').trigger('input');
    assert.equal($('#receiving_pricing_error').hasClass('d-none'), false,
      'the unrelated valid row must not clear the remaining violation');
    assert.match($('#receiving_pricing_error').text(), /Tata Salt/);
  } finally { dom.window.close(); }
});

test('an untouched catalog violation does not warn when it is not part of the save', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
      [ITEM_B]: { item_id: ITEM_B, item_name: 'Shirt M', item_price: 300, item_quantity: 1 },
    });
    const untouched = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    untouched.catalogSelling = 35;
    untouched.catalogMrp = 30;

    $(`.receiving-pricing-selling[data-item="${ITEM_B}"]`).val('500').trigger('input');
    assert.equal($('#receiving_pricing_error').hasClass('d-none'), true,
      'an untouched row is not a pending write, so its catalog state is not a save-blocking advisory');
  } finally { dom.window.close(); }
});

test('lowering only the MRP below the current selling price is blocked', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`).val('25').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ok(out.error, 'the merged catalog result is judged, not only the edited field');
    assert.match(out.error, /above the MRP/);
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

test('the pricing defaults live in inventory settings and carry search aliases', () => {
  const src = fs.readFileSync(path.join(ROOT, 'frontend/modules/settings_write.html'), 'utf8');
  const inventory = src.indexOf('id="inv-sub-general"');
  const control = src.indexOf('id="receiving_default_margin"');
  const nextTab = src.indexOf('id="inv-sub-stock"');
  assert.ok(inventory >= 0 && control > inventory && control < nextTab,
    'the control is inside the inventory general settings pane');
  assert.match(src.slice(control, control + 500), /data-search-aliases="Receiving default margin\|margin percentage\|price suggestion\|markup receiving"/);
  assert.ok(src.indexOf('id="receiving_margin_mode"') > control && src.indexOf('id="receiving_margin_mode"') < nextTab);
  const rounding = src.indexOf('id="receiving_price_rounding_step"');
  assert.ok(rounding > control && rounding < nextTab, 'the rounding step lives beside the receiving pricing defaults');
  assert.match(src.slice(rounding, rounding + 500), /data-search-aliases="Receiving price rounding\|round suggestions\|price rounding step\|cash rounding"/);
});

test('the rounding control uses concise no-rounding placeholder copy', () => {
  const src = fs.readFileSync(path.join(ROOT, 'frontend/modules/settings_write.html'), 'utf8');
  const rounding = src.indexOf('id="receiving_price_rounding_step"');
  const control = src.slice(rounding, rounding + 500);
  assert.match(control, /data-t-placeholder="lang_no_rounding"/);
  assert.equal(control.includes('lang_receiving_rounding_step_help'), false,
    'the control does not carry explanatory body copy below the box');
});

test('generated OpenAPI documents receiving price rows as a nested array schema', () => {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/openapi.json'), 'utf8'));
  for (const [pathName, method] of [['/receivings', 'post'], ['/receivings/{id}', 'put']]) {
    const schema = spec.paths[pathName][method].requestBody.content['application/json'].schema;
    const rows = schema.properties.price_updates;
    assert.equal(rows.type, 'array');
    assert.equal(rows.maxItems, 500);
    assert.equal(rows.items.type, 'object');
    assert.equal(rows.items.properties.item_id.format, 'objectid');
    assert.deepEqual(rows.items.required, ['item_id']);
    assert.equal(rows.items.properties.selling_price.minimum, 0);
    assert.equal(rows.items.properties.mrp_price.minimum, 0);
  }
  const wizardCategories = spec.paths['/install/wizard'].post.requestBody.content['application/json'].schema.properties.businessCategories;
  assert.equal(wizardCategories.items.type, 'string', 'scalar wildcard validators describe array items, not an "undefined" property');
  assert.equal(wizardCategories.items.properties, undefined);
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

test('pricing alert text escapes catalog item markup', () => {
  const { dom, $, PosnicPro, alerts } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    row.name = '<img src=x onerror=alert(1)>';
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('35').trigger('input');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ok(out.error);
    assert.match(out.error, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(out.error, /<img src=x/);

    PosnicPro.receivings.alertServer('error', '<img src=x onerror=alert(1)>');
    assert.match(alerts[0], /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(alerts[0], /<img src=x/);
  } finally { dom.window.close(); }
});

test('an incomplete numeric selling entry stays a blocking decision instead of disappearing', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    const input = $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`)[0];
    input.value = '';
    Object.defineProperty(input, 'validity', { value: { badInput: true }, configurable: true });
    $(input).trigger('input');

    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ITEM_A);
    assert.equal(row.sellingDirty, true, 'badInput is still an operator decision, not a cleared field');
    const out = PosnicPro.receivings.pricing.collect();
    assert.ok(out.error, 'the save must stop instead of silently omitting the price');
    assert.match(out.error, /enter a valid selling price/);
  } finally { dom.window.close(); }
});

test('an incomplete numeric MRP entry also blocks instead of being silently omitted', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    const input = $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`)[0];
    input.value = '';
    Object.defineProperty(input, 'validity', { value: { badInput: true }, configurable: true });
    $(input).trigger('input');
    PosnicPro.receivings.pricing.render();
    const rerendered = $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`)[0];
    assert.equal(rerendered, input, 'render preserves the incomplete input element and its visible typed state');
    assert.equal(rerendered.validity.badInput, true);

    const out = PosnicPro.receivings.pricing.collect();
    assert.ok(out.error);
    assert.match(out.error, /enter a valid MRP/);
  } finally { dom.window.close(); }
});

test('margin changes update suggestions without destroying an incomplete MRP entry', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    const input = $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`)[0];
    input.value = '';
    Object.defineProperty(input, 'validity', { value: { badInput: true }, configurable: true });
    $(input).trigger('input');

    $('#receiving_price_margin_pct').val('11').trigger('input');
    const after = $(`.receiving-pricing-mrp[data-item="${ITEM_A}"]`)[0];
    assert.equal(after, input, 'the invalid input element must survive a suggestion refresh');
    assert.equal(after.validity.badInput, true);

    const out = PosnicPro.receivings.pricing.collect();
    assert.ok(out.error);
    assert.match(out.error, /enter a valid MRP/);
  } finally { dom.window.close(); }
});


test('cancelling the receiving form disarms unsaved pricing decisions', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.defaultSupplierSet = () => {};
    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    $(`.receiving-pricing-selling[data-item="${ITEM_A}"]`).val('29').trigger('input');
    assert.equal(PosnicPro.receivings.pricing.rows[0].dirty, true);

    PosnicPro.receivings.resetReceivingsForm();
    assert.deepEqual(PosnicPro.receivings.pricing.rows, []);
    assert.equal(dom.window.document.getElementById('receiving_pricing_panel').open, false);

    openPanel(dom, PosnicPro, {
      [ITEM_A]: { item_id: ITEM_A, item_name: 'Tata Salt', item_price: 24, item_quantity: 10 },
    });
    assert.equal(PosnicPro.receivings.pricing.rows[0].dirty, false,
      'the cancelled decision must not re-arm when the same item is added again');
  } finally { dom.window.close(); }
});


test('purchase sheets keep date-only expected delivery on the promised calendar day west of UTC', () => {
  const { dom, PosnicPro } = boot();
  const oldTz = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const html = PosnicPro.purchaseorders.buildPurchaseSheet({
      receiving_status: 'Open',
      expected_date: '2026-01-10',
      supplier_name: 'Supplier',
      items: [],
    });
    assert.match(html, /Expected: 10\/1\/2026/);
  } finally {
    if (oldTz === undefined) delete process.env.TZ;
    else process.env.TZ = oldTz;
    dom.window.close();
  }
});


test('receiving line rendering escapes catalog item markup', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    $.fn.number = function () { return this; };
    const name = '<img src=x onerror=alert(1)> Tata Salt';
    PosnicPro.receivings.addReceivingLineItems({
      item_id: ITEM_A,
      item_name: name,
      company_price: 24,
      item_quantity: 1,
      item_unit: 'Pc',
      barcode_id: 'PR32-A',
      available_quantity: 0,
      tax: 0,
      tax_type: 'exclusive',
    });
    const cell = $('#addReceivingLineItemName_' + ITEM_A);
    assert.equal(cell.find('img').length, 0);
    assert.equal(cell.text(), name);
  } finally { dom.window.close(); }
});
