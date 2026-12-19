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
const ENGINE = path.join(ROOT, 'frontend/static/script/js/modules/js/intake_type_engine.js');

const TYPES = [
  { _id: 'type-shirt', name: 'Shirt', code: 'SHT', variant_fields: ['size', 'colour'], sizes: ['38', '40', '42'], sku_scheme: '{type}-{colour}-{size}-{seq:4}' },
  { _id: 'type-rice', name: 'Rice', code: 'RIC', variant_fields: [], sizes: [] },
  { _id: 'type-bra', name: 'Bra', code: 'BRA', variant_fields: [], sizes: [], sku_scheme: '{type}-{brand}-{seq:3}' },
];

function boot(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;

  const posts = [];
  const gets = [];
  const pendingGenerate = [];
  const PosnicPro = {
    local: { get: (key) => key === 'general_settings' ? JSON.stringify(options.settings || {}) : null },
    alert: () => {},
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    purchaseorders: {},
    post: (params, ok, fail) => {
      const body = JSON.parse(params.data);
      posts.push({ url: params.url, body });
      if (params.url.includes('generate-sku')) {
        if (options.generateError) return ok({ type: 'error', message: 'no-scheme', data: null });
        if (options.deferGenerate) {
          pendingGenerate.push({
            body,
            respond: (sku) => ok({ type: 'success', data: { sku, warnings: [], receipt: 'signed-receipt' } }),
          });
          return undefined;
        }
        return ok({
          type: 'success',
          data: { sku: options.generateSku ? options.generateSku(body) : (options.generatedSku || 'SHT-NV-40-001'), warnings: options.generateWarnings || [], receipt: 'signed-receipt' },
        });
      }
      if (params.url.includes('intake/preview')) {
        return ok({
          type: 'success',
          data: {
            batch_id: body.batch_id,
            review_token: 'token-sku-' + posts.length,
            supplier: { status: 'existing', id: 'sup1', name: 'ABC Traders' },
            rows: body.rows.map((row) => ({
              row_key: row.row_key, status: 'create-item',
              match: { strategy: null, item_id: null, item_name: '', ambiguous: false },
              normalized: row, errors: [], warnings: [],
            })),
            counts: { create: body.rows.length, existing: 0, errors: 0, warnings: 0 },
          },
        });
      }
      if (params.url.includes('intake/commit')) {
        return ok({
          type: 'success',
          data: {
            ok: true, batch_id: body.batch_id,
            purchase_order: { id: 'po-1', po_id: 'PO-000042' },
            receiving: null, receive_now: false, receive_now_status: 'not-requested',
            rows: body.rows.map((row, index) => ({ row_key: row.row_key, status: 'created', item_id: 'item-' + (index + 1), barcode_id: row.barcode })),
          },
        });
      }
      return ok({ type: 'success', data: {} });
    },
    get: (params, ok) => {
      gets.push(params.url);
      if (params.url === 'setup/item-types') return ok({ type: 'success', data: TYPES });
      if (params.url === 'variants') {
        return ok({ type: 'success', data: { list: options.variants || [
          { name: 'Colour', fields: [{ name: 'Black' }, { name: 'Navy' }] },
          { name: 'Brand', fields: [{ name: 'Jockey' }, { name: 'Amante' }] },
          { name: 'Size', fields: [{ name: '32-C' }, { name: '34-B' }] },
        ] } });
      }
      if (params.url === 'items') {
        const list = options.items || [];
        return ok({ type: 'success', data: { list, total: list.length, total_pages: 1, current_page: 1 } });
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
    fs.readFileSync(ENGINE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);

  return { dom, $, PosnicPro, posts, gets, pendingGenerate };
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

test('paste markup keeps item type last while quick mode brings it beside the row number', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    const shippedHeaders = $('#po_intake_grid thead th').map((i, el) => $(el).text().trim()).get();
    assert.equal(shippedHeaders[shippedHeaders.length - 2], 'Item type', 'the static spreadsheet contract is unchanged');
    assert.equal(shippedHeaders[shippedHeaders.length - 3], 'Tax', 'paste column order is undisturbed');
    openPanel({ $, dom });
    let headers = $('#po_intake_grid thead th').map((i, el) => $(el).text().trim()).get();
    assert.equal(headers[1], 'Item type', 'quick mode asks type immediately after the physical row number');
    PosnicPro.purchaseIntake.setMode('paste');
    headers = $('#po_intake_grid thead th').map((i, el) => $(el).text().trim()).get();
    assert.equal(headers[headers.length - 2], 'Item type', 'paste mode restores the spreadsheet layout exactly');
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

test('a late response for superseded generation inputs is ignored', async () => {
  const { dom, $, pendingGenerate } = boot({ deferGenerate: true });
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(pendingGenerate.length, 1);
    assert.equal(pendingGenerate[0].body.attributes.colour, 'Navy');

    row.find('.po-intake-attr[data-attr="colour"]').val('Black').trigger('input');
    await wait(500);
    assert.equal(pendingGenerate.length, 2);
    assert.equal(pendingGenerate[1].body.attributes.colour, 'Black');

    pendingGenerate[0].respond('STALE-NAVY-SKU');
    assert.equal(row.find('input[data-col="sku"]').val(), '', 'the superseded answer never lands');
    pendingGenerate[1].respond('FRESH-BLACK-SKU');
    assert.equal(row.find('input[data-col="sku"]').val(), 'FRESH-BLACK-SKU');
    assert.equal(row.find('input[data-col="sku"]').attr('data-sku-receipt'), 'signed-receipt');
  } finally { dom.window.close(); }
});

test('unticking consent withdraws permission before a late generated response lands', async () => {
  const { dom, $, pendingGenerate } = boot({ deferGenerate: true });
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(pendingGenerate.length, 1);

    $('#po_intake_gen_sku').prop('checked', false).trigger('change');
    pendingGenerate[0].respond('LATE-SKU');
    assert.equal(row.find('input[data-col="sku"]').val(), '', 'consent withdrawal wins over the late answer');
  } finally { dom.window.close(); }
});

test('generation is never asked after the operator unticks per-batch consent', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', false).trigger('change');
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(posts.filter((p) => p.url.includes('generate-sku')).length, 0);
  } finally { dom.window.close(); }
});

test('ticking consent resolves waiting rows and unticking withdraws only unedited generated SKUs', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', false).trigger('change');
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    row.find('.po-intake-attr[data-attr="size"]').val('40').trigger('input');
    row.find('.po-intake-attr[data-attr="colour"]').val('Navy').trigger('input');
    await wait(500);
    assert.equal(posts.filter((p) => p.url.includes('generate-sku')).length, 0);
    $('#po_intake_gen_sku').prop('checked', true).trigger('change');
    await wait(500);
    assert.equal(row.find('input[data-col="sku"]').val(), 'SHT-NV-40-001', 'existing typed rows generate when consent arrives');
    $('#po_intake_gen_sku').prop('checked', false).trigger('change');
    assert.equal(row.find('input[data-col="sku"]').val(), '', 'an unedited generated SKU is withdrawn with consent');
    $('#po_intake_gen_sku').prop('checked', true).trigger('change');
    await wait(500);
    row.find('input[data-col="sku"]').val('OWNED').trigger('input');
    $('#po_intake_gen_sku').prop('checked', false).trigger('change');
    assert.equal(row.find('input[data-col="sku"]').val(), 'OWNED', 'a hand-edited SKU is never cleared');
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

test('an unedited generated SKU carries its receipt into review, while editing drops it', async () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    row.find('.po-intake-attr[data-attr="brand"]').val('Amante').trigger('input');
    await wait(500);
    assert.equal(row.find('input[data-col="sku"]').val(), 'SHT-NV-40-001');
    row.find('input[data-col="quantity"]').val('2').trigger('input');
    row.find('input[data-col="selling_price"]').val('499').trigger('input');
    let rows = dom.window.PosnicPro.purchaseIntake.collectRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sku_generation_receipt, 'signed-receipt');

    row.find('input[data-col="sku"]').val('OPERATOR-EDIT').trigger('input');
    rows = dom.window.PosnicPro.purchaseIntake.collectRows();
    assert.equal(rows[0].sku_generation_receipt, '');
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


test('a generated fallback SKU alone still does not make a bare type a supplier line', async () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-rice').trigger('change');
    await wait(500);
    assert.ok(row.find('input[data-col="sku"]').val(), 'the scheme did generate');
    assert.equal(dom.window.PosnicPro.purchaseIntake.collectRows().length, 0,
      'but generation itself is not a counted physical row');
  } finally { dom.window.close(); }
});

