const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * The bulk intake grid against the documented batch contract
 * (fork-docs/specs/bulk-item-add.md).
 *
 * Here the server is a mock that answers exactly what the contract
 * describes, so the grid's half - payload shape, all-or-nothing validation,
 * row-level review, idempotent retry and generation opt-in - is pinned
 * without booting the API. The real server half is pinned by
 * api/tests/item-intake-batches.integration.cjs.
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
      if (url === 'variants') {
        return ok({ type: 'success', data: { list: options.variants || [] } });
      }
      if (url === 'items') {
        const list = options.items || [];
        return ok({ type: 'success', data: { list, total: list.length, total_pages: 1, current_page: 1 } });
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

test('authoritative generated identifiers returned by the server are visible in the locked row', () => {
  const { $, PosnicPro } = boot({
    batchHandler: (body, ok) => ok({
      batch_id: body.batch_id,
      status: 'created',
      rows: body.rows.map((r) => ({
        row_key: r.row_key,
        status: 'created',
        item_id: 'id-' + r.row_key,
        itemid: 'BRA-0001',
        barcode_id: '21234567',
        errors: [],
        warnings: [],
      })),
    }),
  });
  showGrid(PosnicPro);
  fillRow($, 0, { name: 'Generated identifiers', selling_price: '10' });

  PosnicPro.bulkitems.saveAll();

  const row = $('#bulk_rows tr').eq(0);
  assert.strictEqual(row.find('[data-col="sku"]').val(), 'BRA-0001');
  assert.strictEqual(row.find('[data-col="barcode"]').val(), '21234567');
  assert.strictEqual(row.find('[data-col="sku"]').prop('readonly'), true);
  assert.strictEqual(row.find('[data-col="barcode"]').prop('readonly'), true);
  assert.match(row.find('.bulk-status').text(), /SKU BRA-0001/);
  assert.match(row.find('.bulk-status').text(), /barcode 21234567/);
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

test('a validation rejection keeps the batch id so the corrected save is the same logical batch', () => {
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
  assert.strictEqual(batches[1].batch_id, batches[0].batch_id,
    'row-level rejection remains the same logical batch until it completes or is explicitly cleared');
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
  assert.strictEqual($('#bulk_gen_barcode').is(':checked'), true, 'the box starts at the branch policy default - ticked when generation is enabled');

  fillRow($, 0, { name: 'Blank codes' });
  fillRow($, 1, { name: 'Scanned', barcode: '8901234567890', sku: 'MANU-1' });

  // The branch policy is the batch default; typed/scanned values are still never replaced.
  PosnicPro.bulkitems.saveAll();
  assert.deepStrictEqual(batches[0].rows[0].generate, { sku: true, barcode: true });
  assert.deepStrictEqual(batches[0].rows[1].generate, { sku: false, barcode: false });

  // A manual untick is honoured for the next active batch.
  $('#bulk_gen_barcode,#bulk_gen_sku').prop('checked', false).trigger('change');
  fillRow($, 2, { name: 'Also blank' });
  PosnicPro.bulkitems.saveAll();

  const rows = batches[1].rows;
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].generate, { sku: false, barcode: false },
    'blank values are not filled after the operator withdraws batch consent');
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

test('a finished batch resets generation consent to the policy default', () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
  });
  showGrid(PosnicPro);
  $('#bulk_gen_barcode').prop('checked', false).trigger('change');
  $('#bulk_gen_sku').prop('checked', false).trigger('change');
  fillRow($, 0, { name: 'Consent Reset Rice', selling_price: '60', company_price: '50' });

  PosnicPro.bulkitems.saveAll();

  assert.strictEqual($('#bulk_gen_barcode').is(':checked'), true,
    'barcode generation consent resets to the policy default after a fully answered batch');
  assert.strictEqual($('#bulk_gen_sku').is(':checked'), true,
    'SKU generation consent resets to the policy default after a fully answered batch');
});

