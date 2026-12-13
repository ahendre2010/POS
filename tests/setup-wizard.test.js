'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * Drive the first-run setup wizard in a real DOM.
 *
 * The markup is the shipped setup.html and the shipped wizard module, so a
 * renamed id or a dropped step fails here rather than in front of somebody
 * unpacking their shop. Only the network is stubbed; every request is
 * captured so the submit payload can be checked field by field against the
 * documented wizard contract.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/setup.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/setup-wizard.js');

const CATALOG = {
  version: 1,
  defaultSkuScheme: '{type}-{seq:4}',
  verticals: [
    {
      id: 'garment-apparel',
      label: 'Garment & Apparel Stores',
      subcategories: [
        {
          id: 'inner-wear',
          label: 'Inner Wear',
          categories: ['Inner Wear'],
          itemTypeCount: 7,
          skuScheme: '{type}-{colour}-{size}-{seq:3}',
          itemTypes: [{ name: 'Bra', code: 'BRA', variantFields: ['size', 'colour'], hsn: '6212', gstRule: 'apparel-threshold' }],
        },
        {
          id: 'readymade-store',
          label: 'Readymade Store',
          categories: ['Readymade'],
          itemTypeCount: 6,
          skuScheme: '{type}-{colour}-{size}-{seq:3}',
          itemTypes: [{ name: 'Shirt', code: 'SHT', variantFields: ['size', 'colour'], hsn: '6105', gstRule: 'apparel-threshold' }],
        },
      ],
    },
    {
      id: 'footwear',
      label: 'Footwear Stores',
      subcategories: [
        {
          id: 'footwear-store',
          label: 'Footwear Store',
          categories: ['Footwear'],
          itemTypeCount: 5,
          skuScheme: '{type}-{brand}-{size}-{seq:3}',
          itemTypes: [{ name: 'Shoe', code: 'SHO', variantFields: ['size'] }],
        },
      ],
    },
  ],
};

function boot(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body>' + extractBody() + '</body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost:5555/setup.html',
  });
  const { window } = dom;
  window.API_URL = 'http://localhost:5555/';

  const requests = [];
  const answers = {
    'api/install/status': { status: 200, json: { type: 'success', data: options.status || { users: 0, needsSetup: true } } },
    'api/install/bootstrap-credentials': options.bootstrap === undefined
      ? { status: 200, json: { type: 'success', data: { key: 'k', secret: 's' } } }
      : options.bootstrap,
    'api/install/catalog': { status: 200, json: { type: 'success', data: CATALOG } },
    'api/install/wizard': options.wizardAnswer || {
      status: 200,
      json: {
        type: 'success',
        message: 'Your shop is ready.',
        data: {
          username: 'ashaowner',
          recoveryCodes: ['AAAA-BBBB-CCCC-DDDD', 'EEEE-FFFF-0000-1111'],
          recoveryAccount: 'asha@example.invalid',
          catalog: { itemTypes: 7 },
        },
      },
    },
    'static/json/countries.json': {
      status: 200,
      json: { countries: [{ value: 'India', id: 101 }, { value: 'Singapore', id: 196 }] },
      raw: true,
    },
  };
  window.fetch = async (url, opts) => {
    const key = Object.keys(answers).find((k) => String(url).includes(k));
    requests.push({ url: String(url), options: opts });
    const answer = key ? answers[key] : null;
    if (!answer) return { status: 404, json: async () => null };
    return {
      status: answer.status,
      json: async () => answer.json,
    };
  };

  new window.Function('window', 'document', fs.readFileSync(MODULE, 'utf8'))(window, window.document);
  return { dom, window, requests };
}

/* The wizard markup without its inline boot <script>s - the module under
   test is loaded by the harness instead. */