test('a scheme {brand} segment asks for brand with master typeahead and generates with it', async () => {
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    const brand = row.find('.po-intake-attr[data-attr="brand"]');
    assert.equal(brand.length, 1, 'the scheme segment becomes an input even without a variant field');
    const list = row.find('datalist#' + brand.attr('list'));
    assert.ok(list.find('option[value="Amante"]').length, 'the Brand master feeds typeahead when it exists');
    brand.val('Amante').trigger('input');
    await wait(500);
    const calls = posts.filter((p) => p.url.includes('generate-sku'));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.attributes, { brand: 'Amante' });
  } finally { dom.window.close(); }
});

test('Enter walks a scheme-driven brand attribute before name quantity and cost', () => {
  const { dom, $ } = boot();
  const enter = (el) => {
    const event = $.Event('keydown');
    event.key = 'Enter';
    el.trigger(event);
  };
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    const select = row.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    enter(select);
    assert.equal(dom.window.document.activeElement.getAttribute('data-attr'), 'brand');
    enter($(dom.window.document.activeElement));
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'name');
    enter($(dom.window.document.activeElement));
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'quantity');
    enter($(dom.window.document.activeElement));
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'cost_price');
  } finally { dom.window.close(); }
});

test('generation waits only for attributes the scheme itself encodes', async () => {
  TYPES.push({ _id: 'type-scarf', name: 'Scarf', code: 'SCF', variant_fields: ['size'], sizes: [], sku_scheme: '{type}-{brand}-{seq:3}' });
  const { dom, $, posts } = boot();
  try {
    openPanel({ $, dom });
    $('#po_intake_gen_sku').prop('checked', true);
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-scarf').trigger('change');
    row.find('.po-intake-attr[data-attr="brand"]').val('SilkCo').trigger('input');
    await wait(430);
    const generation = posts.find((post) => post.url.includes('generate-sku'));
    assert.ok(generation, 'size is a naming input here, not a gate on a scheme that never uses it');
    assert.deepEqual(generation.body.attributes, { brand: 'SilkCo' });
  } finally {
    TYPES.pop();
    dom.window.close();
  }
});

