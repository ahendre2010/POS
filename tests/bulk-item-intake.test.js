const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * The bulk intake grid against the documented batch contract
 * (docs/research/inventory-onboarding-design.md).
 *
 * The server half of the contract is built in another branch; here the
 * server is a mock that answers exactly what the contract describes, so the
 * grid's half - payload shape, all-or-nothing validation, row-level review,
 * idempotent retry and generation opt-in - is pinned down before the two
 * meet. End-to-end verification against the real endpoint belongs to the
 * integration branch.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/quick_items.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/quick_items.js');
const ENGINE = path.join(ROOT, 'frontend/static/script/js/modules/js/intake_type_engine.js');

function boot(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>');
  const $ = require('jquery')(dom.window);

  const batches = [];
  const legacyPosts = [];
  const local = Object.assign({}, options.local || {});

  const PosnicPro = {
    local: {
      get: (key) => (key in local ? local[key] : null),
      set: (key, value) => { local[key] = typeof value === 'string' ? value : JSON.stringify(value); },
    },
    alert: () => {},
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    get: (params, ok) => {
      const url = String(params.url);
      if (url.includes('categories')) {
        return ok({ suggestions: [{ id: 'cat1', name: 'Grocery' }] });
      }
      if (url.includes('getUnitAjaxList')) {
        return ok({ suggestions: [{ unit_id: 'u1', unit_name: 'Kilogram', unit_value: 'kg' }] });
      }
      if (url.includes('getTaxAll')) {
        return ok({ data: [{ tax_id: 't1', tax_name: 'GST 5%', tax_value: 5 }] });
      }
      if (url.includes('setup/item-types')) {
        return ok({ type: 'success', data: options.itemTypes || [] });
      }
      if (url.includes('internalIdentifierSettings')) {
        if (options.identifierSettings) {
          return ok({ type: 'success', data: { values: options.identifierSettings } });
        }
        return ok({ type: 'success', data: { values: { enabled: false, generate_barcode: false, generate_sku: false } } });
      }
      return ok({ type: 'success', data: [] });
    },
    post: (params, ok, fail) => {
      if (String(params.url).includes('items/generate-sku')) {
        const body = JSON.parse(params.data);
        const attrs = body.attributes || {};
        const sku = options.skuGenerator
          ? options.skuGenerator(body, attrs)
          : 'BRA-' + (attrs.size || '00') + '-0001';
        const answer = () => ok({ type: 'success', data: { sku, warnings: [] } });
        if (options.skuDelay) return setTimeout(answer, options.skuDelay);
        return answer();
      }
      return ok({ type: 'success', data: {} });
    },
    request: (params, ok, fail) => {
      const body = JSON.parse(params.data);
      if (String(params.url).includes('intake-batches')) {
        batches.push(body);
        if (options.batchHandler) return options.batchHandler(body, ok, fail);
        return ok({
          batch_id: body.batch_id,
          status: 'created',
          rows: body.rows.map((r) => ({
            row_key: r.row_key, status: 'created', item_id: 'id-' + r.row_key, errors: [], warnings: [],
          })),
        });
      }
      legacyPosts.push(body);
      return ok({ type: 'success', data: { id: 'legacy' + legacyPosts.length } });
    },
  };

  dom.window.PosnicPro = PosnicPro;
  /* The REAL settings helper, not a reimplementation: the grids read it
     through window.PosnicIdentifierSettings in production, so the tests
     drive the same code path. */
  new dom.window.Function('window', 'module',
    fs.readFileSync(path.join(ROOT, 'frontend/static/script/js/core/identifier-settings.js'), 'utf8')
  )(dom.window, undefined);

  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(ENGINE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);

  return { dom, $, PosnicPro, batches, legacyPosts };
}

function fillRow($, index, fields) {
  const $tr = $('#bulk_rows tr').eq(index);
  Object.keys(fields).forEach((col) => {
    $tr.find('[data-col="' + col + '"]').val(fields[col]);
  });
}

function showGrid(PosnicPro) {
  PosnicPro.bulkitems.showDataTablePage();
}

