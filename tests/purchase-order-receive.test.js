'use strict';

/*
 * Purchase-order receiving overlay regression tests.
 *
 * The harness loads the shipped purchaseOrders.html fragment and the shipped
 * receiving_add.js module in a DOM, then drives the same inputs the operator
 * uses. Only the network is stubbed. These tests pin two write-safety rules:
 * impossible negative numbers stop before the POST, and a zero-quantity
 * deferred line is not received with the rest of the delivery.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/purchaseOrders.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/receiving_add.js');

function boot() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/index.html#/purchaseorders/test',
  });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  for (const plugin of ['scannerDetection', 'editable', 'select2', 'modal', 'tooltip', 'autocomplete']) {
    $.fn[plugin] = function () { return this; };
  }

  const alerts = [];
  const posts = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: (type, message) => alerts.push({ type, message }),
    i18n: { t: (key, english) => english },
    post: (params, success) => {
      posts.push(params);
      /* The write is intentionally not completed here: the payload is the
         subject of the test, and completion only navigates the page. */
    },
    get: () => {},
    configPaymentType: [],
    userACL: {},
  };
  dom.window.PosnicPro = PosnicPro;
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
      {
        item_id: 'cccccccccccccccccccccccc',
        item_name: 'Paste Alpha',
        item_unit: 'Pc',
        outstanding: 5,
        qty: 5,
        cost: 50,
        rate: 0,
        tax_type: 'exclusive',
      },
      {
        item_id: 'dddddddddddddddddddddddd',
        item_name: 'Paste Beta',
        item_unit: 'Pc',
        outstanding: 4,
        qty: 4,
        cost: 40,
        rate: 0,
        tax_type: 'exclusive',
      },
    ],
  };
}

function openOverlay(PosnicPro) {
  PosnicPro.purchaseorders._receive = receiveState();
  PosnicPro.purchaseorders.renderReceiveRows();
}

test('negative quantities and costs are not clamped or posted', () => {
  const { dom, $, PosnicPro, alerts, posts } = boot();
  try {
    openOverlay(PosnicPro);
    $('.po-receive-qty[data-idx="0"]').val('-2').trigger('input');
    $('.po-receive-cost[data-idx="0"]').val('-50').trigger('input');

    const line = PosnicPro.purchaseorders._receive.lines[0];
    assert.equal(line.qty, -2, 'the typed quantity is preserved for validation, not silently clamped');
    assert.equal(line.cost, -50);

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 0, 'nothing is posted while an input is negative');
    const error = alerts.find((a) => a.type === 'error');
    assert.ok(error, 'an error is shown');
    assert.match(error.message, /Paste Alpha/);
    assert.match(error.message, /Receive qty/);
    assert.match(error.message, /non-negative/);
    assert.equal($('.po-receive-qty[data-idx="0"]').attr('aria-invalid'), 'true', 'the offending field is marked');

    /* Quantity is only the first offending field. Correct it and the save
       must still stop at the negative cost rather than clamping it into a
       plausible receipt. */
    $('.po-receive-qty[data-idx="0"]').val('2').trigger('input');
    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 0);
    assert.match(alerts[alerts.length - 1].message, /Unit cost/);
    $('.po-receive-cost[data-idx="0"]').val('50').trigger('input');
    $('.po-receive-qty[data-idx="1"]').val('1').trigger('input');
    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1, 'valid quantities and costs are received');
  } finally { dom.window.close(); }
});

test('a zero-quantity deferred line is not received with the delivery', () => {
  const { dom, $, PosnicPro, posts } = boot();
  try {
    openOverlay(PosnicPro);
    $('.po-receive-qty[data-idx="0"]').val('0').trigger('input');
    $('.po-receive-qty[data-idx="1"]').val('1').trigger('input');

    PosnicPro.purchaseorders.saveReceive();
    assert.equal(posts.length, 1, 'the valid second line can be received');
    const payload = JSON.parse(posts[0].data);
    assert.deepEqual(payload.items.map((i) => i.item_id), ['dddddddddddddddddddddddd']);
    assert.equal(payload.price_updates, undefined, 'no catalogue price write rides the receiving');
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
