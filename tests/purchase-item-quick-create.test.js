const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * Inline item creation inside the standard purchase-order entry, driven in
 * the shipped purchase page markup. Only browser plugins and the network are
 * stubbed: the autocomplete configuration under test is the exact object the
 * module registers at runtime.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/purchaseOrders.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/receiving_add.js');

async function boot() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  for (const plugin of ['scannerDetection', 'editable', 'select2', 'modal', 'tooltip', 'validate']) {
    $.fn[plugin] = function () { return this; };
  }
  $.validator = { addMethod: () => {} };
  new dom.window.Function('window', 'document', '$', 'jQuery',
    fs.readFileSync(path.join(ROOT, 'frontend/static/script/js/jQuery-Autocomplete.min.js'), 'utf8'))(
      dom.window, dom.window.document, $, $);

  const quickPopups = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: () => {},
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    checkAccess: () => true,
    convertFormatDateTime: (v) => v,
    sales: {},
    quickitems: {
      popup: (name, done, options) => {
        quickPopups.push({ name, options });
        done('item-new-1', { name, company_price: 200, selling_price: 280, quantity: 0 });
      },
    },
    get: (params, ok) => {
      if (String(params.url).includes('getReceivingItemsAjaxList')) return ok({ suggestions: [] });
      return ok({ type: 'success', data: {} });
    },
    post: (params, ok) => ok({ type: 'success', data: {} }),
  };
  dom.window.PosnicPro = PosnicPro;
  dom.window.hasher = { setHash: () => {} };
  dom.window.swal = () => {};

  new dom.window.Function('PosnicPro', '$', 'jQuery', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, $, dom.window, dom.window.document);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { dom, $, PosnicPro, quickPopups };
}

test('typing an unknown purchase item offers quick-create without leaving the order', async () => {
  const { dom, $, PosnicPro, quickPopups } = await boot();
  try {
    const config = $('#po_item_search').data('autocomplete') && $('#po_item_search').data('autocomplete').options;
    assert.ok(config, 'the purchase item autocomplete is mounted');
    let result = null;
    config.lookup('Bra 32 Black', (out) => { result = out; });
    assert.equal(result.suggestions.length, 1);
    assert.equal(result.suggestions[0].data.__action, 'create', 'no-match becomes a create action');
    config.onSelect(result.suggestions[0]);
    assert.equal(quickPopups.length, 1, 'the existing item-create popup is reused');
    assert.equal(quickPopups[0].name, 'Bra 32 Black');
    assert.equal(quickPopups[0].options.context, 'purchase');
    const line = PosnicPro.purchaseorders._lines['item-new-1'];
    assert.ok(line, 'the created item joins the purchase order immediately');
    assert.equal(line.name, 'Bra 32 Black');
    assert.equal(line.cost, 200, 'the inline cost becomes the purchase line cost');
    assert.equal(line.qty, 1);
  } finally { dom.window.close(); }
});

test('a partial catalogue match still offers creation for the exact unknown item', async () => {
  const { dom, $, PosnicPro } = await boot();
  try {
    PosnicPro.get = (params, ok) => {
      if (String(params.url).includes('getReceivingItemsAjaxList')) {
        return ok({ suggestions: [{ item_name: 'Bra 32 Red', item_id: 'red-1' }] });
      }
      return ok({ type: 'success', data: {} });
    };
    const config = $('#po_item_search').data('autocomplete').options;
    let result = null;
    config.lookup('Bra 32 Black', (out) => { result = out; });
    assert.equal(result.suggestions.length, 2);
    assert.equal(result.suggestions[0].data.item_id, 'red-1', 'real matches stay first');
    assert.equal(result.suggestions[1].data.__action, 'create', 'the unknown exact item can still be created');
  } finally { dom.window.close(); }
});

test('labels from an intake-created receiving path carry the physical row numbers forward', async () => {
  const { dom, PosnicPro } = await boot();
  try {
    const opened = [];
    dom.window.PosnicShelfLabels = {
      loadLabelPricedItems(ids, done) {
        done(ids.map((id) => ({ _id: id, name: 'Item ' + id, barcode_id: '2000000' + id, label_price: 10 })));
      },
      open(root, options) { opened.push(options); },
    };
    PosnicPro.purchaseorders._detail = {
      _id: 'po-1',
      po_id: 'PO-1',
      intake_batch_id: 'pi-1',
      items: [
        { item_id: '7', item_name: 'First physical row', qty_ordered: 2, qty_received: 2, unit_cost: 200, intake_row_key: 'r1' },
        { item_id: '8', item_name: 'Second physical row', qty_ordered: 3, qty_received: 0, unit_cost: 250, intake_row_key: 'r2' },
      ],
    };
    PosnicPro.purchaseorders.printLabels();
    assert.equal(opened.length, 1);
    assert.deepEqual(opened[0].entries.map((entry) => entry.sourceRow), [1, 2]);
    assert.equal(opened[0].entries[0].quantityBasis, 'received');
    assert.equal(opened[0].entries[1].quantityBasis, 'ordered');
  } finally { dom.window.close(); }
});

test('an operator without item write is not offered a create action that cannot succeed', async () => {
  const { dom, $, PosnicPro } = await boot();
  try {
    PosnicPro.checkAccess = () => false;
    const config = $('#po_item_search').data('autocomplete').options;
    let result = null;
    config.lookup('Unauthorized item', (out) => { result = out; });
    assert.deepEqual(result.suggestions, []);
  } finally { dom.window.close(); }
});
