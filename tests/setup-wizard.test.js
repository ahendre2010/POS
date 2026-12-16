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
      suggestedSkuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}',
      subcategories: [
        {
          id: 'inner-wear',
          label: 'Inner Wear',
          categories: ['Inner Wear'],
          itemTypeCount: 7,
          itemTypes: [{ name: 'Bra', code: 'BRA', variantFields: ['brand', 'size', 'colour'], hsn: '6212', gstRule: 'apparel-threshold' }],
        },
        {
          id: 'readymade-store',
          label: 'Readymade Store',
          categories: ['Readymade'],
          itemTypeCount: 6,
          itemTypes: [{ name: 'Shirt', code: 'SHT', variantFields: ['brand', 'size', 'colour'], hsn: '6205', gstRule: 'apparel-threshold' }],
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
    /* The reference dropdowns read the same anonymous setting/getJSON*
       endpoints the business settings page uses. */
    'getJSONCountry?name=countries': {
      status: 200,
      json: {
        type: 'success',
        data: {
          countries: [
            { value: 'India', id: 101, sortname: 'IN' },
            { value: 'Singapore', id: 196, sortname: 'SG' },
            { value: 'United States', id: 231, sortname: 'US' },
          ],
        },
      },
    },
    'getJSONCountry?name=country_currency': {
      status: 200,
      json: { type: 'success', data: { _comment: 'test map', IN: 'INR', SG: 'SGD', US: 'USD' } },
    },
    'getJSONState?id=101': {
      status: 200,
      json: { success: true, data: { stateJsonArray: ['Tamil Nadu', 'Kerala'], countrySortName: 'IN' } },
    },
    'getJSONState?id=196': {
      status: 200,
      json: { success: true, data: { stateJsonArray: ['Central Region', 'North Region'], countrySortName: 'SG' } },
    },
    'getJSONCurrency': {
      status: 200,
      json: {
        type: 'success',
        data: {
          currency: [
            { id: 1, value: 'India Rupee / INR or ₹', text: 'INR', symbol: '₹' },
            { id: 2, value: 'Singapore Dollar / SGD or $', text: 'SGD', symbol: '$' },
            { id: 3, value: 'United States Dollar / USD or $', text: 'USD', symbol: '$' },
          ],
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
    /* The wizard reflects the server's CSRF token off every response header
       (SW-009), so the mock must answer headers.get like a real Response. */
    const headers = { get: () => null };
    if (!answer) return { status: 404, headers, json: async () => null };
    return {
      status: answer.status,
      headers,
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
    const verticalSummary = verticals[0].querySelector('summary');
    assert.match(verticalSummary.textContent, /Garment/);
    assert.equal(verticalSummary.tagName, 'SUMMARY', 'the keyboard-operable native disclosure control');
    assert.ok(verticalSummary.classList.contains('catalog-tree-summary'));
    assert.ok(verticalSummary.firstElementChild.classList.contains('tree-disclosure'),
      'the arrow is the first inline cell of the row it expands');
    assert.equal(verticalSummary.firstElementChild.getAttribute('aria-hidden'), 'true');
    /* expanding the vertical reveals the subcategory disclosures */
    verticals[0].open = true;
    const subs = verticals[0].querySelectorAll('details.sub-details');
    assert.equal(subs.length, 2, 'two subcategories under garment');
    const subSummary = subs[0].querySelector('summary');
    assert.ok(subSummary.firstElementChild.classList.contains('tree-disclosure'),
      'subcategory arrow is inline before its checkbox row');
    assert.ok(subSummary.querySelector('.sub input[type=checkbox]'), 'checkbox remains inside the same row');
    assert.equal(subSummary.firstElementChild.nextElementSibling, subSummary.querySelector('.sub'),
      'nothing floats above or outside the row between arrow and label');
    subSummary.firstElementChild.click();
    assert.equal(subs[0].open, true, 'clicking the leading arrow expands its own row');
    subSummary.firstElementChild.click();
    assert.equal(subs[0].open, false, 'and collapses it again');
    /* expanding a subcategory shows its item types with HSN and GST hints */
    subs[0].open = true;
    const body = subs[0].querySelector('.sub-detail-body');
    assert.match(body.textContent, /Bra \(BRA\)/);
    assert.match(body.textContent, /HSN 6212/);
    assert.match(body.textContent, /apparel-threshold/);
  } finally { window.close(); }
});

test('the shared catalog-tree stylesheet keeps arrows inline and marks open state', () => {
  const css = fs.readFileSync(path.join(ROOT, 'frontend/static/style/css/modules/catalog-tree.css'), 'utf8');
  assert.ok(css.includes('display: flex;'), 'summary rows are flex rows');
  assert.ok(css.includes('align-items: center;'), 'arrow, checkbox and label share one centre line');
  assert.ok(css.includes('details[open] > summary.catalog-tree-summary > .tree-disclosure'),
    'open state has its own visual rotation');
  assert.ok(css.includes('transform: rotate(90deg);'), 'collapsed and expanded arrows differ');
  assert.ok(css.includes('padding-left: 18px;'), 'item-type bullets stay indented under the subcategory');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/pages_css_js_map.json'), 'utf8'));
  const asset = 'static/style/css/modules/catalog-tree.css';
  assert.ok(manifest.setup.css.includes(asset), 'the first-run wizard bundle loads it');
  assert.ok(manifest.dashboard.css.includes(asset), 'the settings bundle loads it');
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

test('the vertical checkbox cascades over its subcategories without becoming a selection itself', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    /* QA round-5 added a bulk gesture per vertical. It must fan out to the
       leaf boxes - the seed only understands subcategories - and must never
       join the payload itself. */
    const cascade = d.querySelector('#sw_catalog input.vertical-cascade[aria-label="Garment & Apparel Stores"]');
    assert.ok(cascade, 'one cascade box per vertical');
    /* A bare checkbox reports the default value 'on'; what makes the
       cascade unselectable is the missing data-vertical leaf marker, so
       selectedCategories never picks it up. */
    assert.ok(!cascade.hasAttribute('data-vertical'), 'the cascade is not a leaf selection');
    assert.ok(!window.PosnicSetup.selectedCategories().includes('on'), 'the gesture itself never enters the payload');
    cascade.click();
    assert.deepEqual(window.PosnicSetup.selectedCategories().sort(), ['inner-wear', 'readymade-store'],
      'checking the vertical checks every subcategory beneath it');
    cascade.click();
    assert.deepEqual(window.PosnicSetup.selectedCategories(), [], 'and clears them again');
    /* A partial pick mirrors back as indeterminate, not checked. */
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    assert.equal(cascade.indeterminate, true, 'a partial pick is neither all-on nor all-off');
    assert.equal(cascade.checked, false);
    d.querySelector('#sw_catalog input[type=checkbox][value="readymade-store"]').click();
    assert.equal(cascade.checked, true, 'all-on mirrors back as checked');
    assert.equal(cascade.indeterminate, false);
    /* The cascade gesture does not toggle the disclosure it lives in. */
    const group = cascade.closest('details.vertical');
    assert.equal(group.open, false, 'disclosure untouched by the bulk gesture');
  } finally { window.close(); }
});

test('one business SKU editor has a live example and adopts the vertical suggestion until edited', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    assert.equal(d.querySelectorAll('#sw_catalog .sku-scheme-input').length, 0,
      'subcategory rows no longer carry repeated inline scheme editors');
    const input = d.getElementById('sw_sku_default');
    assert.ok(input, 'one business-level editor');
    assert.equal(input.value, '{type}-{seq:4}', 'catalog default before a business is chosen');
    assert.match(d.getElementById('sw_sku_example').textContent, /BRA-0001/);
    input.value = '{type}-{seq:5}';
    input.dispatchEvent(new window.Event('input'));
    assert.match(d.getElementById('sw_sku_example').textContent, /BRA-00001/, 'the example follows edits');
    input.value = '{type}-{seq:4}';
    input.dispatchEvent(new window.Event('input'));
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    assert.equal(input.value, '{type}-{seq:4}', 'an operator edit is never overwritten by the suggestion');
  } finally { window.close(); }
});

test('an untouched business default adopts the apparel brand/colour/size suggestion', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    const input = d.getElementById('sw_sku_default');
    assert.equal(input.value, '{type}-{brand}-{colour}-{size}-{seq:3}');
    assert.match(d.getElementById('sw_sku_example').textContent, /BRA-BRND-BL-38-001/,
      'the live example makes the universal brand segment visible');
  } finally { window.close(); }
});