test('the batch payload follows the intake contract row shape', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  fillRow($, 0, {
    name: 'Tata Salt 1kg', selling_price: '28', company_price: '24', barcode: '8901234567890',
    category: 'Grocery', sku: '91123456', unit: 'piece', tax: 'GST 5%', mrp_price: '30', supplier: 'ABC Traders',
  });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 1);
  const batch = batches[0];
  assert.match(batch.batch_id, /^[a-zA-Z0-9:_-]{8,100}$/, 'batch_id must be URL-safe text');
  assert.strictEqual(batch.rows.length, 1);
  const row = batch.rows[0];
  assert.strictEqual(row.row_key, 'r1');
  assert.strictEqual(row.name, 'Tata Salt 1kg');
  assert.strictEqual(row.sku, '91123456');
  assert.strictEqual(row.barcode, '8901234567890');
  assert.deepStrictEqual(row.alternate_barcodes, []);
  assert.strictEqual(row.selling_price, 28);
  assert.strictEqual(row.cost_price, 24);
  assert.strictEqual(row.mrp_price, 30);
  assert.strictEqual(row.category, 'Grocery');
  assert.strictEqual(row.unit, 'piece');
  assert.strictEqual(row.tax, 'GST 5%');
  assert.strictEqual(row.supplier, 'ABC Traders');
  // No stock quantity ever travels in a catalogue intake batch: stock is
  // counted once, through receiving.
  assert.strictEqual('quantity' in row, false);
  assert.strictEqual('available_quantity' in row, false);
  // Generation is never asked for unless the setting and the operator both
  // opt in.
  assert.deepStrictEqual(row.generate, { sku: false, barcode: false });
});

test('a row with content but no name stops the whole batch before anything is written', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Good one', selling_price: '10' });
  fillRow($, 1, { selling_price: '20' }); // content, no name

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 0, 'nothing may be written while any row is invalid');
  const status = $('#bulk_rows tr').eq(1).find('.bulk-status');
  assert.match(status.text(), /name/);
  assert.match(status.attr('title') || '', /row 2/, 'the error must identify the row');
  // The valid row is not punished with a false "saved" either.
  assert.strictEqual($('#bulk_rows tr').eq(0).data('saved'), undefined);
});

test('a barcode typed on two rows is caught in the grid with both rows named', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'One', barcode: '8901234567890' });
  fillRow($, 1, { name: 'Two', barcode: '8901234567890' });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 0);
  const status = $('#bulk_rows tr').eq(1).find('.bulk-status');
  assert.match(status.text(), /barcode/);
  assert.match(status.text(), /row 1/, 'the duplicate must say which row it collides with');
});

test('a SKU typed on two rows is caught in the grid', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'One', sku: '91123456' });
  fillRow($, 1, { name: 'Two', sku: '91123456' });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 0);
  assert.match($('#bulk_rows tr').eq(1).find('.bulk-status').text(), /sku/);
});

test('a server rejection writes nothing and lands field-level errors on the right rows', () => {
  const { $, PosnicPro, batches } = boot({
    batchHandler: (body, ok, fail) => fail({
      status: 422,
      responseText: JSON.stringify({
        batch_id: body.batch_id,
        status: 'rejected',
        rows: body.rows.map((r) => ({
          row_key: r.row_key,
          status: 'rejected',
          errors: r.name === 'Bad unit'
            ? [{ field: 'unit', message: 'no unit "dolla" in this shop' }]
            : [{ field: 'category', message: 'no category "Nonesuch" in this shop' }],
          warnings: [],
        })),
      }),
    }),
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Bad unit', unit: 'dolla' });
  fillRow($, 1, { name: 'Bad category', category: 'Nonesuch' });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 1);
  const row0 = $('#bulk_rows tr').eq(0);
  const row1 = $('#bulk_rows tr').eq(1);
  assert.match(row0.find('.bulk-status').text(), /unit: no unit "dolla"/);
  assert.match(row1.find('.bulk-status').text(), /category: no category "Nonesuch"/);
  assert.strictEqual(row0.data('saved'), undefined, 'rejected rows stay editable');
  assert.strictEqual(row0.find('[data-col="name"]').prop('readonly'), false);
  assert.match($('#bulk_status').text(), /[Nn]othing was written/);
});

test('created rows lock with their status cleared; existing rows say so', () => {
  const { $, PosnicPro } = boot({
    batchHandler: (body, ok) => ok({
      batch_id: body.batch_id,
      status: 'created',
      rows: body.rows.map((r, i) => ({
        row_key: r.row_key,
        status: i === 0 ? 'created' : 'existing',
        item_id: 'id-' + r.row_key,
        errors: [],
        warnings: [],
      })),
    }),
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'New one' });
  fillRow($, 1, { name: 'Old one' });

  PosnicPro.bulkitems.saveAll();

  const row0 = $('#bulk_rows tr').eq(0);
  assert.strictEqual(row0.data('saved'), true);
  assert.strictEqual(row0.find('.bulk-status').text(), '', 'a written row carries no stale status into the next batch');
  assert.strictEqual(row0.find('[data-col="name"]').prop('readonly'), true);

  const row1 = $('#bulk_rows tr').eq(1);
  assert.strictEqual(row1.data('saved'), true);
  assert.match(row1.find('.bulk-status').text(), /already on file/);
});

test('a lost connection keeps the batch id so the retry cannot double-write', () => {
  let calls = 0;
  const { $, PosnicPro, batches } = boot({
    batchHandler: (body, ok, fail) => {
      calls++;
      if (calls === 1) return fail({ status: 0, responseText: '' }); // dropped connection
      return ok({
        batch_id: body.batch_id,
        status: 'created',
        rows: body.rows.map((r) => ({ row_key: r.row_key, status: 'created', item_id: 'x', errors: [], warnings: [] })),
      });
    },
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Retry me' });

  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 1);
  assert.match($('#bulk_status').text(), /[Nn]o answer/);
  assert.match($('#bulk_rows tr').eq(0).find('.bulk-status').text(), /not written/);

  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 2);
  assert.strictEqual(batches[1].batch_id, batches[0].batch_id,
    'the retry must present the same batch id - rotating it is what would duplicate rows');
  assert.strictEqual(batches[1].rows[0].row_key, batches[0].rows[0].row_key);
});

test('a completed batch rotates the id so the next grid is a new batch', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'First batch item' });
  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 1);

  fillRow($, 1, { name: 'Second batch item' });
  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 2);
  assert.notStrictEqual(batches[1].batch_id, batches[0].batch_id,
    'a fresh batch must not reuse the old id - it is not a retry');
  assert.strictEqual(batches[1].rows.length, 1, 'already-saved rows are not posted again');
});

