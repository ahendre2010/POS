const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * Round-6 UX regression coverage for the purchase intake / bulk add /
 * receiving surfaces. The findings these pin down, in the operator's words:
 *
 *  - "committing rows will create purchase order directly - it does not
 *    integrate well with posnic PO creation": the intake batch IS the form's
 *    order, so the form's own save buttons are gated while a batch is in
     play - one order, one door, never a shadow PO.
 *  - "bulk item add table layout differs from purchase order": the type
 *    column leads the row exactly like intake, and paste still maps by
 *    field name rather than screen position.
 *  - "it asks user to enter item name first - item type should generate
 *    name": type first, attributes compose the name.
 *  - "more columns does not generate SKU or barcode": live generation
 *    reaches typeless rows through the branch default scheme, in both
 *    column modes, and barcode consent is honestly mirrored before save.
 *  - "receive stock screen isn't aligned properly": compact capped inputs
 *    in the pricing panel and the PO receive margin field, with a grid
 *    whose second row shares the first row's columns.
 */

const ROOT = path.join(__dirname, '..');
const QUICK_PAGE = path.join(ROOT, 'frontend/modules/quick_items.html');
const QUICK_MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/quick_items.js');
const PO_PAGE = path.join(ROOT, 'frontend/modules/purchaseOrders.html');
const INTAKE_MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/purchase_intake.js');
const ENGINE = path.join(ROOT, 'frontend/static/script/js/modules/js/intake_type_engine.js');
const RECEIVING_PAGE = path.join(ROOT, 'frontend/modules/receivings_write.html');

const TYPES = [
  { _id: 'type-bra', name: 'Bra', code: 'BRA', variant_fields: [], sizes: [], sku_scheme: '{type}-{brand}-{seq:3}' },
];