test('the advanced affordance adds, replaces and removes subcategory overrides', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    const select = d.getElementById('sw_override_subcategory');
    assert.equal(select.value, 'inner-wear', 'selected subcategory is offered');
    assert.equal(d.getElementById('sw_override_template').value, '{type}-{brand}-{colour}-{size}-{seq:3}',
      'the vertical suggestion seeds the exception editor');
    d.getElementById('sw_override_template').value = '{type}-{size}-{seq:4}';
    d.getElementById('sw_override_add').click();
    assert.deepEqual(window.PosnicSetup.collectSchemeOverrides(), {
      'inner-wear': '{type}-{size}-{seq:4}',
    });
    const row = d.querySelector('.sku-override-row[data-subcategory="inner-wear"]');
    assert.match(row.textContent, /Inner Wear/);
    /* re-adding replaces rather than duplicating */
    d.getElementById('sw_override_template').value = '{type}-{colour}-{seq:4}';
    d.getElementById('sw_override_add').click();
    assert.equal(d.querySelectorAll('.sku-override-row[data-subcategory="inner-wear"]').length, 1);
    assert.deepEqual(window.PosnicSetup.collectSchemeOverrides(), {
      'inner-wear': '{type}-{colour}-{seq:4}',
    });
    d.querySelector('.sku-override-row[data-subcategory="inner-wear"]').remove();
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
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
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
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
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

test('Enter on the receipt step advances the wizard and never posts the installer', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    window.PosnicSetup.showStep(4);
    const header = d.getElementById('sw_header');
    header.focus();
    header.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.ok(d.querySelector('.setup-step[data-step="5"]').classList.contains('active'),
      'Enter behaves like Next on the optional receipt step');
    assert.equal(requests.filter((r) => r.url.includes('api/install/wizard')).length, 0,
      'no implicit one-shot install');
    /* Belt and braces: even a submit event reaching the form before Finish
       is swallowed rather than interpreted as informed consent. */
    window.PosnicSetup.showStep(4);
    await window.PosnicSetup.submit();
    assert.equal(requests.filter((r) => r.url.includes('api/install/wizard')).length, 0,
      'submit handler itself refuses a pre-review install');
  } finally { window.close(); }
});