test('a validation rejection also rotates the id - nothing was written, nothing to resume', () => {
  let calls = 0;
  const { $, PosnicPro, batches } = boot({
    batchHandler: (body, ok, fail) => {
      calls++;
      if (calls === 1) {
        return fail({
          status: 422,
          responseText: JSON.stringify({
            batch_id: body.batch_id,
            status: 'rejected',
            rows: body.rows.map((r) => ({
              row_key: r.row_key, status: 'rejected',
              errors: [{ field: 'unit', message: 'no such unit' }], warnings: [],
            })),
          }),
        });
      }
      return ok({
        batch_id: body.batch_id,
        status: 'created',
        rows: body.rows.map((r) => ({ row_key: r.row_key, status: 'created', item_id: 'x', errors: [], warnings: [] })),
      });
    },
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Fixable', unit: 'dolla' });
  PosnicPro.bulkitems.saveAll();
  fillRow($, 0, { unit: 'piece' });
  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 2);
  assert.strictEqual(batches[1].rows[0].unit, 'piece', 'the corrected row is what the retry carries');
});

test('a partial failure keeps the batch id and says honestly what happened', () => {
  const { $, PosnicPro } = boot({
    batchHandler: (body, ok) => ok({
      batch_id: body.batch_id,
      status: 'partial-failure',
      rows: [
        { row_key: 'r1', status: 'created', item_id: 'x', errors: [], warnings: [] },
        { row_key: 'r2', status: 'rejected', errors: [{ field: 'name', message: 'write failed' }], warnings: [] },
      ],
    }),
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Written' });
  fillRow($, 1, { name: 'Not written' });

  PosnicPro.bulkitems.saveAll();

  assert.match($('#bulk_status').text(), /NOT written/);
  assert.ok(PosnicPro.bulkitems.batchId, 'the batch id must survive a partial failure');
  assert.strictEqual($('#bulk_rows tr').eq(0).data('saved'), true);
  assert.strictEqual($('#bulk_rows tr').eq(1).data('saved'), undefined);
});

test('a second press while the first is still open does not post twice', () => {
  let release;
  const { $, PosnicPro, batches } = boot({
    batchHandler: (body, ok) => { release = () => ok({ batch_id: body.batch_id, status: 'created', rows: [] }); },
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'One press only' });

  PosnicPro.bulkitems.saveAll();
  PosnicPro.bulkitems.saveAll();
  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 1, 'in-flight presses are ignored, not queued');
  assert.strictEqual($('#bulk_save').prop('disabled'), true);
  release();
  assert.strictEqual($('#bulk_save').prop('disabled'), false);
});

test('the fallback to row-at-a-time writing only happens for a genuinely absent endpoint', () => {
  const { $, PosnicPro, batches, legacyPosts } = boot({
    batchHandler: (body, ok, fail) => fail({ status: 500, responseText: '{"message":"boom"}' }),
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Server error row' });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual(batches.length, 1);
  assert.strictEqual(legacyPosts.length, 0, 'a server error is not licence to fall back to partial writes');
  assert.match($('#bulk_rows tr').eq(0).find('.bulk-status').text(), /not written/);
});

test('generation controls stay hidden and flags false while the setting is off', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  assert.strictEqual($('#bulk_generate_box')[0].style.display, 'none');

  fillRow($, 0, { name: 'Plain item' });
  PosnicPro.bulkitems.saveAll();
  assert.deepStrictEqual(batches[0].rows[0].generate, { sku: false, barcode: false });
});

test('generation fills blanks only, and only when setting and operator both opt in', () => {
  const { $, PosnicPro, batches } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
  });
  showGrid(PosnicPro);

  assert.notStrictEqual($('#bulk_generate_box')[0].style.display, 'none',
    'the opt-in boxes appear when the shop setting allows generation');
  assert.strictEqual($('#bulk_gen_barcode').is(':checked'), false, 'the box starts unticked - generation is a fresh decision');

  fillRow($, 0, { name: 'Blank codes' });
  fillRow($, 1, { name: 'Scanned', barcode: '8901234567890', sku: 'MANU-1' });

  // Without the operator ticking the boxes the flags stay false.
  PosnicPro.bulkitems.saveAll();
  assert.deepStrictEqual(batches[0].rows[0].generate, { sku: false, barcode: false });

  // Tick them for the next batch.
  $('#bulk_gen_barcode,#bulk_gen_sku').prop('checked', true);
  fillRow($, 2, { name: 'Also blank' });
  PosnicPro.bulkitems.saveAll();

  const rows = batches[1].rows;
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].generate, { sku: true, barcode: true },
    'blank values may be filled when both the setting and the operator agree');
});

