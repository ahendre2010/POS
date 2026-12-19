const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * Drive the purchase intake grid in a real DOM.
 *
 * The markup is the shipped purchaseOrders.html panel and the shipped module,
 * so renamed ids fail here rather than in front of a shopkeeper. Only the
 * network is stubbed; every request body is captured so the preview/commit
 * payloads can be checked field by field against the documented contract
 * (fork-docs/research/inventory-onboarding-design.md).
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/purchaseOrders.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/purchase_intake.js');
const ENGINE = path.join(ROOT, 'frontend/static/script/js/modules/js/intake_type_engine.js');

function boot(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;

  const posts = [];
  const alerts = [];
  const labelCalls = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: (type, message) => alerts.push(type + ': ' + message),
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    purchaseorders: {},
    post: (params, ok) => {
      const body = JSON.parse(params.data);
      posts.push({ url: params.url, body });
      if (params.url.includes('intake/preview')) {
        return ok({
          type: 'success',
          data: options.preview || {
            batch_id: body.batch_id,
            review_token: 'token-' + posts.length,
            supplier: { status: 'existing', id: 'sup1', name: 'ABC Traders' },
            rows: body.rows.map((row) => ({
              row_key: row.row_key,
              status: options.rowStatus || 'create-item',
              match: { strategy: null, item_id: null, item_name: '', ambiguous: false },
              normalized: row,
              errors: [],
              warnings: [],
            })),
            counts: { create: body.rows.length, existing: 0, errors: 0, warnings: 0 },
          },
        });
      }
      if (params.url.includes('intake/commit')) {
        if (options.commitError) {
          return ok({ type: 'error', message: 'conflict', data: options.commitError });
        }
        return ok({
          type: 'success',
          data: {
            ok: true,
            batch_id: body.batch_id,
            purchase_order: { id: 'po-1', po_id: 'PO-000042' },
            receiving: null,
            receive_now: body.receive_now,
            receive_now_status: body.receive_now ? 'manual-receiving-required' : 'not-requested',
            rows: body.rows.map((row, index) => ({
              row_key: row.row_key,
              status: 'created',
              item_id: 'item-' + (index + 1),
              barcode_id: row.barcode,
            })),
          },
        });
      }
      return ok({ type: 'success', data: {} });
    },
    get: (params, ok) => ok({ type: 'success', data: {} }),
  };

  dom.window.PosnicPro = PosnicPro;
  dom.window.PosnicShelfLabels = {
    open: (id, opts) => labelCalls.push({ id, opts }),
    /* Faithful to the real chunked loader: resolves the requested ids with
       authoritative label pricing, the way the items API answers. */
    loadLabelPricedItems: (ids, done) => {
      done(ids.map((id, index) => ({
        _id: id,
        name: 'Item ' + id,
        barcode_id: '890',
        label_price: 28,
        label_currency_digits: 2,
      })));
    },
  };

  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(ENGINE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);

  return { dom, $, PosnicPro, posts, alerts, labelCalls };
}

test('the intake panel exists in the shipped purchase-order form', () => {
  const { dom } = boot();
  try {
    assert.ok(dom.window.document.getElementById('po_intake_panel'), 'panel');
    assert.ok(dom.window.document.getElementById('po_intake_rows'), 'grid body');
    assert.ok(dom.window.document.getElementById('po_intake_receive_now'), 'receive_now is a checkbox');
    assert.equal(dom.window.document.getElementById('po_intake_receive_now').checked, false,
      'receive_now defaults off - receiving stays a deliberate physical act');
  } finally { dom.window.close(); }
});

test('pasting spreadsheet rows fills the grid and grows it', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    const first = $('#po_intake_rows input[data-col="barcode"]').first();
    const event = $.Event('paste');
    event.originalEvent = {
      preventDefault: () => {},
      clipboardData: {
        getData: () => '8901234567890\tSKU1\tTata Salt 1kg\t24\t24\t28\t30\tGrocery\tpiece\tGST 5%\n8901234567891\tSKU2\tTata Sugar 1kg\t12\t40\t46\t48\tGrocery\tpiece\tGST 5%',
      },
    };
    first.trigger(event);
    const rows = PosnicPro.purchaseIntake.collectRows();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].barcode, '8901234567890');
    assert.equal(rows[0].name, 'Tata Salt 1kg');
    assert.equal(rows[0].quantity, 24);
    assert.equal(rows[0].cost_price, 24);
    assert.equal(rows[0].category, 'Grocery');
    assert.equal(rows[1].sku, 'SKU2');
    assert.equal(rows[1].quantity, 12);
  } finally { dom.window.close(); }
});