test('the finish review uses operator-facing singular and paper labels', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    d.getElementById('sw_paper').value = 'a4';
    window.PosnicSetup.showStep(5);
    const review = d.getElementById('sw_review').textContent;
    assert.match(review, /1 business category(?!s)/);
    assert.match(review, /Receipt paper: A4 sheet/);
    assert.ok(!/Receipt paper: a4/.test(review), 'internal option values stay out of the review');
  } finally { window.close(); }
});

test('submit posts the full wizard payload once, with a stable setup_id', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    d.getElementById('sw_shop_gstin').value = '22AAAAA0000A1Z5';
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    d.getElementById('sw_header').value = 'Corner Textiles';
    /* add one explicit subcategory exception so the payload carries it */
    d.getElementById('sw_override_template').value = '{type}-{size}-{seq:4}';
    d.getElementById('sw_override_add').click();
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
    assert.equal(body.skuSchemeDefault, '{type}-{brand}-{colour}-{size}-{seq:3}',
      'the one business-level pattern travels separately');
    assert.deepEqual(body.skuSchemeOverrides, { 'inner-wear': '{type}-{size}-{seq:4}' },
      'the added template travels as an explicit subcategory override');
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
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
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

function pickCountry(window, name) {
  const d = window.document;
  const select = d.getElementById('sw_shop_country');
  select.value = name;
  select.dispatchEvent(new window.Event('change'));
}

test('the country dropdown loads from the same reference endpoint as business settings', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    const select = d.getElementById('sw_shop_country');
    assert.equal(select.tagName, 'SELECT', 'a dropdown, not a text input');
    assert.ok(select.options.length >= 4, 'empty choice plus the three countries');
    assert.ok(requests.some((r) => r.url.includes('api/setting/getJSONCountry?name=countries')),
      'loaded from the shared reference endpoint');
    const india = Array.from(select.options).find((o) => o.value === 'India');
    assert.ok(india, 'India is an option');
    assert.equal(india.getAttribute('data-country-id'), '101', 'wizard payload id');
    assert.equal(india.getAttribute('data-setting-id'), '101', 'the attribute settings.js keys on');
    assert.equal(india.getAttribute('data-sortname'), 'IN', 'ISO code for currency resolution');
  } finally { window.close(); }
});