test('clearing the grid resets generation consent to the policy default', () => {
  const { $, PosnicPro } = boot({
    identifierSettings: { enabled: true, generate_barcode: true, generate_sku: true },
  });
  showGrid(PosnicPro);
  $('#bulk_gen_barcode').prop('checked', false).trigger('change');
  fillRow($, 0, { name: 'Unsaved Row', selling_price: '10' });

  PosnicPro.bulkitems.clear();

  assert.strictEqual($('#bulk_gen_barcode').is(':checked'), true,
    'a fresh grid starts at the branch policy default rather than inheriting the manual untick');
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

test('BA-010: brand and size datalists combine masters and existing branch items while free text remains valid', () => {
  const { dom, $, PosnicPro } = boot({
    itemTypes: [{
      _id: 'type-shirt',
      name: 'Shirt',
      code: 'SHT',
      sku_scheme: '{type}-{brand}-{colour}-{size}-{seq:3}',
      attribute_fields: ['brand', 'colour', 'size'],
      variant_fields: ['brand', 'colour', 'size'],
      sizes: ['38'],
    }],
    variants: [
      { name: 'Brand', fields: [{ name: 'Jockey' }] },
      { name: 'Size', fields: [{ name: '32-C' }] },
    ],
    items: [
      { brand: 'Nike', attributes: { size: '32-c' } },
      { brand: 'nike', variant_axis: 'size', variant_value: '34-D' },
    ],
  });
  try {
    showGrid(PosnicPro);
    const row = $('#bulk_rows tr').eq(0);
    row.find('select.bulk-type').val('type-shirt').trigger('change');
    const brand = row.find('.bulk-attr[data-attr="brand"]');
    const brandValues = row.find('datalist#' + brand.attr('list') + ' option').map((i, el) => $(el).attr('value')).get();
    assert.ok(brandValues.includes('Jockey'), 'brand master value');
    assert.ok(brandValues.includes('Nike'), 'brand used on an existing branch item');
    assert.equal(brandValues.filter((v) => v.toLowerCase() === 'nike').length, 1, 'case-insensitive dedupe');

    const size = row.find('.bulk-attr[data-attr="size"]');
    const sizeValues = row.find('datalist#' + size.attr('list') + ' option').map((i, el) => $(el).attr('value')).get();
    assert.ok(sizeValues.includes('38'), 'type-seeded size');
    assert.ok(sizeValues.includes('32-C'), 'Size master value');
    assert.ok(sizeValues.includes('34-D'), 'size already used by a variant item');
    assert.equal(sizeValues.filter((v) => v.toLowerCase() === '32-c').length, 1, 'case-insensitive size dedupe');

    size.val('31-custom').trigger('input');
    assert.equal(size.val(), '31-custom', 'new free-text sizes remain valid');
  } finally { dom.window.close(); }
});

test('BA-011: advancing into a blank row carries editable cost selling and MRP only, and carried prices alone stay empty', () => {
  const { dom, $, PosnicPro } = boot();
  const enter = (el) => {
    const event = $.Event('keydown');
    event.key = 'Enter';
    el.trigger(event);
  };
  try {
    showGrid(PosnicPro);
    const first = $('#bulk_rows tr').eq(0);
    first.find('[data-col="name"]').val('Shirt Black');
    first.find('[data-col="selling_price"]').val('150');
    first.find('[data-col="company_price"]').val('100');
    first.find('[data-col="mrp_price"]').val('180');

    enter(first.find('[data-col="selling_price"]'));

    const second = $('#bulk_rows tr').eq(1);
    assert.equal(second.find('[data-col="company_price"]').val(), '100');
    assert.equal(second.find('[data-col="selling_price"]').val(), '150');
    assert.equal(second.find('[data-col="mrp_price"]').val(), '180');
    assert.equal(second.find('[data-col="selling_price"]').attr('data-carried'), '1');
    assert.equal(second.find('[data-col="sku"]').val(), '', 'identifiers never carry forward');
    assert.equal(PosnicPro.bulkitems.collectEntries().length, 1,
      'a row containing only carried prices is not submitted as a nameless item');

    second.find('[data-col="selling_price"]').val('155').trigger('input');
    assert.equal(second.find('[data-col="selling_price"]').attr('data-carried'), undefined,
      'the operator can overwrite the prefill and owns the edited value');
    second.find('[data-col="name"]').val('Shirt White');
    enter(second.find('[data-col="selling_price"]'));

    const third = $('#bulk_rows tr').eq(2);
    assert.equal(third.find('[data-col="company_price"]').val(), '100');
    assert.equal(third.find('[data-col="selling_price"]').val(), '155', 'the edited price carries forward');
    assert.equal(third.find('[data-col="mrp_price"]').val(), '180');
  } finally { dom.window.close(); }
});

test('BA-011: rows created for spreadsheet paste do not receive carry-forward prices', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    showGrid(PosnicPro);
    const first = $('#bulk_rows tr').eq(0);
    first.find('[data-col="name"]').val('Typed source');
    first.find('[data-col="selling_price"]').val('150');
    first.find('[data-col="company_price"]').val('100');
    first.find('[data-col="mrp_price"]').val('180');

    const last = $('#bulk_rows tr').last();
    const event = $.Event('paste');
    event.originalEvent = {
      preventDefault: () => {},
      clipboardData: { getData: () => 'Paste full\t90\t80\t123456\tCat\tSKU1\tpiece\tTax\t95\tSupplier\nPaste short\t91' },
    };
    last.find('[data-col="name"]').trigger(event);

    const overflow = $('#bulk_rows tr').eq(last.index() + 1);
    assert.equal(overflow.find('[data-col="name"]').val(), 'Paste short');
    assert.equal(overflow.find('[data-col="selling_price"]').val(), '91');
    assert.equal(overflow.find('[data-col="company_price"]').val(), '',
      'paste-overflow rows are not silently filled from the previous row');
    assert.equal(overflow.find('[data-col="selling_price"]').attr('data-carried'), undefined,
      'pasted values are never mislabeled as carried prefill');
  } finally { dom.window.close(); }
});