test('a paste beyond 500 supplier rows is truncated with an immediate count-named warning', () => {
  const { dom, $, PosnicPro, alerts } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    const lines = [];
    for (let i = 1; i <= 501; i++) {
      lines.push('890' + i + '\tSKU' + i + '\tItem ' + i + '\t1\t10\t12\t12\tGrocery\tpiece\tGST');
    }
    const first = $('#po_intake_rows input[data-col="barcode"]').first();
    const event = $.Event('paste');
    event.originalEvent = {
      preventDefault: () => {},
      clipboardData: { getData: () => lines.join('\n') },
    };
    first.trigger(event);
    assert.equal(PosnicPro.purchaseIntake.collectRows().length, 500, 'only one batch worth of rows enters the grid');
    assert.match($('#po_intake_batch_warning').text(), /501 rows pasted/);
    assert.match($('#po_intake_batch_warning').text(), /Rows over the limit: 1/);
    assert.notEqual($('#po_intake_batch_warning')[0].style.display, 'none', 'the warning stays visible at the grid');
    assert.ok(alerts.some((a) => a.indexOf('warning: 501 rows pasted') === 0), 'and it is announced immediately');

    /* Recovery is part of the warning: once the operator makes room and
       pastes the omitted row successfully, the old accusation leaves. */
    const firstRow = $('#po_intake_rows tr').first();
    firstRow.find('input[data-col]').val('');
    const recovery = $.Event('paste');
    recovery.originalEvent = {
      preventDefault: () => {},
      clipboardData: { getData: () => '890501\tSKU501\tItem 501\t1\t10\t12\t12\tGrocery\tpiece\tGST' },
    };
    firstRow.find('input[data-col="barcode"]').trigger(recovery);
    assert.equal($('#po_intake_batch_warning').text(), '', 'a complete corrective paste clears the stale warning');
    assert.equal($('#po_intake_batch_warning')[0].style.display, 'none');
  } finally { dom.window.close(); }
});

test('an error review row shows only its own error, not a dangling candidate name', () => {
  const preview = {
    batch_id: 'pi-test',
    review_token: 'token-error',
    supplier: { status: 'existing', id: 'sup1', name: 'ABC Traders' },
    rows: [{
      row_key: 'r1',
      status: 'error',
      match: { strategy: 'name', item_id: 'item-1', item_name: 'Bra Aura Teal 32-D', ambiguous: false },
      normalized: { name: 'Huge quantity row', barcode: '890', quantity: 99999999999 },
      errors: [{ field: 'quantity', message: 'quantity is not a realistic stock count' }],
      warnings: [],
    }],
    counts: { create: 0, existing: 0, errors: 1, warnings: 0 },
  };
  const { dom, $, PosnicPro } = boot({ preview });
  try {
    PosnicPro.purchaseIntake.toggle();
    const first = $('#po_intake_rows tr').first();
    first.find('input[data-col="barcode"]').val('890');
    first.find('input[data-col="name"]').val('Huge quantity row');
    first.find('input[data-col="quantity"]').val('99999999999');
    PosnicPro.purchaseIntake.review();
    const rowText = $('#po_intake_review tbody tr').first().text();
    assert.match(rowText, /not a realistic stock count/);
    assert.ok(!rowText.includes('Bra Aura Teal 32-D'), 'error rows do not leak unrelated candidate names');
  } finally { dom.window.close(); }
});

test('Enter in the barcode column advances the row like a scanner cradle', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    const before = $('#po_intake_rows tr').length;
    const barcode = $('#po_intake_rows tr').last().find('input[data-col="barcode"]');
    barcode.val('SCANNED-1');
    const event = $.Event('keydown');
    event.key = 'Enter';
    barcode.trigger(event);
    /* Scanning past the last row grows the grid so a whole crate is scanned
       without ever touching the mouse. */
    assert.ok($('#po_intake_rows tr').length > before);
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'barcode');
  } finally { dom.window.close(); }
});

