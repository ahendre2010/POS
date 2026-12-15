'use strict';

/*
 * RCP-005 regression tests (GitHub issue #23): the completion-screen print
 * actions must surface a printable receipt and must never close the
 * completion flow or deadlock later prints.
 *
 * The print document path is driven in jsdom with the iframe load and print
 * surface simulated faithfully: a blocking print dialog (Chromium) that
 * never fires afterprint inside the sandboxed frame - the exact deadlock
 * that left every later print click silent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');

function printHarness(options = {}) {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/', runScripts: 'outside-only' });
    const w = dom.window;
    w.$ = w.jQuery = require('jquery')(w);
    const calls = { afterPrint: 0, printInvoked: 0 };
    w.PosnicPro = {
        escapeHtml: (v) => w.$('<i>').text(v).html(),
        local: { get: (key) => key === 'currencySign' ? 'Rs.' : '', set: () => {} },
        i18n: { t: (_key, text) => text },
        BRAND_URL: 'https://www.posnic.com',
        alert: () => {},
        afterPrint: () => { calls.afterPrint += 1; },
        waitForPrintAssets: () => Promise.resolve(),
    };
    w.eval(read('api/src/helpers/sale-payment-summary.js'));
    w.eval(read('api/src/helpers/receipt-design.js'));
    w.eval(read('src/receipt-page-layout.js'));
    w.eval(read('frontend/static/script/js/core/receipt-designer.js'));
    const engine = w.PosnicPro.receiptDesigner;
    const design = {
        version: 1, defaultFormat: '80',
        layouts: {
            '80': { fontSize: 12, blocks: [{ id: 'b1', type: 'store', align: 'center' }, { id: 'b2', type: 'items' }, { id: 'b3', type: 'totals' }] },
        },
    };
    const sale = {
        receipt_designs: design, sales_id: 'S1', created_date: '19/09/2026',
        items: [{ item_name: 'Cotton Shirt', item_price: 475.24, item_quantity: 1, item_unit: 'qty', total_amount: 475.24 }],
        items_subtotal: 475.24, items_total: 499, tax: 23.76,
        payment_mode: 'Cash', payment_status: 'Paid', partial_check: false, partial_balance: 499, payment_pending: 0,
    };
    /* Drive the print iframe the way Chromium does: the load event fires,
       print() blocks while the dialog is up, and afterprint inside the
       sandboxed frame may never arrive at all. */
    function driveFrames() {
        /* jsdom never navigates a srcdoc frame on its own in this harness, so
           the print surface's load event is fired the way the browser fires it
           once the frame document is ready. print() itself is the browser's
           modal dialog - a no-op here, and crucially no afterprint ever
           follows, reproducing the deadlock condition. */
        w.document.querySelectorAll('iframe[title="Receipt print"]').forEach((frame) => {
            if (frame.__driven) return;
            frame.__driven = true;
            w.$(frame).trigger('load');
        });
    }
    return { dom, w, engine, sale, calls, driveFrames };
}

const flushAsync = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

test('RCP-005: a print whose afterprint never fires still settles, so later prints are not deadlocked', async (t) => {
    const { dom, w, engine, sale, driveFrames } = printHarness();
    try {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        let settled = false;
        const pending = engine.printSale(sale, '80', false, { propagateFailure: true }).then((result) => {
            settled = true;
            return result;
        });
        await flushAsync(); /* the frame mounts inside printSale's promise chain */
        driveFrames();
        assert.equal(settled, false, 'the print is still in flight before the dialog settles');
        /* afterprint never arrives (the sandboxed-frame deadlock); time passing
           must settle the print anyway instead of hanging the sale forever. */
        t.mock.timers.tick(30000);
        await flushAsync();
        const result = await pending;
        assert.equal(settled, true, 'the print promise settles even without afterprint');
        assert.ok(result && result.success, 'the print reports success');
        /* The guard released: a later print action prints again. */
        let secondSettled = false;
        const second = engine.printSale(sale, '80', false, { propagateFailure: true }).then((out) => {
            secondSettled = true;
            return out;
        });
        await flushAsync();
        driveFrames();
        t.mock.timers.tick(30000);
        await flushAsync();
        await second;
        assert.equal(secondSettled, true, 'a later print action is not swallowed by the active-sale guard');
    } finally { dom.window.close(); }
});

test('RCP-005: a workspace-preserving print never invokes afterPrint, an ordinary print does', async (t) => {
    const { dom, w, engine, sale, calls, driveFrames } = printHarness();
    try {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const first = engine.printSale(sale, '80', false, { preserveWorkspace: true, propagateFailure: true });
        await flushAsync();
        driveFrames();
        t.mock.timers.tick(30000);
        await flushAsync();
        await first;
        assert.equal(calls.afterPrint, 0, 'the completion-panel print leaves the workspace exactly where it was');

        const second = engine.printSale(sale, '80', false, { propagateFailure: true });
        await flushAsync();
        driveFrames();
        t.mock.timers.tick(30000);
        await flushAsync();
        await second;
        assert.equal(calls.afterPrint, 1, 'other print flows keep the upstream reset behavior');
    } finally { dom.window.close(); }
});

test('RCP-005: the completion-panel print buttons pass the preserving options through the view', () => {
    /* The click handlers themselves are wiring: a regression here silently
       re-closes the flow, so the exact call shape is pinned. */
    const sales = read('frontend/static/script/js/modules/js/sales.js');
    assert.match(sales, /printSale\(saleId, 'sale', false, undefined, \{ preserveWorkspace: true \}\)/,
        'the main completion print button preserves the workspace');
    assert.match(sales, /printSale\(id, 'sale', false, layout, \{ preserveWorkspace: true \}\)/,
        'the thermal and A4 paper choices preserve the workspace');
    const view = read('frontend/static/script/js/modules/js/sales_view.js');
    assert.match(view, /printSale: function \(id, name, isKotHistoryPrint, layoutOverride, printOptions\)/,
        'the view print entry accepts the print options');
    assert.match(view, /receiptDesigner\.printSale\(data, PosnicPro\.sales\.view\._layoutOverride, !!isKotHistoryPrint, printOptions\)/,
        'and hands them to the designer print');
});