function extractBody() {
  const html = fs.readFileSync(PAGE, 'utf8');
  const body = html.slice(html.indexOf('<body'), html.indexOf('</body>'));
  return body
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<link[^>]*>/g, '')
    .replace(/<img/, '<img alt=""');
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function fillOwner(window) {
  const d = window.document;
  d.getElementById('sw_shop_name').value = 'Corner Textiles';
  d.getElementById('sw_username').value = 'ashaowner';
  d.getElementById('sw_email').value = 'asha@example.invalid';
  d.getElementById('sw_password').value = 'Owner!pass194';
  d.getElementById('sw_password_confirm').value = 'Owner!pass194';
}

test('the wizard page has all five steps and boots into step 1 when setup is needed', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    assert.equal(d.querySelectorAll('.setup-step').length, 5, 'five steps - the SKU review merged into the catalog step');
    assert.ok(d.querySelector('.setup-step[data-step="1"]').classList.contains('active'));
    assert.equal(d.getElementById('setup_form').style.display, '', 'form shown');
    /* categories arrived from the unauthenticated catalog endpoint */
    assert.ok(d.querySelectorAll('#sw_catalog input[type=checkbox]').length >= 3);
  } finally { window.close(); }
});

test('the catalog tree expands verticals to subcategories and subcategories to item types', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    /* verticals are collapsed disclosures */
    const verticals = d.querySelectorAll('#sw_catalog details.vertical');
    assert.ok(verticals.length >= 2, 'one disclosure per vertical');
    assert.equal(verticals[0].open, false, 'collapsed until expanded');
    assert.match(verticals[0].querySelector('summary').textContent, /Garment/);
    /* expanding the vertical reveals the subcategory disclosures */
    verticals[0].open = true;
    const subs = verticals[0].querySelectorAll('details.sub-details');
    assert.equal(subs.length, 2, 'two subcategories under garment');
    /* expanding a subcategory shows its item types with HSN and GST hints */
    subs[0].open = true;
    const body = subs[0].querySelector('.sub-detail-body');
    assert.match(body.textContent, /Bra \(BRA\)/);
    assert.match(body.textContent, /HSN 6212/);
    assert.match(body.textContent, /apparel-threshold/);
  } finally { window.close(); }
});

test('expanding is purely presentational - the subcategory checkbox still selects', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    const box = d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]');
    assert.ok(box, 'checkbox keyed on the subcategory id');
    box.click();
    assert.deepEqual(window.PosnicSetup.selectedCategories(), ['inner-wear']);
    /* clicking the checkbox did not toggle the disclosure open */
    const subDetails = box.closest('details.sub-details');
    assert.equal(subDetails.open, false, 'disclosure untouched by selection');
  } finally { window.close(); }
});

test('each subcategory shows its SKU scheme inline, editable, prefilled with the catalog default', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    const inputs = d.querySelectorAll('#sw_catalog .sku-scheme-input');
    assert.ok(inputs.length >= 3, 'one scheme input per subcategory');
    const inner = d.querySelector('.sku-scheme-input[data-subcategory="inner-wear"]');
    assert.equal(inner.value, '{type}-{colour}-{size}-{seq:3}', 'prefilled with the default');
    assert.equal(inner.getAttribute('data-default'), '{type}-{colour}-{size}-{seq:3}');
    /* untouched inputs send no override */
    assert.deepEqual(window.PosnicSetup.collectSchemeOverrides(), {});
    /* editing a SELECTED subcategory's template produces an override */
    inner.value = '{type}-{size}-{seq:4}';
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    assert.deepEqual(window.PosnicSetup.collectSchemeOverrides(), {
      'inner-wear': '{type}-{size}-{seq:4}',
    });
    /* an edited but UNSELECTED subcategory sends nothing */
    const shoe = d.querySelector('.sku-scheme-input[data-subcategory="footwear-store"]');
    shoe.value = '{type}-{seq:5}';
    assert.deepEqual(window.PosnicSetup.collectSchemeOverrides(), {
      'inner-wear': '{type}-{size}-{seq:4}',
    }, 'unselected edit ignored');
    /* a blanked input is no override, never an empty template */
    inner.value = '';
    assert.deepEqual(window.PosnicSetup.collectSchemeOverrides(), {});
  } finally { window.close(); }
});