test('review posts the canonical contract payload and writes nothing itself', () => {
  const { dom, $, PosnicPro, posts } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    $('#po_supplier_name').val('ABC Traders');
    $('#po_supplier_id').val('sup1');
    PosnicPro.purchaseIntake.addRow(['890', 'SKU1', 'Tata Salt', '24', '24', '28', '30', 'Grocery', 'piece', 'GST 5%']);
    PosnicPro.purchaseIntake.review();
    const preview = posts.find((p) => p.url.includes('intake/preview'));
    assert.ok(preview, 'preview posted');
    assert.match(preview.body.batch_id, /^pi-/);
    assert.equal(preview.body.supplier.name, 'ABC Traders');
    assert.equal(preview.body.receive_now, false);
    assert.equal(preview.body.rows[0].barcode, '890');
    assert.equal(preview.body.rows[0].generate.barcode, false);
    assert.equal(posts.filter((p) => p.url.includes('intake/commit')).length, 0);
    /* A clean review unlocks commit. */
    assert.equal($('#po_intake_commit_btn').prop('disabled'), false);
  } finally { dom.window.close(); }
});

test('rows needing review keep commit locked until the operator decides', () => {
  const { dom, $, PosnicPro } = boot({
    rowStatus: 'needs-review',
    preview: null,
  });
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['', '', 'Tata Salt 1kg', '24', '24', '28', '', 'Grocery', 'piece', '']);
    PosnicPro.purchaseIntake.review();
    assert.equal($('#po_intake_commit_btn').prop('disabled'), true);
    assert.match($('#po_intake_review').text(), /decision|Review/i);
  } finally { dom.window.close(); }
});

test('review decisions are delegated buttons, never row-key inline JavaScript', () => {
  const preview = {
    batch_id: 'pi-test',
    review_token: 'token-review',
    supplier: { status: 'existing', id: 'sup1', name: 'ABC Traders' },
    rows: [{
      row_key: 'r1',
      status: 'needs-review',
      match: {
        strategy: 'name',
        item_id: 'item-1',
        item_name: 'Tata Salt',
        ambiguous: false,
        barcode_on_item: false,
      },
      normalized: { name: 'Tata Salt', barcode: '890', quantity: 24 },
      errors: [],
      warnings: [],
    }],
    counts: { create: 0, existing: 0, errors: 0, warnings: 1 },
  };
  const { dom, $, PosnicPro, posts } = boot({ preview });
  try {
    PosnicPro.purchaseIntake.toggle();
    const first = $('#po_intake_rows tr').first();
    first.find('input[data-col="barcode"]').val('890');
    first.find('input[data-col="name"]').val('Tata Salt');
    first.find('input[data-col="quantity"]').val('24');
    first.find('input[data-col="cost_price"]').val('24');
    first.find('input[data-col="selling_price"]').val('28');
    PosnicPro.purchaseIntake.review();
    const button = $('#po_intake_review .po-intake-decide').first();
    assert.ok(button.length, 'decision button rendered');
    assert.equal(button.attr('onclick'), undefined, 'no row key is interpolated into inline JavaScript');
    assert.equal(button.attr('data-row-key'), 'r1');
    button.trigger('click');
    const previews = posts.filter((post) => post.url.includes('intake/preview'));
    assert.equal(previews.length, 2, 'the decision causes a fresh server review');
    assert.equal(previews[1].body.rows[0].resolution, 'attach-existing');
    assert.equal(previews[1].body.rows[0].existing_item_id, 'item-1');
  } finally { dom.window.close(); }
});

test('commit sends the review token back and renders the order plus label action', () => {
  const { dom, $, PosnicPro, posts } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['890', 'SKU1', 'Tata Salt', '24', '24', '28', '30', 'Grocery', 'piece', 'GST 5%']);
    PosnicPro.purchaseIntake.review();
    PosnicPro.purchaseIntake.commit();
    const commit = posts.find((p) => p.url.includes('intake/commit'));
    assert.ok(commit, 'commit posted');
    assert.ok(commit.body.review_token, 'the review token goes back with the commit');
    assert.equal(commit.body.rows.length, 1);
    const done = $('#po_intake_done');
    assert.notEqual(done[0].style.display, 'none', 'done panel shown');
    assert.match(done.text(), /PO-000042/);
    assert.ok(done.find('a[href="#/purchaseorders/po-1"]').length, 'link into the order');
    assert.equal($('#po_intake_rows select').first().prop('disabled'), true,
      'the committed evidence grid is genuinely read-only');
  } finally { dom.window.close(); }
});

