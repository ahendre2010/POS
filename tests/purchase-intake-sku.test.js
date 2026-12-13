const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * The scheme-driven SKU column of the purchase intake grid, driven in a real
 * DOM exactly like tests/purchase-intake.test.js: the shipped panel markup,
 * the shipped module, only the network stubbed. What is checked is the
 * contract of retail-onboarding design section 3 - types from the seeded
 * catalog, attribute inputs per variant field, live debounced generation
 * with batch consent, editable results, warnings instead of blocks, and a
 * typed SKU that is never overwritten.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/purchaseOrders.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/purchase_intake.js');

const TYPES = [
  { _id: 'type-shirt', name: 'Shirt', code: 'SHT', variant_fields: ['size', 'colour'], sizes: ['38', '40', '42'] },
  { _id: 'type-rice', name: 'Rice', code: 'RIC', variant_fields: [], sizes: [] },
];

function boot(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;

  const posts = [];
  const gets = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: () => {},
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    purchaseorders: {},
    post: (params, ok, fail) => {
      const body = JSON.parse(params.data);
      posts.push({ url: params.url, body });
      if (params.url.includes('generate-sku')) {
        if (options.generateError) return ok({ type: 'error', message: 'no-scheme', data: null });
        return ok({
          type: 'success',
          data: { sku: options.generatedSku || 'SHT-NV-40-001', warnings: options.generateWarnings || [] },
        });
      }
      return ok({ type: 'success', data: {} });
    },
    get: (params, ok) => {
      gets.push(params.url);
      if (params.url === 'setup/item-types') return ok({ type: 'success', data: TYPES });
      if (params.url === 'variants') {
        return ok({ type: 'success', data: [{ name: 'Colour', fields: [{ name: 'Black' }, { name: 'Navy' }] }] });
      }
      return ok({ type: 'success', data: {} });
    },
  };

  dom.window.PosnicPro = PosnicPro;
  /* The generation consent stack: the branch setting exists and is on, so
     the batch checkbox is the only remaining decision. */
  dom.window.PosnicIdentifierSettings = {
    cached: () => ({ enabled: true, generate_barcode: true, generate_sku: true }),
    refresh: (cb) => cb({ enabled: true, generate_barcode: true, generate_sku: true }),
  };

  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);

  return { dom, $, PosnicPro, posts, gets };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openPanel({ $, dom }) {
  $('#po_intake_panel').show();
  dom.window.PosnicPro.purchaseIntake.loadItemTypes();
  dom.window.PosnicPro.purchaseIntake.clearRows();
}

function firstRow($) {
  return $('#po_intake_rows tr').first();
}

test('rows carry an item-type select backed by the seeded types', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    const select = firstRow($).find('select[data-col="item_type"]');
    assert.ok(select.length, 'select exists in the row');
    const labels = select.find('option').map((i, el) => $(el).text()).get();
    assert.ok(labels.includes('Shirt'), 'seeded type offered');
    assert.ok(labels.includes('Rice'));
  } finally { dom.window.close(); }
});

test('the item type header is the last grid column, after tax', () => {
  const { dom, $ } = boot();
  try {
    const headers = $('#po_intake_grid thead th').map((i, el) => $(el).text().trim()).get();
    assert.equal(headers[headers.length - 2], 'Item type', 'type column is last before the remove cell');
    assert.equal(headers[headers.length - 3], 'Tax', 'paste column order is undisturbed');
  } finally { dom.window.close(); }
});

test('selecting a type reveals the attribute inputs its variant fields ask for', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    assert.equal(row.find('.po-intake-attr').length, 0, 'no attributes before a type is chosen');
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    const attrs = row.find('.po-intake-attr').map((i, el) => $(el).attr('data-attr')).get();
    assert.deepEqual(attrs.sort(), ['colour', 'size']);
    /* Size typeaheads from the type's own master values; free entry is the
       same input, the datalist only suggests. */
    const sizeInput = row.find('.po-intake-attr[data-attr="size"]');
    const list = row.find('datalist#' + sizeInput.attr('list'));
    assert.ok(list.find('option[value="42"]').length, '42 suggested');
  } finally { dom.window.close(); }
});