test('a server that already has users never shows the form', async () => {
  const { window } = boot({ status: { users: 2, needsSetup: false } });
  try {
    await flush();
    const d = window.document;
    assert.equal(d.getElementById('setup_already').style.display, '');
    assert.equal(d.getElementById('setup_form').style.display, 'none');
  } finally { window.close(); }
});

test('step 1 requires a shop name before advancing', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    window.PosnicSetup.next();
    assert.ok(d.querySelector('.setup-step[data-step="1"]').classList.contains('active'), 'still on 1');
    assert.ok(d.getElementById('setup_error').textContent.length > 0, 'error shown');
    d.getElementById('sw_shop_name').value = 'Corner Textiles';
    window.PosnicSetup.next();
    assert.ok(d.querySelector('.setup-step[data-step="2"]').classList.contains('active'), 'advanced');
  } finally { window.close(); }
});

test('step 2 rejects mismatched or short passwords and bad email', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    d.getElementById('sw_shop_name').value = 'Corner Textiles';
    window.PosnicSetup.next();
    d.getElementById('sw_username').value = 'ashaowner';
    d.getElementById('sw_email').value = 'not-an-email';
    d.getElementById('sw_password').value = 'Owner!pass194';
    d.getElementById('sw_password_confirm').value = 'Owner!pass194';
    assert.equal(window.PosnicSetup.next(), false, 'bad email blocked');
    d.getElementById('sw_email').value = 'asha@example.invalid';
    d.getElementById('sw_password_confirm').value = 'different!!!';
    assert.equal(window.PosnicSetup.next(), false, 'mismatch blocked');
    d.getElementById('sw_password_confirm').value = 'Owner!pass194';
    d.getElementById('sw_password').value = 'short';
    d.getElementById('sw_password_confirm').value = 'short';
    assert.equal(window.PosnicSetup.next(), false, 'short blocked');
    d.getElementById('sw_password').value = 'Owner!pass194';
    d.getElementById('sw_password_confirm').value = 'Owner!pass194';
    assert.equal(window.PosnicSetup.next(), true, 'valid advances');
  } finally { window.close(); }
});

test('step 3 requires at least one business category', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    window.PosnicSetup.showStep(3);
    assert.equal(window.PosnicSetup.next(), false, 'nothing chosen, no advance');
    d.querySelector('#sw_catalog input[type=checkbox]').click();
    assert.equal(window.PosnicSetup.next(), true, 'one chosen advances');
  } finally { window.close(); }
});

test('step 4 (receipt layout) is skippable and the skip lands on finish', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    window.PosnicSetup.showStep(4);
    assert.equal(d.getElementById('sw_skip').style.display, '', 'skip offered');
    d.getElementById('sw_skip').click();
    assert.ok(d.querySelector('.setup-step[data-step="5"]').classList.contains('active'));
  } finally { window.close(); }
});

test('the shop profile step carries an optional GSTIN input into the payload', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    const gstin = d.getElementById('sw_shop_gstin');
    assert.ok(gstin, 'GSTIN input exists on the shop step');
    assert.equal(gstin.closest('.setup-step').getAttribute('data-step'), '1', 'on the shop profile step');
    assert.equal(gstin.required, false, 'never required');
    fillOwner(window);
    gstin.value = '22AAAAA0000A1Z5';
    d.querySelector('#sw_catalog input[type=checkbox]').click();
    window.PosnicSetup.showStep(5);
    const payload = window.PosnicSetup.collectPayload();
    assert.equal(payload.shop.gstin, '22AAAAA0000A1Z5');
    /* and the finish review mentions it */
    assert.match(d.getElementById('sw_review').textContent, /22AAAAA0000A1Z5/);
  } finally { window.close(); }
});