test('editing a cell after review invalidates the token and locks commit again', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['890', '', 'Salt', '24', '', '', '', '', '', '']);
    PosnicPro.purchaseIntake.review();
    assert.equal($('#po_intake_commit_btn').prop('disabled'), false);
    PosnicPro.purchaseIntake._state.decisions.r1 = { resolution: 'use-existing', existing_item_id: 'item-1' };
    $('#po_intake_rows input[data-col="quantity"]').first().val('99').trigger('input');
    assert.equal($('#po_intake_commit_btn').prop('disabled'), true);
    assert.deepEqual(PosnicPro.purchaseIntake._state.decisions, {},
      'positional row-key decisions never survive a changed grid');
  } finally { dom.window.close(); }
});

test('printLabels uses the shelf-label injected-entry contract with ordered quantities', () => {
  const { dom, $, PosnicPro, labelCalls } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['890', '', 'Tata Salt', '24', '24', '28', '', 'Grocery', 'piece', '']);
    PosnicPro.purchaseIntake.review();
    PosnicPro.purchaseIntake.commit();
    PosnicPro.purchaseIntake.printLabels();
    assert.equal(labelCalls.length, 1);
    const call = labelCalls[0];
    assert.equal(call.id, null, 'the entry point is the multi-entry contract, not a single item');
    assert.equal(call.opts.quantityBasis, 'ordered');
    assert.equal(call.opts.source.type, 'purchase-intake');
    assert.ok(call.opts.source.batch_id, 'the batch id travels with the label job');
    assert.equal(call.opts.entries.length, 1);
    assert.equal(call.opts.entries[0].copies, 24, 'ordered quantity before any receipt');
    assert.equal(call.opts.entries[0].item.barcode_id, '890');
    var committedKey = PosnicPro.purchaseIntake._state.committed.rows[0].row_key;
    assert.equal(call.opts.entries[0].sourceRow, Number(committedKey.replace(/^r/, '')),
      'the physical intake row number travels to label selection');
  } finally { dom.window.close(); }
});

test('a partial failure is surfaced honestly and written rows lock against silent correction', () => {
  const { dom, $, PosnicPro, alerts } = boot({
    commitError: { code: 'partial-failure', completed_row_keys: ['r1'] },
  });
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['890', '', 'Salt', '24', '', '', '', '', '', '']);
    PosnicPro.purchaseIntake.review();
    PosnicPro.purchaseIntake.commit();
    assert.ok(alerts.some((a) => a.startsWith('error')), 'an error alert is shown');
    assert.ok(alerts.some((a) => /reuses them|could not be committed/.test(a)), 'the message names the reuse behavior');
    assert.ok(alerts.some((a) => /Written rows are locked/.test(a)), 'the message explains the locked rows');
    assert.ok(!alerts.some((a) => a.startsWith('success')), 'never a false success');
    const rowEl = $('#po_intake_rows tr[data-row-key="r1"]');
    assert.equal(rowEl.find('input[data-col="name"]').prop('readonly'), true,
      'the written catalog row cannot be silently edited for the same batch');
    assert.equal(rowEl.find('button').first().prop('disabled'), true,
      'row actions on the written row are disabled');
  } finally { dom.window.close(); }
});

test('a new batch never inherits generation consent', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    $('#po_intake_gen_barcode').prop('checked', true);
    $('#po_intake_gen_sku').prop('checked', true);
    PosnicPro.purchaseIntake.clearRows();
    assert.equal($('#po_intake_gen_barcode').is(':checked'), false,
      'barcode generation consent resets with the batch');
    assert.equal($('#po_intake_gen_sku').is(':checked'), false,
      'SKU generation consent resets with the batch');
  } finally {
    dom.window.close();
  }
});


test('quick typed rows are the default mode, with paste as an explicit secondary mode', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    assert.ok($('#po_intake_grid').hasClass('po-intake-quick-mode'), 'quick mode is the default');
    assert.equal($('#po_intake_grid td[data-quick-optional="1"]').length > 0, true,
      'spreadsheet-only columns are marked out of the typed path');
    assert.equal($('#po_intake_rows tr').first().find('.po-intake-row-number').text(), '1',
      'the physical row number is prominent');
    PosnicPro.purchaseIntake.toggleMode();
    assert.ok(!$('#po_intake_grid').hasClass('po-intake-quick-mode'), 'paste mode shows the spreadsheet grid');
    PosnicPro.purchaseIntake.toggleMode();
    assert.ok($('#po_intake_grid').hasClass('po-intake-quick-mode'), 'and the operator can return to typed rows');
  } finally { dom.window.close(); }
});