test('a scanned or typed code is never handed back for replacement', () => {
  const { $, PosnicPro, batches } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
  });
  showGrid(PosnicPro);
  $('#bulk_gen_barcode,#bulk_gen_sku').prop('checked', true);
  fillRow($, 0, { name: 'Has both', barcode: '8901234567890', sku: 'MANU-1' });

  PosnicPro.bulkitems.saveAll();

  assert.deepStrictEqual(batches[0].rows[0].generate, { sku: false, barcode: false },
    'manufacturer codes are preserved even when generation is opted in');
});

test('an unreadable setting means no generation - ambiguity is not consent', () => {
  const { $, PosnicPro, batches } = boot({
    local: { inventory_internal_identifiers: '{not json' },
    identifierSettings: null,
  });
  showGrid(PosnicPro);
  assert.strictEqual($('#bulk_generate_box')[0].style.display, 'none');
  fillRow($, 0, { name: 'Plain' });
  PosnicPro.bulkitems.saveAll();
  assert.deepStrictEqual(batches[0].rows[0].generate, { sku: false, barcode: false });
});

test('clearing the grid resets unsaved rows and their keys for a genuinely fresh batch', () => {
  const { $, PosnicPro, batches } = boot();
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Was written' });
  PosnicPro.bulkitems.saveAll();
  fillRow($, 1, { name: 'Not written yet' });

  PosnicPro.bulkitems.clear();

  assert.strictEqual($('#bulk_rows tr').eq(1).find('[data-col="name"]').val(), '');
  assert.strictEqual($('#bulk_rows tr').eq(0).find('[data-col="name"]').val(), 'Was written',
    'cleared must never suggest a written item was undone');
  assert.strictEqual(PosnicPro.bulkitems.batchId, null);

  fillRow($, 1, { name: 'Replacement' });
  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 2);
  assert.strictEqual(batches[1].rows.length, 1);
  assert.strictEqual(batches[1].rows[0].name, 'Replacement');
});

test('a finished batch never carries generation consent into the next one', () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
  });
  showGrid(PosnicPro);
  $('#bulk_gen_barcode').prop('checked', true);
  $('#bulk_gen_sku').prop('checked', true);
  fillRow($, 0, { name: 'Consent Reset Rice', selling_price: '60', company_price: '50' });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual($('#bulk_gen_barcode').is(':checked'), false,
    'barcode generation consent resets after a fully answered batch');
  assert.strictEqual($('#bulk_gen_sku').is(':checked'), false,
    'SKU generation consent resets after a fully answered batch');
});

test('clearing the grid never carries generation consent into the next batch', () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
  });
  showGrid(PosnicPro);
  $('#bulk_gen_barcode').prop('checked', true);
  fillRow($, 0, { name: 'Unsaved Row', selling_price: '10' });

  PosnicPro.bulkitems.clear();

  assert.strictEqual($('#bulk_gen_barcode').is(':checked'), false,
    'a fresh grid starts without inherited barcode generation consent');
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BRA_TYPE = {
  _id: 'type-bra',
  name: 'Bra',
  code: 'BRA',
  sku_scheme: '{type}-{size}-{seq:4}',
  attribute_fields: ['size'],
  variant_fields: ['size'],
  sizes: ['38', '39'],
};