/* ---------------------------------------------------------- bulk grid boot */
function bootBulk(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(QUICK_PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  const skuCalls = [];
  const PosnicPro = {
    local: { get: () => null, set: () => {} },
    alert: () => {},
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    get: (params, ok) => {
      const url = String(params.url);
      if (url.includes('setup/item-types')) {
        return ok({ type: 'success', data: options.itemTypes || [] });
      }
      if (url.includes('internalIdentifierSettings')) {
        return ok({ type: 'success', data: { values: options.identifierSettings || { enabled: true, generate_barcode: true, generate_sku: true } } });
      }
      return ok({ type: 'success', data: [], suggestions: [] });
    },
    post: (params, ok) => {
      if (String(params.url).includes('items/generate-sku')) {
        const body = JSON.parse(params.data);
        skuCalls.push(body);
        return ok({ type: 'success', data: { sku: 'GEN-0001', warnings: [] } });
      }
      return ok({ type: 'success', data: {} });
    },
    request: (params, ok) => ok({ batch_id: 'b', status: 'created', rows: [] }),
  };
  dom.window.PosnicPro = PosnicPro;
  new dom.window.Function('window', 'module',
    fs.readFileSync(path.join(ROOT, 'frontend/static/script/js/core/identifier-settings.js'), 'utf8'))(dom.window, undefined);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(ENGINE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(QUICK_MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  return { dom, $, PosnicPro, skuCalls };
}

/* ---------------------------------------------------------- intake boot */
function bootIntake(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PO_PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;
  const skuCalls = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: () => {},
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    purchaseorders: {},
    post: (params, ok) => {
      if (params.url.includes('generate-sku')) {
        const body = JSON.parse(params.data);
        skuCalls.push(body);
        return ok({ type: 'success', data: { sku: 'GEN-0001', warnings: [] } });
      }
      return ok({ type: 'success', data: {} });
    },
    get: (params, ok) => {
      if (String(params.url).includes('setup/item-types')) {
        return ok({ type: 'success', data: options.itemTypes || [] });
      }
      if (String(params.url).includes('internalIdentifierSettings')) {
        return ok({ type: 'success', data: { values: { enabled: true, generate_barcode: true, generate_sku: true } } });
      }
      return ok({ type: 'success', data: {} });
    },
  };
  dom.window.PosnicPro = PosnicPro;
  new dom.window.Function('window', 'module',
    fs.readFileSync(path.join(ROOT, 'frontend/static/script/js/core/identifier-settings.js'), 'utf8'))(dom.window, undefined);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(ENGINE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(INTAKE_MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  return { dom, $, PosnicPro, skuCalls };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ------------------------------------------------------- bulk grid layout */

test('bulk grid: the item type column leads the row, before the name - the intake layout', () => {
  const { dom, $, PosnicPro } = bootBulk({ itemTypes: TYPES });
  try {
    PosnicPro.bulkitems.showDataTablePage();
    const headCells = $('#bulk_table thead th').toArray().map((th) => $(th).text().trim());
    const typeAt = headCells.findIndex((h) => /item type/i.test(h));
    const nameAt = headCells.findIndex((h) => /item name/i.test(h));
    assert.ok(typeAt !== -1 && nameAt !== -1, 'both columns exist');
    assert.ok(typeAt < nameAt, 'type header leads the name header, exactly like purchase intake');

    const row = $('#bulk_rows tr').first();
    const cells = row.find('td').toArray();
    const typeCellAt = cells.findIndex((td) => $(td).find('select.bulk-type').length > 0);
    const nameCellAt = cells.findIndex((td) => $(td).find('input[data-col="name"]').length > 0);
    assert.ok(typeCellAt !== -1, 'row has a type cell');
    assert.ok(typeCellAt < nameCellAt, 'the type cell leads the name cell in the row');
    assert.strictEqual(typeCellAt, 1, 'only the row number precedes the type');
  } finally { dom.window.close(); }
});

test('bulk grid: paste still maps columns by field, not screen position', () => {
  const { dom, $, PosnicPro } = bootBulk({ itemTypes: TYPES });
  try {
    PosnicPro.bulkitems.showDataTablePage();
    const nameInput = $('#bulk_rows tr').first().find('input[data-col="name"]');
    const event = $.Event('paste');
    event.originalEvent = {
      preventDefault: () => {},
      clipboardData: { getData: () => 'Tata Salt 1kg\t28' },
    };
    /* A paste that starts in the NAME field must land in name and selling
       price even though the type column now leads the visible row - the
       type is chosen per row, never pasted. */
    nameInput.trigger(event);
    const row = $('#bulk_rows tr').first();
    assert.strictEqual(row.find('input[data-col="name"]').val(), 'Tata Salt 1kg');
    assert.strictEqual(row.find('input[data-col="selling_price"]').val(), '28');
    assert.strictEqual(row.find('select.bulk-type').val() || '', '', 'the paste never chooses a type');
  } finally { dom.window.close(); }
});

test('bulk grid: a typeless content row generates a SKU through the default scheme', async () => {
  const { dom, $, PosnicPro, skuCalls } = bootBulk({ itemTypes: TYPES });
  try {
    PosnicPro.bulkitems.showDataTablePage();
    $('#bulk_gen_sku').prop('checked', true).trigger('change');
    const row = $('#bulk_rows tr').first();
    const name = row.find('input[data-col="name"]');
    name.val('Plain Grocery').trigger('input');
    await sleep(600);
    assert.ok(skuCalls.length >= 1, 'the generator is asked even without a type');
    assert.strictEqual(skuCalls[0].item_type || '', '', 'the default scheme is asked, not a type');
    assert.strictEqual(row.find('input[data-col="sku"]').val(), 'GEN-0001');
  } finally { dom.window.close(); }
});

test('bulk grid: an untouched row never burns a sequence number', async () => {
  const { dom, $, PosnicPro, skuCalls } = bootBulk({ itemTypes: TYPES });
  try {
    PosnicPro.bulkitems.showDataTablePage();
    $('#bulk_gen_sku').prop('checked', true).trigger('change');
    await sleep(600);
    assert.strictEqual(skuCalls.length, 0, 'empty rows are not rows - nothing is generated for them');
  } finally { dom.window.close(); }
});

test('bulk grid: barcode consent is mirrored on blank-barcode content rows in either column mode', () => {
  const { dom, $, PosnicPro } = bootBulk({ itemTypes: TYPES });
  try {
    PosnicPro.bulkitems.showDataTablePage();
    const row = $('#bulk_rows tr').first();
    row.find('input[data-col="name"]').val('Mirror me').trigger('input');
    $('#bulk_gen_barcode').prop('checked', true).trigger('change');
    const status = row.find('.bulk-status');
    assert.match(status.text(), /barcode generated on save/i, 'collapsed mode shows what will happen');
    assert.strictEqual(status.attr('data-barcode-mirror'), '1');

    // Expanded mode: the same mirror contract, the columns make no difference.
    PosnicPro.bulkitems.toggleColumns();
    assert.match(row.find('.bulk-status').text(), /barcode generated on save/i);

    // Unticking withdraws the note.
    $('#bulk_gen_barcode').prop('checked', false).trigger('change');
    assert.strictEqual(row.find('.bulk-status').attr('data-barcode-mirror'), undefined);
    assert.ok(!/barcode generated on save/i.test(row.find('.bulk-status').text()));
  } finally { dom.window.close(); }
});

/* ------------------------------------------------------ intake form gate */

test('intake: the form save buttons are gated while the batch holds rows - one order, one door', async () => {
  const { dom, $, PosnicPro } = bootIntake({ itemTypes: TYPES });
  try {
    PosnicPro.purchaseIntake.toggle();
    assert.strictEqual($('#po_save_ordered').prop('disabled'), false, 'an empty batch never gates');
    const row = $('#po_intake_rows tr').first();
    row.find('input[data-col="quantity"]').val('5').trigger('input');
    assert.strictEqual($('#po_save_ordered').prop('disabled'), true, 'a batch with rows gates the shadow path');
    assert.strictEqual($('#po_save_draft').prop('disabled'), true);
    assert.match($('#po_intake_save_gate_note').text(), /intake rows are this order/i);

    PosnicPro.purchaseIntake.clearRows();
    assert.strictEqual($('#po_save_ordered').prop('disabled'), false, 'clearing the batch lifts the gate');
    assert.strictEqual($('#po_intake_save_gate_note').length, 0, 'the note leaves with the gate');
  } finally { dom.window.close(); }
});

test('intake: editing an existing order is never gated by batch rows', () => {
  const { dom, $, PosnicPro } = bootIntake({ itemTypes: TYPES });
  try {
    PosnicPro.purchaseIntake.toggle();
    const row = $('#po_intake_rows tr').first();
    row.find('input[data-col="quantity"]').val('5').trigger('input');
    assert.strictEqual($('#po_save_ordered').prop('disabled'), true);
    $('#po_form_id').val('po-existing');
    PosnicPro.purchaseIntake.updateFormGate();
    assert.strictEqual($('#po_save_ordered').prop('disabled'), false,
      'the edit form is a different promise - the batch never joins it');
  } finally { dom.window.close(); }
});

test('intake: a typeless supplier row generates through the default scheme', async () => {
  const { dom, $, PosnicPro, skuCalls } = bootIntake({ itemTypes: TYPES });
  try {
    PosnicPro.purchaseIntake.toggle();
    $('#po_intake_gen_sku').prop('checked', true).trigger('change');
    const row = $('#po_intake_rows tr').first();
    row.find('input[data-col="quantity"]').val('5').trigger('input');
    await sleep(600);
    assert.ok(skuCalls.length >= 1, 'the generator is asked for the typeless supplier row');
    assert.strictEqual(skuCalls[0].item_type || '', '', 'the default scheme is asked');
    assert.strictEqual(row.find('input[data-col="sku"]').val(), 'GEN-0001');
  } finally { dom.window.close(); }
});

/* ------------------------------------------------------ receiving layout */

test('receive stock: pricing inputs are compact and capped, never full-width stretches', () => {
  const html = fs.readFileSync(RECEIVING_PAGE, 'utf8');
  const dom = new JSDOM('<!doctype html><html><body>' + html + '</body></html>');
  try {
    const doc = dom.window.document;
    const margin = doc.getElementById('receiving_price_margin_pct');
    const mode = doc.getElementById('receiving_price_margin_mode');
    assert.ok(margin, 'margin input exists');
    assert.match(margin.getAttribute('style') || '', /max-width/, 'the percentage input is capped');
    assert.match(mode.getAttribute('style') || '', /max-width/, 'the mode select is capped');
    /* Below the md breakpoint the pair must share a row at half width rather
       than stacking as two full-width stretches. */
    const marginGroup = margin.closest('.form-group');
    const modeGroup = mode.closest('.form-group');
    assert.match(marginGroup.className, /col-6/, 'margin shares the narrow row');
    assert.match(modeGroup.className, /col-6/, 'mode shares the narrow row');
  } finally { dom.window.close(); }
});

test('PO receive: the margin field is compact, its label short, and the second row shares the grid', () => {
  const html = fs.readFileSync(PO_PAGE, 'utf8');
  const dom = new JSDOM('<!doctype html><html><body>' + html + '</body></html>');
  try {
    const doc = dom.window.document;
    const margin = doc.getElementById('po_receive_margin');
    assert.ok(margin, 'margin input exists');
    assert.match(margin.getAttribute('style') || '', /max-width/, 'the percentage input is capped');
    const group = margin.closest('.form-group');
    assert.match(group.className, /col-md-3/, 'the margin column aligns with the row above');
    const label = group.querySelector('label[for="po_receive_margin"]');
    const text = (label.textContent || '').replace(/\s+/g, ' ').trim();
    assert.ok(text.length < 30, 'the label is short - the explanation moved to the tooltip, got: ' + text);
    assert.match(label.getAttribute('title') || '', /suggests selling prices/i, 'the tooltip carries the explanation');

    /* Row two of the receive header shares row one's columns: 6 + 3 + 3
       over the four 3-wide columns above it. */
    const note = doc.getElementById('po_receive_note').closest('.form-group');
    const excl = doc.getElementById('po_receive_excl').closest('.form-group');
    assert.match(note.className, /col-md-6/);
    assert.match(excl.className, /col-md-3/);
  } finally { dom.window.close(); }
});