test('Enter walks the quick row field-to-field and sprouts the next physical row', () => {
  const { dom, $, PosnicPro } = boot();
  const enter = (el) => {
    const event = $.Event('keydown');
    event.key = 'Enter';
    el.trigger(event);
  };
  try {
    PosnicPro.purchaseIntake.toggle();
    const before = $('#po_intake_rows tr').length;
    const row = $('#po_intake_rows tr').last();
    const type = row.find('select[data-col="item_type"]');
    enter(type);
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'name');
    enter($(dom.window.document.activeElement));
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'quantity');
    enter($(dom.window.document.activeElement));
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'cost_price');
    enter($(dom.window.document.activeElement));
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'selling_price');
    enter($(dom.window.document.activeElement));
    /* PI-018: MRP is a visible typed-mode price, so the walk passes through
       it before the next row sprouts. */
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'mrp_price');
    enter($(dom.window.document.activeElement));
    assert.ok($('#po_intake_rows tr').length > before, 'the next row sprouted without a mouse');
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'item_type');
    assert.equal($(dom.window.document.activeElement).closest('tr').index(), before,
      'focus lands at the start of the new physical row');
  } finally { dom.window.close(); }
});

test('removing a mistaken line never renumbers the surviving physical rows', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    const first = $('#po_intake_rows tr').eq(0);
    const second = $('#po_intake_rows tr').eq(1);
    first.find('input[data-col="name"]').val('Mistaken row');
    second.find('input[data-col="name"]').val('Physical row two');
    second.find('input[data-col="quantity"]').val('2');
    PosnicPro.purchaseIntake.removeRow(first.find('button').first());
    assert.equal($('#po_intake_rows tr').first().find('.po-intake-row-number').text(), '2',
      'the piece physically marked 2 is still row 2');
    const rows = PosnicPro.purchaseIntake.collectRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].row_key, 'r2', 'the reviewed row key keeps the same physical correlation');
  } finally { dom.window.close(); }
});

test('multi-line paste still works and automatically opens the spreadsheet grid', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    assert.ok($('#po_intake_grid').hasClass('po-intake-quick-mode'));
    const first = $('#po_intake_rows input[data-col="barcode"]').first();
    const event = $.Event('paste');
    event.originalEvent = {
      preventDefault: () => {},
      clipboardData: { getData: () => '890\tSKU1\tSalt\t2\t10\t12\t12\tGrocery\tpiece\tGST' },
    };
    first.trigger(event);
    assert.ok(!$('#po_intake_grid').hasClass('po-intake-quick-mode'),
      'a real paste reveals the full spreadsheet columns rather than dropping data into hidden inputs');
    assert.equal($('#po_intake_rows input[data-col="name"]').first().val(), 'Salt');
  } finally { dom.window.close(); }
});

test('PI-015: advancing into a blank typed row carries only editable cost selling and MRP prefills', () => {
  const { dom, $, PosnicPro } = boot();
  const enter = (el) => {
    const event = $.Event('keydown');
    event.key = 'Enter';
    el.trigger(event);
  };
  try {
    PosnicPro.purchaseIntake.toggle();
    const first = $('#po_intake_rows tr').eq(0);
    first.find('input[data-col="quantity"]').val('2');
    first.find('input[data-col="cost_price"]').val('100');
    first.find('input[data-col="selling_price"]').val('150');
    first.find('input[data-col="mrp_price"]').val('180');

    enter(first.find('input[data-col="selling_price"]'));
    /* PI-018: the pass now visits the visible MRP cell before sprouting. */
    assert.equal(dom.window.document.activeElement.getAttribute('data-col'), 'mrp_price');
    enter(first.find('input[data-col="mrp_price"]'));

    const second = $('#po_intake_rows tr').eq(1);
    assert.equal(second.find('input[data-col="cost_price"]').val(), '100');
    assert.equal(second.find('input[data-col="selling_price"]').val(), '150');
    assert.equal(second.find('input[data-col="mrp_price"]').val(), '180');
    assert.equal(second.find('input[data-col="cost_price"]').attr('data-carried'), '1');
    assert.equal(second.find('input[data-col="sku"]').val(), '', 'identifiers never carry forward');
    assert.equal(PosnicPro.purchaseIntake.collectRows().length, 1,
      'carried prices alone do not turn the blank next row into a supplier line');

    second.find('input[data-col="selling_price"]').val('155').trigger('input');
    assert.equal(second.find('input[data-col="selling_price"]').attr('data-carried'), undefined,
      'editing claims the prefilled price as the operator value');
    second.find('input[data-col="quantity"]').val('1');
    enter(second.find('input[data-col="selling_price"]'));
    enter(second.find('input[data-col="mrp_price"]'));

    const third = $('#po_intake_rows tr').eq(2);
    assert.equal(third.find('input[data-col="cost_price"]').val(), '100', 'unchanged cost cascades');
    assert.equal(third.find('input[data-col="selling_price"]').val(), '155', 'the edited selling price is what carries next');
    assert.equal(third.find('input[data-col="mrp_price"]').val(), '180');
  } finally { dom.window.close(); }
});

