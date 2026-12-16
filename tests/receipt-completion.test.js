'use strict';

/*
 * Receipt completion regression tests: RCP-001, RCP-002, RCP-004 (GitHub issue #37).
 *
 * The sale-completion screen shows the receipt of the sale that just
 * completed - with its line items, its tender type and a truthful payment
 * status - and no internal sentinel value ever reaches customer-facing
 * output. Each test names the requirement it verifies.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const core = read('frontend/static/script/js/core/PosnicPro.js');
const thermal = read('api/src/json/print_standard_html.txt');
const a4 = read('api/src/json/print_a4html.txt');

function till() {
    const dom = new JSDOM('<!doctype html><div id="tender_receipt_preview"></div><ul id="tender_amount_list"></ul>' +
        '<div class="print-modal-body"><span class="print-title">Existing receipt</span></div>' +
        '<div id="tax">30.00</div><span class="tendered_total">1,240.00</span>',
    { url: 'http://localhost/', runScripts: 'outside-only' });
    const win = dom.window;
    const $ = require('jquery')(win);
    win.$ = win.jQuery = $;
    win.eval(read('frontend/static/script/js/jquery.number.min.js'));
    const settings = { currencySign: 'Rs.', printing_size: 'receipt_medium', printing_max_char: '40',
        gst_action: 'disable', print_width: '80', print_type: 'standard' };
    win.PosnicPro = {
        sales: { SaleAction: 'add', charges: [] }, measuredUnits: ['kg', 'g'], baseUrl: 'http://localhost/',
        BRAND_URL: 'https://www.posnic.com',
        local: { get: (key) => settings[key] || '' }, i18n: { t: (_key, fallback) => fallback },
        escapeHtml: (value) => $('<i>').text(value).html(),
        printBarcode: () => assert.fail('Preview generated a sale barcode'),
        printView: () => assert.fail('Preview sent a print job')
    };
    for (const key of ['isMeasuredUnit', 'formatQuantity', 'removeDuplicates', 'textOverflowPrintEllipsis', 'nestedTaxCalculation', 'toggleVisibility']) {
        const start = core.indexOf('    ' + key + ': function');
        const end = core.indexOf('\n    },', start);
        win.eval('PosnicPro.' + key + ' = ' + core.slice(core.indexOf('function', start), end + 6) + ';');
    }
    const view = read('frontend/static/script/js/modules/js/sales_view.js');
    win.eval(view.slice(0, view.indexOf('\n};') + 3));
    win.eval(read('api/src/helpers/sale-payment-summary.js'));
    win.eval(read('api/src/helpers/receipt-design.js'));
    win.eval(read('src/receipt-page-layout.js'));
    win.eval(read('frontend/static/script/js/core/receipt-designer.js'));
    win.eval(read('frontend/static/script/js/core/tender-receipt.js'));
    win.eval(read('frontend/static/script/js/core/receipt-data.js'));
    win.eval(read('frontend/static/script/js/moment.js'));
    const branch = {
        thermal_body_print: thermal, regular_body_print: a4, branch_name: 'My Shop',
        printing_address: 'High Street', branch_gstin_number: '', print_logoimg: false,
        customer_print: true, print_sale_notes: true, header_print: 'default',
        footer_print: 'Thank you for shopping...!',
        print_controls: { a4: { lineitem_qty: 'on', lineitem_total: 'on', lineitem_price: 'off' } }
    };
    const cart = { ...branch, sales_id: '', created_date: '19/09/2026 12:30 AM',
        customer_name: 'Walk-in Customer',
        items: [{ item_name: 'Cotton Shirt', item_price: 475.24, item_quantity: 1,
            item_unit: 'qty', item_discount: 0, item_discount_percentage: 0,
            total_amount: 475.24, tax: 5, tax_type: 'inclusive', tax_fields: [], igst_tax: 0, cgst_tax: 11.88, sgst_tax: 11.88 }],
        items_return: [], items_subtotal: 475.24, items_total: 499, discount: 0,
        tax: 23.76, sale_extra_discount: 0, round_off: 0, charges: [] };
    const completed = Object.assign({}, cart, {
        sales_id: 'S-000001', payment_mode: 'Cash', payment_status: 'Paid',
        partial_check: false, partial_balance: 499, payment_pending: 0
    });
    return { dom, win, $, branch, cart, completed, preview: win.PosnicPro.tenderReceipt, settings };
}

test('RCP-002: the unset-header sentinel default never reaches the receipt, a real header does', () => {
    const { dom, $, branch, cart, preview } = till();
    for (const layout of ['80', 'a4']) {
        const result = $('<div>').html(preview.documentFor(branch, cart, layout));
        assert.equal(result.find('.header-content').text(), '', 'sentinel prints as nothing, layout ' + layout);
        assert.doesNotMatch(result.text(), /^default$|>\s*default\s*</);
    }
    branch.header_print = 'Welcome to our shop';
    for (const layout of ['80', 'a4']) {
        const result = $('<div>').html(preview.documentFor(branch, cart, layout));
        assert.equal(result.find('.header-content').text(), 'Welcome to our shop', 'custom header survives, layout ' + layout);
    }
    dom.window.close();
});

test('RCP-004: a completed sale renders its line items, totals and payment in the preview document', () => {
    const { dom, $, branch, completed, preview } = till();
    const result = $('<div>').html(preview.documentFor(branch, completed, '80'));
    const text = result.text();
    assert.ok(text.includes('Cotton Shirt'), 'line item present');
    assert.ok(!/Total Qty\s*0/.test(text.replace(/\s+/g, ' ')), 'total quantity is not zero');
    assert.ok(result.find('.print-subtotal').text().includes('475.24'), 'sub total present');
    assert.ok(result.find('.print-payment-status').text().includes('Paid'), 'payment status visible');
    assert.ok(result.find('.print-invoice-payment-mode').text().includes('Cash'), 'tender type visible');
    dom.window.close();
});

test('RCP-001: the live cart preview never invents a payment status', () => {
    const { dom, $, branch, cart, preview } = till();
    const result = $('<div>').html(preview.documentFor(branch, cart, '80'));
    assert.equal(result.find('.print-payment-status').filter(function () { return $(this).closest('.row').css('display') !== 'none'; }).length, 0,
        'payment status row hidden before payment');
    assert.doesNotMatch(result.text(), /Paid/);
    dom.window.close();
});

function designerSetup() {
    const dom = new JSDOM('<!doctype html><div></div>', { url: 'http://localhost/', runScripts: 'outside-only' });
    const w = dom.window; w.$ = w.jQuery = require('jquery')(w);
    w.PosnicPro = { escapeHtml: v => w.$('<i>').text(v).html(), local: { get: key => key === 'currencySign' ? 'Rs.' : '', set: () => {} }, i18n: { t: (_key, text) => text }, BRAND_URL: 'https://www.posnic.com' };
    w.eval(read('api/src/helpers/sale-payment-summary.js'));
    w.eval(read('api/src/helpers/receipt-design.js'));
    w.eval(read('src/receipt-page-layout.js'));
    w.eval(read('frontend/static/script/js/core/receipt-designer.js'));
    return { dom, w, engine: w.PosnicPro.receiptDesigner };
}

function designerSale(w, overrides) {
    const branch = { branch_name: 'My Shop', customer_print: false };
    const design = w.PosnicPro.receiptDesigner.defaults(branch);
    return Object.assign({}, branch, {
        receipt_designs: design, sales_id: 'S128', created_date: '19/09/2026',
        items: [{ item_name: 'Cotton Shirt', item_price: 475.24, item_quantity: 1, item_unit: 'qty', total_amount: 475.24 }],
        items_subtotal: 475.24, items_total: 499, tax: 23.76,
        payment_mode: 'Cash', payment_status: 'Paid', partial_check: false, partial_balance: 499, payment_pending: 0
    }, overrides || {});
}

test('RCP-001: designer print of a fully paid sale says Paid with the tender type, on thermal and A4', () => {
    const { dom, w, engine } = designerSetup();
    const sale = designerSale(w);
    for (const format of ['80', 'a4']) {
        const html = engine.render(sale, format, false);
        const text = w.$('<div>').html(html).text();
        assert.ok(/Paid/.test(text), 'Paid visible, format ' + format);
        assert.ok(/Cash/.test(text), 'tender type visible, format ' + format);
    }
    dom.window.close();
});

test('RCP-001: a partially paid sale never says Paid and shows its balance', () => {
    const { dom, w, engine } = designerSetup();
    const sale = designerSale(w, { payment_status: '', partial_check: true, partial_balance: 200, payment_pending: 299 });
    for (const format of ['80', 'a4']) {
        const text = w.$('<div>').html(engine.render(sale, format, false)).text();
        assert.ok(/Partially Paid/.test(text), 'partial status truthful, format ' + format);
        assert.ok(!/Payment Status\s*:?\s*Paid\b/.test(text.replace(/Partially Paid/g, '')), 'never bare Paid');
        assert.ok(/299/.test(text), 'balance due visible');
    }
    dom.window.close();
});

test('RCP-001: a credit sale never says Paid', () => {
    const { dom, w, engine } = designerSetup();
    const sale = designerSale(w, { payment_status: '', partial_check: false, partial_balance: 0, payment_pending: 499 });
    for (const format of ['80', 'a4']) {
        const text = w.$('<div>').html(engine.render(sale, format, false)).text();
        assert.ok(/Unpaid/.test(text), 'credit status truthful, format ' + format);
        assert.doesNotMatch(text, /Paid/);
    }
    dom.window.close();
});

test('RCP-001: the legacy misspelled stored status prints in the language pack spelling', () => {
    const { dom, w, engine } = designerSetup();
    const sale = designerSale(w, { payment_status: 'Partialy Paid', partial_check: true, partial_balance: 200, payment_pending: 299 });
    for (const format of ['80', 'a4']) {
        const text = w.$('<div>').html(engine.render(sale, format, false)).text();
        assert.ok(/Partially Paid/.test(text), 'canonical spelling shown, format ' + format);
        assert.doesNotMatch(text, /Partialy/, 'the stored misspelling never reaches the customer');
    }
    dom.window.close();
});

test('RCP-004: the legacy completion document carries the line items and a truthful status', () => {
    const { dom, $, branch, completed, preview } = till();
    const partial = Object.assign({}, completed, {
        payment_status: 'Partialy Paid', partial_check: 'true', partial_balance: 200, payment_pending: 299
    });
    const result = $('<div>').html(preview.documentFor(branch, partial, '80'));
    const text = result.text();
    assert.ok(text.includes('Cotton Shirt'), 'line items in a partial completion render');
    assert.ok(/Partially Paid/.test(text), 'canonical spelling in the legacy document');
    assert.doesNotMatch(text, /Partialy/);
    dom.window.close();
});

test('RCP-001: a sale still being collected prints no payment status even in the designer', () => {
    const { dom, w, engine } = designerSetup();
    const sale = designerSale(w, { sales_id: '', payment_status: 'Paid' });
    for (const format of ['80', 'a4']) {
        const text = w.$('<div>').html(engine.render(sale, format, true)).text();
        assert.doesNotMatch(text, /Payment Status/);
        assert.doesNotMatch(text, /Paid/);
    }
    dom.window.close();
});