test('typed rapid rows suggest a name from type attributes, never imposing it', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    /* A bare type is not yet a supplier line and therefore not yet a name. */
    assert.equal(row.find('input[data-col="name"]').val(), '');
    row.find('.po-intake-attr[data-attr="brand"]').val('Amante').trigger('input');
    assert.equal(row.find('input[data-col="name"]').val(), 'Bra Amante');
    /* The operator's own name is never overwritten by later attribute edits. */
    row.find('input[data-col="name"]').val('Amante 34B').trigger('input');
    row.find('.po-intake-attr[data-attr="brand"]').val('AmanteLux').trigger('input');
    assert.equal(row.find('input[data-col="name"]').val(), 'Amante 34B');
  } finally { dom.window.close(); }
});

test('batch consent defaults to ticked when identifiers are enabled, and a manual untick survives refresh', () => {
  const { dom, $ } = boot();
  try {
    openPanel({ $, dom });
    dom.window.PosnicPro.purchaseIntake.refreshGeneration();
    /* The policy is the consent: a fresh batch in a shop with internal
       identifiers on starts with both boxes ticked, visibly, so intake
       never silently falls back to the integer itemid. */
    assert.equal($('#po_intake_gen_sku').is(':checked'), true, 'sku generation defaults on');
    assert.equal($('#po_intake_gen_barcode').is(':checked'), true, 'barcode generation defaults on');
    assert.equal($('#po_intake_generate_box').is(':visible') || $('#po_intake_generate_box').css('display') !== 'none', true);

    /* A deliberate untick is the operator's own per-batch decision and a
       settings refresh must never silently re-tick it. */
    $('#po_intake_gen_sku').prop('checked', false).trigger('change');
    dom.window.PosnicPro.purchaseIntake.refreshGeneration();
    assert.equal($('#po_intake_gen_sku').is(':checked'), false, 'a manual untick is respected across refresh');
    assert.equal($('#po_intake_gen_barcode').is(':checked'), true, 'the unticked box is the only one affected');
  } finally { dom.window.close(); }
});