test('PI-015: rows created for spreadsheet paste do not receive carry-forward prices', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    const first = $('#po_intake_rows tr').eq(0);
    first.find('input[data-col="quantity"]').val('2');
    first.find('input[data-col="cost_price"]').val('100');
    first.find('input[data-col="selling_price"]').val('150');
    first.find('input[data-col="mrp_price"]').val('180');

    const fifth = $('#po_intake_rows tr').eq(4);
    const event = $.Event('paste');
    event.originalEvent = {
      preventDefault: () => {},
      clipboardData: {
        getData: () => '8901\tSKU1\tPaste one\t1\t10\t12\t12\tCat\tpiece\tTax\n8902\tSKU2\tPaste two\t2\t20\t24\t24\tCat\tpiece\tTax',
      },
    };
    fifth.find('input[data-col="barcode"]').trigger(event);

    const sixth = $('#po_intake_rows tr').eq(5);
    assert.equal(sixth.find('input[data-col="name"]').val(), 'Paste two');
    assert.equal(sixth.find('input[data-col="cost_price"]').val(), '20', 'the pasted value lands exactly');
    assert.equal(sixth.find('input[data-col="cost_price"]').attr('data-carried'), undefined,
      'pasted prices are operator data, never marked as carry-forward prefill');
    const seventhPaste = $.Event('paste');
    seventhPaste.originalEvent = {
      preventDefault: () => {},
      clipboardData: { getData: () => '8903\tSKU3\tOverwrite paste\t3\t30\t35\t35\tCat\tpiece\tTax\n8904\tSKU4\tShort paste\t4' },
    };
    sixth.find('input[data-col="barcode"]').trigger(seventhPaste);
    const seventh = $('#po_intake_rows tr').eq(6);
    assert.equal(seventh.find('input[data-col="cost_price"]').val(), '',
      'a new paste-overflow row with no pasted price is not silently prefilled');
  } finally { dom.window.close(); }
});

test('PI-018: quick typed mode shows MRP as a visible editable price column', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    assert.equal(PosnicPro.purchaseIntake._state.mode, 'quick', 'typed mode is the default');
    const head = $('#po_intake_grid thead th').filter(function () { return $(this).text().trim() === 'MRP'; });
    assert.ok(head.length, 'the MRP header exists');
    assert.equal(head.attr('data-quick-optional'), undefined, 'the MRP header is not hidden in quick mode');
    const cell = $('#po_intake_rows tr').first().find('input[data-col="mrp_price"]');
    assert.ok(cell.length, 'the MRP input exists');
    assert.equal(cell.closest('td').attr('data-quick-optional'), undefined,
      'the MRP cell is not hidden in quick mode - carry-forward has somewhere visible to land');
    /* Optional columns stay optional: only genuinely secondary columns hide. */
    assert.equal($('#po_intake_rows tr').first().find('input[data-col="category"]').closest('td').attr('data-quick-optional'), '1',
      'category stays hidden in quick mode');
  } finally { dom.window.close(); }
});

test('PI-018: Enter navigation in typed mode walks the MRP cell in the price pass', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    const row = $('#po_intake_rows tr').eq(0);
    row.find('input[data-col="quantity"]').val('1');
    row.find('input[data-col="cost_price"]').val('100');
    row.find('input[data-col="selling_price"]').val('150');
    const mrp = row.find('input[data-col="mrp_price"]');
    mrp.val('180');
    /* Enter from selling must reach MRP before sprouting the next row: the
       visible order is cost, selling, MRP and the walk follows it. */
    const event = $.Event('keydown');
    event.key = 'Enter';
    row.find('input[data-col="selling_price"]').trigger(event);
    assert.equal(dom.window.document.activeElement, mrp[0],
      'Enter from selling lands in the MRP cell, not past it');
  } finally { dom.window.close(); }
});