async function generateMirroredSku($, PosnicPro) {
  showGrid(PosnicPro);
  $('#bulk_gen_sku').prop('checked', true);
  const row = $('#bulk_rows tr').eq(0);
  row.find('select.bulk-type').val('type-bra').trigger('change');
  row.find('.bulk-attr[data-attr="size"]').val('38').trigger('input');
  await wait(430);
  return row;
}

test('the hidden-column SKU mirror follows regeneration after an attribute changes', async () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
    itemTypes: [BRA_TYPE],
    skuGenerator: (body, attrs) => 'BRA-' + attrs.size + '-' + (attrs.size === '38' ? '0002' : '0003'),
  });
  const row = await generateMirroredSku($, PosnicPro);
  assert.strictEqual(row.find('input[data-col="sku"]').val(), 'BRA-38-0002');
  assert.strictEqual(row.find('.bulk-status').text(), 'SKU: BRA-38-0002');

  row.find('.bulk-attr[data-attr="size"]').val('39').trigger('input');
  await wait(430);

  assert.strictEqual(row.find('input[data-col="sku"]').val(), 'BRA-39-0003');
  assert.strictEqual(row.find('.bulk-status').text(), 'SKU: BRA-39-0003',
    'the visible mirror never keeps the superseded identifier');
});

test('unticking SKU generation removes the generated value and its mirror', async () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
    itemTypes: [BRA_TYPE],
    skuGenerator: (body, attrs) => 'BRA-' + attrs.size + '-0002',
  });
  const row = await generateMirroredSku($, PosnicPro);
  assert.strictEqual(row.find('.bulk-status').text(), 'SKU: BRA-38-0002');

  $('#bulk_gen_sku').prop('checked', false).trigger('change');

  assert.strictEqual(row.find('input[data-col="sku"]').val(), '');
  assert.strictEqual(row.find('.bulk-status').text(), '', 'no stale scheme SKU remains advertised');
  assert.strictEqual(row.find('.bulk-status').attr('data-sku-mirror'), undefined);
});

test('unticking SKU generation cancels pending generation and ignores a late answer', async () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
    itemTypes: [BRA_TYPE],
    skuDelay: 120,
    skuGenerator: (body, attrs) => 'BRA-' + attrs.size + '-0002',
  });
  showGrid(PosnicPro);
  $('#bulk_gen_sku').prop('checked', true);
  const row = $('#bulk_rows tr').eq(0);
  row.find('select.bulk-type').val('type-bra').trigger('change');
  row.find('.bulk-attr[data-attr="size"]').val('38').trigger('input');

  $('#bulk_gen_sku').prop('checked', false).trigger('change');
  await wait(700);

  assert.strictEqual(row.find('input[data-col="sku"]').val(), '');
  assert.strictEqual(row.find('.bulk-status').text(), '', 'no late mirror appears after consent is withdrawn');
});

test('Clear empties type and attribute content so Save has nothing to rediscover', async () => {
  const { $, PosnicPro, batches } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
    itemTypes: [{
      _id: 'type-shirt',
      name: 'Sports T-Shirt',
      code: 'SPT',
      sku_scheme: '{type}-{brand}-{colour}-{size}-{seq:3}',
      attribute_fields: ['brand', 'colour', 'size'],
      variant_fields: ['brand', 'colour', 'size'],
    }],
  });
  showGrid(PosnicPro);
  const row = $('#bulk_rows tr').eq(0);
  row.find('select.bulk-type').val('type-shirt').trigger('change');
  row.find('.bulk-attr[data-attr="brand"]').val('Nike').trigger('input');
  row.find('.bulk-attr[data-attr="colour"]').val('Blue').trigger('input');
  row.find('.bulk-attr[data-attr="size"]').val('XXL').trigger('input');
  assert.notStrictEqual(row.find('input[data-col="name"]').val(), '', 'the engine suggested a name before clear');

  PosnicPro.bulkitems.clear();

  assert.strictEqual(row.find('select.bulk-type').val(), '', 'type choice cleared');
  assert.strictEqual(row.find('.bulk-attr').length, 0, 'attribute inputs are dismantled with the type');
  assert.strictEqual(row.find('input[data-col="name"]').val(), '');
  PosnicPro.bulkitems.saveAll();
  assert.strictEqual(batches.length, 0, 'the abandoned row is genuinely empty');
});