test('consent boxes stay off and hidden when the identifier policy is off', () => {
  const { dom, $ } = boot();
  try {
    dom.window.PosnicIdentifierSettings = {
      cached: () => ({ enabled: false, generate_barcode: false, generate_sku: false }),
      refresh: (cb) => cb({ enabled: false, generate_barcode: false, generate_sku: false }),
    };
    openPanel({ $, dom });
    dom.window.PosnicPro.purchaseIntake.refreshGeneration();
    assert.equal($('#po_intake_gen_sku').is(':checked'), false, 'no policy, no consent');
    assert.equal($('#po_intake_gen_barcode').is(':checked'), false);
    assert.equal($('#po_intake_generate_box').css('display'), 'none', 'the boxes do not even show');
  } finally { dom.window.close(); }
});


test('PI-014: brand and size datalists combine masters and branch item values, deduplicated, while free text stays valid', () => {
  const { dom, $ } = boot({
    items: [
      { brand: 'Nike', attributes: { size: '32-C' } },
      { brand: 'nike', attributes: { size: '32-c' } },
      { brand: 'Adidas', variant_axis: 'size', variant_value: '34-D' },
    ],
  });
  try {
    openPanel({ $, dom });
    const row = firstRow($);
    row.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    const brandInput = row.find('.po-intake-attr[data-attr="brand"]');
    assert.equal(brandInput.prop('tagName'), 'INPUT', 'brand remains free-text input, never a forced select');
    const brandValues = row.find('datalist#' + brandInput.attr('list') + ' option').map((i, el) => $(el).attr('value')).get();
    assert.ok(brandValues.includes('Jockey'), 'brand variant master is included');
    assert.ok(brandValues.includes('Nike'), 'existing item brand is included');
    assert.ok(brandValues.includes('Adidas'), 'other existing item brand is included');
    assert.equal(brandValues.filter((v) => v.toLowerCase() === 'nike').length, 1, 'item brands deduplicate case-insensitively');

    row.find('select[data-col="item_type"]').val('type-shirt').trigger('change');
    const sizeInput = row.find('.po-intake-attr[data-attr="size"]');
    const sizeValues = row.find('datalist#' + sizeInput.attr('list') + ' option').map((i, el) => $(el).attr('value')).get();
    assert.ok(sizeValues.includes('38'), 'item-type seeded size is included');
    assert.ok(sizeValues.includes('32-C'), 'Size variant master value is included');
    assert.ok(sizeValues.includes('34-D'), 'variant-family size used on an item is included');
    assert.equal(sizeValues.filter((v) => v.toLowerCase() === '32-c').length, 1, 'sizes deduplicate case-insensitively');

    sizeInput.val('31-custom').trigger('input');
    assert.equal(sizeInput.val(), '31-custom', 'a new size not in suggestions remains accepted');
  } finally { dom.window.close(); }
});