test('a type without variant fields reveals no attribute inputs', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-rice').trigger('change');
    assert.equal(row.find('.po-intake-attr').length, 0);
  } finally { dom.window.close(); }
});

test('with batch consent and required attributes filled, generation is called and fills the blank SKU', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500); // the debounce is deliberate - a typist is not outrun
    const calls = posts.filter((p) => p.url.includes('generate-sku'));
    assert.equal(calls.length, 1, 'one debounced generation call');
    assert.equal(calls[0].body.item_type, 'type-shirt');
    assert.deepEqual(calls[0].body.attributes, { size: '40', colour: 'Navy' });
    const sku = row.find('input[data-col="sku"]');
    assert.equal(sku.val(), 'SHT-NV-40-001');
    assert.equal(sku.attr('data-generated'), '1', 'the fill is marked as generated, not typed');
  } finally { dom.window.close(); }
});

test('generation is never asked without the per-batch consent', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(posts.filter((p) => p.url.includes('generate-sku')).length, 0);
  } finally { dom.window.close(); }
});

test('generation is never asked while required attributes are missing', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    await wait(500);
    assert.equal(posts.filter((p) => p.url.includes('generate-sku')).length, 0, 'colour still blank');
  } finally { dom.window.close(); }
});

test('a typed SKU is never overwritten by generation', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('input[data-col="sku"]').val('MY-OWN-1').trigger('input');
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(posts.filter((p) => p.url.includes('generate-sku')).length, 0, 'no call is even made');
    assert.equal(row.find('input[data-col="sku"]').val(), 'MY-OWN-1');
  } finally { dom.window.close(); }
});

test('a generated SKU the operator then edits is never overwritten again', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(row.find('input[data-col="sku"]').val(), 'SHT-NV-40-001');
    /* The operator corrects the suggestion; further attribute edits must
       not replace their correction. */
    row.find('input[data-col="sku"]').val('SHT-NV-40-001-X').trigger('input');
    posts.length = 0;
    row.find('.po-intake-attr[data-attr="colour"]').val('Black').trigger('input');
    await wait(500);
    assert.equal(row.find('input[data-col="sku"]').val(), 'SHT-NV-40-001-X');
    assert.equal(posts.filter((p) => p.url.includes('generate-sku')).length, 0);
  } finally { dom.window.close(); }
});

test('a generation failure is a row warning and never blocks the typed path', async () => {
  const { dom, $ } = boot({ generateError: true });
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    const warning = row.find('.po-intake-row-warning');
    assert.ok(warning.is(':visible') || warning.text().length > 0, 'warning shown on the row');
    assert.equal(row.find('input[data-col="sku"]').val(), '', 'nothing fabricated');
    /* The row still commits through the ordinary typed path. */
    row.find('input[data-col="sku"]').val('TYPED-9').trigger('input');
    assert.equal(row.find('input[data-col="sku"]').val(), 'TYPED-9');
  } finally { dom.window.close(); }
});

test('collected rows carry the resolved SKU and the type exactly as reviewed', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    row.find('input[data-col="name"]').val('Shirt Navy 40');
    row.find('input[data-col="sku"]').val('SHT-NV-40-001');
    row.find('input[data-col="quantity"]').val('12');
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    const rows = dom.window.PosnicPro.purchaseIntake.collectRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sku, 'SHT-NV-40-001');
    assert.equal(rows[0].item_type, 'type-shirt');
  } finally { dom.window.close(); }
});

test('a row with only a type chosen is not a supplier line', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    firstRow($).find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    assert.equal(dom.window.PosnicPro.purchaseIntake.collectRows().length, 0);
  } finally { dom.window.close(); }
});