test('state and currency are dropdowns fed by the reference endpoints', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    assert.equal(d.getElementById('sw_shop_state').tagName, 'SELECT');
    assert.equal(d.getElementById('sw_shop_currency').tagName, 'SELECT');
    assert.ok(requests.some((r) => r.url.includes('api/setting/getJSONCurrency')));
    const codes = Array.from(d.getElementById('sw_shop_currency').options).map((o) => o.value);
    assert.ok(codes.includes('INR') && codes.includes('SGD') && codes.includes('USD'),
      'the ISO-4217 code is the option value - what the install API expects');
  } finally { window.close(); }
});

test('changing country repopulates the state dropdown and clears the previous selection', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    pickCountry(window, 'India');
    await flush();
    const state = d.getElementById('sw_shop_state');
    let names = Array.from(state.options).map((o) => o.value);
    assert.ok(names.includes('Tamil Nadu') && names.includes('Kerala'), 'Indian states loaded');
    state.value = 'Tamil Nadu';
    assert.equal(state.value, 'Tamil Nadu');
    /* Switch country: the Tamil Nadu pick must not survive under Singapore. */
    pickCountry(window, 'Singapore');
    /* The selection is cleared immediately, before the new answer arrives. */
    assert.equal(state.value, '', 'previous state cleared on country change');
    await flush();
    names = Array.from(state.options).map((o) => o.value);
    assert.ok(names.includes('Central Region'), 'Singapore regions loaded');
    assert.ok(!names.includes('Tamil Nadu'), 'no states of the old country left');
    assert.equal(state.value, '', 'nothing pre-selected in the new country');
    /* Clearing the country empties the state list too. */
    pickCountry(window, '');
    await flush();
    assert.equal(Array.from(state.options).filter((o) => o.value).length, 0, 'no country, no states');
  } finally { window.close(); }
});

test('currency auto-selects the country default but stays overridable', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    const currency = d.getElementById('sw_shop_currency');
    assert.equal(currency.value, '', 'no default before a country is chosen');
    pickCountry(window, 'India');
    await flush();
    assert.equal(currency.value, 'INR', 'INR auto-selected with India');
    /* The operator's own pick is never touched afterwards. */
    currency.value = 'USD';
    currency.dispatchEvent(new window.Event('change'));
    await flush();
    assert.equal(currency.value, 'USD', 'manual override survives');
    /* Changing the COUNTRY again re-derives the default, as it should. */
    pickCountry(window, 'Singapore');
    await flush();
    assert.equal(currency.value, 'SGD', 'SGD auto-selected with Singapore');
  } finally { window.close(); }
});

test('the submit payload carries the dropdown-derived country_id, state and currency', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    pickCountry(window, 'India');
    await flush();
    d.getElementById('sw_shop_state').value = 'Tamil Nadu';
    d.querySelector('#sw_catalog input[type=checkbox][value="inner-wear"]').click();
    window.PosnicSetup.showStep(5);
    await window.PosnicSetup.submit();
    const posts = requests.filter((r) => r.url.includes('api/install/wizard'));
    const body = JSON.parse(posts[0].options.body);
    assert.equal(body.shop.country, 'India');
    assert.equal(body.shop.country_id, '101', 'the dropdown id, not the name');
    assert.equal(body.shop.state, 'Tamil Nadu', 'the dropdown state');
    assert.equal(body.shop.currency, 'INR', 'the auto-selected ISO code');
  } finally { window.close(); }
});