test('PI-017: a typed-but-uncommitted brand never enters the suggestions, fragments least of all', () => {
  const { dom, $ } = boot({ items: [] });
  try {
    openPanel({ $, dom });
    const first = firstRow($);
    first.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    /* The defect path exactly: a keystroke fragment is typed and the cell
       blurs - Enter-navigation does this mid-typing - and the blur change
       used to harvest the fragment into every later row's datalist. */
    first.find('.po-intake-attr[data-attr="brand"]').val('P').trigger('change');
    first.find('.po-intake-attr[data-attr="size"]') &&
      first.find('input[data-col="name"]').val('x').trigger('change');

    const second = $('#po_intake_rows tr').eq(1);
    second.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    const input = second.find('.po-intake-attr[data-attr="brand"]');
    const values = second.find('datalist#' + input.attr('list') + ' option').map((i, el) => $(el).attr('value')).get();
    assert.ok(!values.includes('P'), 'the keystroke fragment is never a suggestion');
    /* Even a full typed value is transient until it commits: it must not
       leak into other rows mid-batch either (PI-017 narrows PI-014). */
    first.find('.po-intake-attr[data-attr="brand"]').val('Session Brand').trigger('change');
    const third = $('#po_intake_rows tr').eq(2);
    third.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    const thirdInput = third.find('.po-intake-attr[data-attr="brand"]');
    const thirdValues = third.find('datalist#' + thirdInput.attr('list') + ' option').map((i, el) => $(el).attr('value')).get();
    assert.ok(!thirdValues.includes('Session Brand'), 'uncommitted typed input is not harvested either');
  } finally { dom.window.close(); }
});

test('PI-017: brand and size values of a committed batch join the session suggestions', () => {
  const { dom, $ } = boot({ items: [] });
  try {
    openPanel({ $, dom });
    const first = firstRow($);
    first.find('select[data-col="item_type"]').val('type-bra').trigger('change');
    first.find('.po-intake-attr[data-attr="brand"]').val('Committed Brand').trigger('input');
    first.find('input[data-col="name"]').val('Bra Committed Brand 34C');
    first.find('input[data-col="quantity"]').val('3');
    first.find('input[data-col="cost_price"]').val('100');
    const engine = dom.window.PosnicPro.intakeTypeEngine;
    assert.ok(!engine.catalogSuggestions().brand.includes('Committed Brand'), 'still transient before commit');
    dom.window.PosnicPro.purchaseIntake.review();
    dom.window.PosnicPro.purchaseIntake.commit();
    assert.ok(engine.catalogSuggestions().brand.includes('Committed Brand'),
      'a committed row brand is a committed item value and may be suggested');
  } finally { dom.window.close(); }
});