test('an empty GSTIN never blocks step 1', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    d.getElementById('sw_shop_name').value = 'Corner Textiles';
    d.getElementById('sw_shop_gstin').value = '';
    assert.equal(window.PosnicSetup.next(), true, 'empty gstin advances');
    /* even a malformed one is not the wizard's problem - the server drops
       what it cannot use rather than failing setup over an optional field */
    window.PosnicSetup.showStep(1);
    d.getElementById('sw_shop_gstin').value = 'not-a-gstin';
    assert.equal(window.PosnicSetup.next(), true, 'malformed gstin still advances');
  } finally { window.close(); }
});

test('submit posts the full wizard payload once, with a stable setup_id', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    d.getElementById('sw_shop_gstin').value = '22AAAAA0000A1Z5';
    d.querySelector('#sw_catalog input[type=checkbox]').click();
    d.getElementById('sw_header').value = 'Corner Textiles';
    /* edit the selected subcategory's scheme so the payload carries it */
    const schemeInput = d.querySelector('.sku-scheme-input[data-subcategory="inner-wear"]');
    schemeInput.value = '{type}-{size}-{seq:4}';
    window.PosnicSetup.showStep(5);
    await window.PosnicSetup.submit();
    const posts = requests.filter((r) => r.url.includes('api/install/wizard'));
    assert.equal(posts.length, 1, 'one submit');
    const body = JSON.parse(posts[0].options.body);
    assert.ok(/^setup-/.test(body.setup_id), 'client-generated setup id');
    assert.equal(body.key, 'k');
    assert.equal(body.secret, 's');
    assert.equal(body.shop.name, 'Corner Textiles');
    assert.equal(body.shop.gstin, '22AAAAA0000A1Z5', 'GSTIN travels in the shop block');
    assert.equal(body.admin.username, 'ashaowner');
    assert.equal(body.admin.password, 'Owner!pass194');
    assert.equal(body.admin.password_confirm, 'Owner!pass194');
    assert.deepEqual(body.businessCategories, ['inner-wear']);
    assert.deepEqual(body.skuSchemeOverrides, { 'inner-wear': '{type}-{size}-{seq:4}' },
      'the edited template travels as a per-subcategory override');
    assert.equal(body.printDesign.paper, 'thermal');
    assert.equal(body.printDesign.header, 'Corner Textiles');
    /* recovery codes shown once, and the login link carries the username */
    const codes = d.getElementById('sw_recovery_codes').textContent;
    assert.match(codes, /AAAA-BBBB-CCCC-DDDD/);
    assert.equal(d.getElementById('sw_done').style.display, '');
    assert.match(d.getElementById('sw_goto_login').href, /login\.html\?username=ashaowner/);
    /* the finish button is gone after success - no double-submit path */
    assert.equal(d.getElementById('sw_finish').style.display, 'none');
  } finally { window.close(); }
});

test('a failed submit shows the server message and keeps the finish button', async () => {
  const { window } = boot({
    wizardAnswer: { status: 400, json: { type: 'error', message: 'Choose at least one business subcategory' } },
  });
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    d.querySelector('#sw_catalog input[type=checkbox]').click();
    window.PosnicSetup.showStep(5);
    await window.PosnicSetup.submit();
    assert.match(d.getElementById('setup_error').textContent, /business subcategory/);
    assert.equal(d.getElementById('sw_done').style.display, 'none', 'not done');
    assert.equal(d.getElementById('sw_finish').style.display, '', 'can try again');
  } finally { window.close(); }
});

test('without loopback bootstrap the key and secret fields appear on finish', async () => {
  const { window } = boot({ bootstrap: { status: 403, json: { type: 'error', message: 'refused' } } });
  try {
    await flush();
    const d = window.document;
    assert.equal(d.getElementById('sw_cred_fields').style.display, '', 'manual credentials asked');
  } finally { window.close(); }
});
