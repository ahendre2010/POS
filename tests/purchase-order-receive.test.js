'use strict';

/* Purchase-order receiving overlay tests: write validation, deferred lines,
   and the pricing panel embedded in the same operator surface. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/purchaseOrders.html');
const RECEIVING_PAGE = path.join(ROOT, 'frontend/modules/receivings_write.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/receiving_add.js');
const HELPER = path.join(ROOT, 'api/src/helpers/margin-pricing.js');
const ALPHA = 'cccccccccccccccccccccccc';
const BETA = 'dddddddddddddddddddddddd';

function boot() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8')
    + fs.readFileSync(RECEIVING_PAGE, 'utf8')
    + '</body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/index.html#/purchaseorders/test',
  });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  for (const plugin of ['scannerDetection', 'editable', 'select2', 'modal', 'tooltip', 'autocomplete']) {
    $.fn[plugin] = function () { return this; };
  }

  const catalog = {
    [ALPHA]: { item_id: ALPHA, item_name: 'Paste Alpha', selling_price: 100, mrp_price: 120, company_price: 40 },
    [BETA]: { item_id: BETA, item_name: 'Paste Beta', selling_price: 80, mrp_price: 100, company_price: 35 },
  };
  const alerts = [];
  const posts = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: (type, message) => alerts.push({ type, message }),
    i18n: { t: (key, english) => english },
    post: (params) => { posts.push(params); },
    get: (params, ok) => {
      const url = String(params.url);
      if (url.includes('getReceivingItemsAjaxList')) {
        const item = catalog[params.data.query];
        return ok({ query: params.data.query, suggestions: item ? [item] : [] });
      }
      return ok({ type: 'success', data: [] });
    },
    receiving_lineitems: {},
    configPaymentType: [],
    userACL: {},
  };
  dom.window.PosnicPro = PosnicPro;
  new dom.window.Function('window', 'document',
    fs.readFileSync(HELPER, 'utf8'))(dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'jQuery', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, $, dom.window, dom.window.document);
  return { dom, $, PosnicPro, alerts, posts };
}

function receiveState() {
  return {
    po: {
      _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      po_id: 'PO-000001',
      supplier_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      supplier_name: 'Fixture Supplier',
    },
    lines: [
      { item_id: ALPHA, item_name: 'Paste Alpha', item_unit: 'Pc', outstanding: 5, qty: 5, cost: 50, rate: 0, tax_type: 'exclusive' },
      { item_id: BETA, item_name: 'Paste Beta', item_unit: 'Pc', outstanding: 4, qty: 4, cost: 40, rate: 0, tax_type: 'exclusive' },
    ],
  };
}

function openOverlay(PosnicPro) {
  PosnicPro.purchaseorders._receive = receiveState();
  PosnicPro.purchaseorders.openReceive();
}

function openPricing(dom) {
  const panel = dom.window.document.getElementById('receiving_pricing_panel');
  panel.open = true;
  panel.dispatchEvent(new dom.window.Event('toggle'));
}

test('negative quantities and costs are not clamped or posted', () => {
  const { dom, $, PosnicPro, alerts, posts } = boot();
  try {
    openOverlay(PosnicPro);
    $('.po-receive-qty[data-idx="0"]').val('-2').trigger('input');
    $('.po-receive-cost[data-idx="0"]').val('-50').trigger('input');

    const line = PosnicPro.purchaseorders._receive.lines[0];
    assert.equal(line.qty, -2);
    assert.equal(line.cost, -50);

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 0);
    const error = alerts.find((a) => a.type === 'error');
    assert.ok(error);
    assert.match(error.message, /Paste Alpha/);
    assert.match(error.message, /Receive qty/);
    assert.match(error.message, /non-negative/);
    assert.equal($('.po-receive-qty[data-idx="0"]').attr('aria-invalid'), 'true');

    $('.po-receive-qty[data-idx="0"]').val('2').trigger('input');
    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 0);
    assert.match(alerts[alerts.length - 1].message, /Unit cost/);
    $('.po-receive-cost[data-idx="0"]').val('50').trigger('input');
    $('.po-receive-qty[data-idx="1"]').val('1').trigger('input');
    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1);
  } finally { dom.window.close(); }
});


test('purchase-order receive validation escapes item markup in alerts', () => {
  const { dom, $, PosnicPro, alerts, posts } = boot();
  try {
    openOverlay(PosnicPro);
    PosnicPro.purchaseorders._receive.lines[0].item_name = '<img src=x onerror=alert(1)>';
    $('.po-receive-qty[data-idx="0"]').val('-1').trigger('input');

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 0);
    const error = alerts.find((a) => a.type === 'error');
    assert.ok(error);
    assert.match(error.message, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(error.message, /<img src=x/);
  } finally { dom.window.close(); }
});

test('a zero-quantity deferred line is not received with the delivery', () => {
  const { dom, $, PosnicPro, posts } = boot();
  try {
    openOverlay(PosnicPro);
    $('.po-receive-qty[data-idx="0"]').val('0').trigger('input');
    $('.po-receive-qty[data-idx="1"]').val('1').trigger('input');

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1);
    const payload = JSON.parse(posts[0].data);
    assert.deepEqual(payload.items.map((i) => i.item_id), [BETA]);
    assert.deepEqual(payload.price_updates, []);
  } finally { dom.window.close(); }
});

test('the pricing panel mounts in the purchase-order receive surface and silence writes nothing', () => {
  const { dom, PosnicPro, posts } = boot();
  try {
    openOverlay(PosnicPro);
    assert.equal(dom.window.document.getElementById('receiving_pricing_card').parentElement.id, 'po_receive_pricing_slot');
    openPricing(dom);
    assert.equal(PosnicPro.receivings.pricing.rows.length, 2);

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1);
    assert.deepEqual(JSON.parse(posts[0].data).price_updates, []);
  } finally { dom.window.close(); }
});

test('a reviewed purchase-order row is submitted; a deferred row has no pricing row', () => {
  const { dom, $, PosnicPro, posts } = boot();
  try {
    openOverlay(PosnicPro);
    $('.po-receive-qty[data-idx="0"]').val('0').trigger('input');
    openPricing(dom);
    assert.equal(PosnicPro.receivings.pricing.rows.map((r) => r.itemId).join(','), BETA);

    $(`.receiving-pricing-selling[data-item="${BETA}"]`).val('90').trigger('input');
    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1);
    const payload = JSON.parse(posts[0].data);
    assert.deepEqual(payload.items.map((i) => i.item_id), [BETA]);
    assert.equal(payload.price_updates.length, 1);
    assert.equal(payload.price_updates[0].item_id, BETA);
    assert.equal(payload.price_updates[0].selling_price, 90);
  } finally { dom.window.close(); }
});

test('reopening purchase-order receiving starts with fresh pricing decisions', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openOverlay(PosnicPro);
    openPricing(dom);
    $(`.receiving-pricing-selling[data-item="${ALPHA}"]`).val('110').trigger('input');
    assert.equal(PosnicPro.receivings.pricing.rows[0].dirty, true);

    openOverlay(PosnicPro);
    assert.equal(dom.window.document.getElementById('receiving_pricing_panel').open, false,
      'a new receipt does not inherit the abandoned receipt panel state');
    openPricing(dom);
    const row = PosnicPro.receivings.pricing.rows.find((r) => r.itemId === ALPHA);
    assert.equal(row.dirty, false);
    assert.equal(row.selling, 100, 'the catalog baseline returns instead of the prior receipt edit');
    assert.equal(PosnicPro.receivings.pricing.collect().updates.length, 0);
  } finally { dom.window.close(); }
});

test('a price above MRP blocks the purchase-order receiving before POST', () => {
  const { dom, $, PosnicPro, alerts, posts } = boot();
  try {
    openOverlay(PosnicPro);
    openPricing(dom);
    $(`.receiving-pricing-selling[data-item="${ALPHA}"]`).val('130').trigger('input');

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 0);
    assert.match(alerts[alerts.length - 1].message, /above the MRP/);
  } finally { dom.window.close(); }
});

test('editing the visible purchase-order supplier text drops the hidden selected supplier id', () => {
  const { dom, $ } = boot();
  try {
    $('#po_supplier_id').val('supplier-a');
    $('#po_supplier_name').val('Supplier A');
    $('#po_supplier_name').val('Supplier B').trigger('input');
    assert.equal($('#po_supplier_id').val(), '');
  } finally {
    dom.window.close();
  }
});

test('duplicate order lines carry their own line indexes and agreed costs into the receiving payload', () => {
  const { dom, PosnicPro, posts } = boot();
  try {
    const poId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    PosnicPro.purchaseorders._detail = {
      _id: poId,
      po_id: 'PO-000009',
      supplier_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      supplier_name: 'Fixture Supplier',
      items: [
        { item_id: ALPHA, item_name: 'Paste Alpha', qty_ordered: 2, qty_received: 0, unit_cost: 10 },
        { item_id: ALPHA, item_name: 'Paste Alpha', qty_ordered: 3, qty_received: 0, unit_cost: 20 },
      ],
    };

    PosnicPro.purchaseorders.receive(poId);
    const lines = PosnicPro.purchaseorders._receive.lines;
    assert.equal(JSON.stringify(lines.map((line) => line.po_line_index)), '[0,1]');
    assert.equal(JSON.stringify(lines.map((line) => line.cost)), '[10,20]');

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1);
    const payload = JSON.parse(posts[0].data);
    assert.equal(JSON.stringify(payload.items.map((line) => line.po_line_index)), '[0,1]');
    assert.equal(JSON.stringify(payload.items.map((line) => line.purchase_unit_cost)), '[10,20]');
  } finally { dom.window.close(); }
});


test('the displayed fractional receive maximum passes validation', () => {
  const { dom, PosnicPro, posts } = boot();
  try {
    const state = receiveState();
    state.lines = [
      {
        item_id: ALPHA,
        item_name: 'Paste Alpha',
        item_unit: 'Kg',
        outstanding: 0.3 - 0.1,
        qty: 0.2,
        cost: 50,
        rate: 0,
        tax_type: 'exclusive',
      },
    ];
    PosnicPro.purchaseorders._receive = state;
    PosnicPro.purchaseorders.openReceive();

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1);
    const payload = JSON.parse(posts[0].data);
    assert.equal(payload.items.length, 1);
    assert.equal(payload.items[0].item_quantity, '0.2');
  } finally { dom.window.close(); }
});

test('purchase-order quantity display removes floating-point noise without dropping fractional precision', () => {
  const { dom, PosnicPro } = boot();
  try {
    assert.equal(PosnicPro.purchaseorders.quantityText(0.3 + 0.6), '0.9');
    assert.equal(PosnicPro.purchaseorders.quantityText(0.123456789), '0.123456789');
    assert.equal(PosnicPro.purchaseorders.quantityText(2), '2');
  } finally { dom.window.close(); }
});