test('PI-016: multi-colour entry expands per-colour quantities into ordinary rows with shared details and distinct generated SKUs', async () => {
  let sequence = 0;
  const { dom, $, PosnicPro, posts } = boot({
    generateSku: (body) => {
      sequence += 1;
      return 'SHT-' + (body.attributes.colour || '').toUpperCase().replace(/[OI]/g, '').slice(0, 4) + '-40-' + String(sequence).padStart(4, '0');
    },
  });
  try {
    openPanel({ $, dom });
    PosnicPro.purchaseIntake.applyGenerationSetting({ enabled: true, generate_barcode: false, generate_sku: true });
    $('#po_intake_gen_sku').prop('checked', true);
    PosnicPro.purchaseIntake.toggleMultiColour(true);
    assert.notEqual($('#po_intake_multicolour')[0].style.display, 'none', 'compact inline multi-colour drawer opens');

    $('#po_mc_type').val('type-shirt').trigger('change');
    assert.equal($('#po_mc_attrs .po-mc-attr[data-attr="colour"]').length, 0, 'colour is per line, not a shared base attribute');
    $('#po_mc_attrs .po-mc-attr[data-attr="size"]').val('40');
    $('#po_mc_cost').val('100');
    $('#po_mc_selling').val('150');
    $('#po_mc_mrp').val('180');
    $('#po_mc_category').val('Clothing');
    $('#po_mc_unit').val('piece');
    $('#po_mc_tax').val('GST 5%');
    const lines = $('#po_mc_rows tr');
    lines.eq(0).find('[data-mc="colour"]').val('Black');
    lines.eq(0).find('[data-mc="quantity"]').val('4').trigger('input');
    lines.eq(1).find('[data-mc="colour"]').val('White');
    lines.eq(1).find('[data-mc="quantity"]').val('3').trigger('input');
    lines.eq(2).find('[data-mc="colour"]').val('Navy');
    lines.eq(2).find('[data-mc="quantity"]').val('3').trigger('input');
    assert.match($('#po_mc_total').text(), /Total: 10/);

    PosnicPro.purchaseIntake.expandMultiColour();
    assert.equal($('#po_mc_error').text(), '');
    const rows = PosnicPro.purchaseIntake.collectRows();
    assert.equal(rows.length, 3, 'one normal reviewable intake row per colour');
    assert.deepEqual(rows.map((r) => [r.attributes.colour, r.quantity]), [['Black', 4], ['White', 3], ['Navy', 3]]);
    assert.equal(new Set(rows.map((r) => r.row_key)).size, 3, 'each expanded row has its own stable row key');
    rows.forEach((row) => {
      assert.equal(row.cost_price, 100);
      assert.equal(row.selling_price, 150);
      assert.equal(row.mrp_price, 180);
      assert.equal(row.category, 'Clothing');
      assert.equal(row.unit, 'piece');
      assert.equal(row.tax, 'GST 5%');
      assert.equal(row.attributes.size, '40');
      assert.ok(row.name.indexOf(row.attributes.colour) !== -1, 'suggested name says the colour');
    });
    assert.equal($('#po_intake_multicolour')[0].style.display, 'none', 'the drawer closes after expansion');

    await wait(460);
    const generateCalls = posts.filter((p) => p.url.indexOf('generate-sku') !== -1);
    assert.equal(generateCalls.length, 3, 'each row asks for its own SKU suggestion when consent is on');
    const skus = $('#po_intake_rows tr').slice(0, 3).map((i, tr) => $(tr).find('input[data-col="sku"]').val()).get();
    assert.equal(new Set(skus).size, 3, 'expanded rows receive distinct SKU suggestions');
  } finally { dom.window.close(); }
});

test('PI-016: blank colour, zero quantity, duplicate colour, and unrealistic quantity are rejected before expansion', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    openPanel({ $, dom });
    PosnicPro.purchaseIntake.toggleMultiColour(true);
    $('#po_mc_type').val('type-shirt').trigger('change');
    $('#po_mc_selling').val('150');
    const lines = $('#po_mc_rows tr');
    lines.eq(0).find('[data-mc="quantity"]').val('2'); // blank colour
    lines.eq(1).find('[data-mc="colour"]').val('Black');
    lines.eq(1).find('[data-mc="quantity"]').val('0');
    lines.eq(2).find('[data-mc="colour"]').val('Black');
    lines.eq(2).find('[data-mc="quantity"]').val('10000001');
    PosnicPro.purchaseIntake.expandMultiColour();
    const error = $('#po_mc_error').text();
    assert.match(error, /needs a colour/);
    assert.match(error, /quantity above zero/);
    assert.match(error, /unrealistic quantity/);
    assert.equal(PosnicPro.purchaseIntake.collectRows().length, 0, 'no partial expansion reaches the intake grid');
  } finally { dom.window.close(); }
});

test('PI-014/SKU regression: a blank brand drops the brand segment instead of leaving doubled separators', () => {
  const { render } = require('../api/src/services/sku-template');
  assert.equal(
    render('{type}-{brand}-{size}-{seq:3}', { typeCode: 'SHT', attributes: { brand: '', size: '40' }, seq: 7 }),
    'SHT-40-007'
  );
});