test('PI-019: a committed batch collapses behind an unmistakable read-only banner', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['890', 'SKU1', 'Tata Salt', '24', '24', '28', '30', 'Grocery', 'piece', 'GST 5%']);
    PosnicPro.purchaseIntake.review();
    PosnicPro.purchaseIntake.commit();
    const wrap = $('#po_intake_grid_wrap');
    /* jsdom has no layout, so visibility is read off the inline display the
       hide/show calls write - the same state a browser renders. */
    assert.equal(wrap[0].style.display, 'none', 'the committed grid is collapsed by default');
    const banner = $('#po_intake_committed_banner');
    assert.ok(banner.length, 'the committed banner exists');
    assert.match(banner.text(), /read-only/i, 'the banner says read-only');
    assert.match(banner.text(), /cannot be edited/i, 'the banner says the rows cannot be edited');
    /* Re-open-for-review survives: one deliberate click expands the rows,
       and they are still read-only evidence. */
    banner.find('button').trigger('click');
    assert.notEqual(wrap[0].style.display, 'none', 'the toggle expands the committed rows for review');
    assert.equal($('#po_intake_rows input').first().prop('readonly'), true, 'expanded rows stay read-only');
    banner.find('button').trigger('click');
    assert.equal(wrap[0].style.display, 'none', 'and collapses again');
    /* Starting a new batch restores an editable grid and drops the banner. */
    PosnicPro.purchaseIntake.clearRows();
    assert.equal($('#po_intake_committed_banner').length, 0, 'a new batch clears the banner');
    assert.notEqual(wrap[0].style.display, 'none', 'a new batch shows the grid again');
    assert.equal($('#po_intake_rows input[data-col="name"]').first().prop('readonly'), false,
      'a new batch is editable again');
  } finally { dom.window.close(); }
});

test('a cleared batch restores generation checkboxes to the enabled branch policy', () => {
  const { dom, $, PosnicPro } = boot();
  try {
    dom.window.PosnicIdentifierSettings = {
      cached: () => ({ enabled: true, generate_barcode: true, generate_sku: true }),
      refresh: (done) => done({ enabled: true, generate_barcode: true, generate_sku: true }),
    };
    PosnicPro.purchaseIntake.toggle();
    $('#po_intake_gen_barcode').prop('checked', false).data('genManual', true);
    $('#po_intake_gen_sku').prop('checked', false).data('genManual', true);
    PosnicPro.purchaseIntake.clearRows();
    assert.equal($('#po_intake_gen_barcode').is(':checked'), true,
      'manual batch opt-out does not survive into the next batch');
    assert.equal($('#po_intake_gen_sku').is(':checked'), true);
  } finally {
    dom.window.close();
  }
});

test('review rows wrap long unbroken values inside a fixed table layout', () => {
  const longValue = 'X'.repeat(240);
  const { dom, $, PosnicPro } = boot({
    preview: {
      batch_id: 'pi-long',
      review_token: 'token-long',
      supplier: { status: 'existing', id: 'sup1', name: 'ABC Traders' },
      rows: [{
        row_key: 'r1',
        status: 'error',
        match: { strategy: null, item_id: null, item_name: '', ambiguous: false },
        normalized: { name: longValue, quantity: 1 },
        errors: [{ field: 'barcode', message: longValue }],
        warnings: [],
      }],
      counts: { create: 0, existing: 0, errors: 1, warnings: 0 },
    },
  });
  try {
    PosnicPro.purchaseIntake.toggle();
    PosnicPro.purchaseIntake.addRow(['890', '', longValue, '1', '1', '2', '', '', '', '']);
    PosnicPro.purchaseIntake.review();
    const table = $('#po_intake_review table')[0];
    assert.equal(table.style.tableLayout, 'fixed');
    assert.equal(table.style.width, '100%');
    assert.equal($('#po_intake_review tbody td').eq(0)[0].style.overflowWrap, 'anywhere');
    assert.equal($('#po_intake_review tbody td').eq(2)[0].style.overflowWrap, 'anywhere');
  } finally {
    dom.window.close();
  }
});
