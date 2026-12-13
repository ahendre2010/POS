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
          itemTypes: [{ name: 'Bra', code: 'BRA', variantFields: ['size', 'colour'] }],
        },
        {
          id: 'readymade-store',
          label: 'Readymade Store',
          categories: ['Readymade'],
          itemTypeCount: 6,
          skuScheme: '{type}-{colour}-{size}-{seq:3}',
          itemTypes: [{ name: 'Shirt', code: 'SHT', variantFields: ['size', 'colour'] }],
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

test('the wizard page has all six steps and boots into step 1 when setup is needed', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    assert.equal(d.querySelectorAll('.setup-step').length, 6, 'six steps');
    assert.ok(d.querySelector('.setup-step[data-step="1"]').classList.contains('active'));
    assert.equal(d.getElementById('setup_form').style.display, '', 'form shown');
    /* categories arrived from the unauthenticated catalog endpoint */
    assert.ok(d.querySelectorAll('#sw_catalog input[type=checkbox]').length >= 3);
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

test('step 4 shows the recommended SKU schemes read-only for the chosen categories', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    const boxes = d.querySelectorAll('#sw_catalog input[type=checkbox]');
    boxes[0].click();
    window.PosnicSetup.showStep(4);
    const schemes = d.getElementById('sw_schemes').textContent;
    assert.match(schemes, /Inner Wear/);
    assert.match(schemes, /\{type\}-\{colour\}-\{size\}-\{seq:3\}/);
    assert.equal(d.querySelectorAll('#sw_schemes input, #sw_schemes select, #sw_schemes textarea').length, 0,
      'read-only - nothing editable here');
  } finally { window.close(); }
});

test('step 5 is skippable and the skip lands on finish', async () => {
  const { window } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    window.PosnicSetup.showStep(5);
    assert.equal(d.getElementById('sw_skip').style.display, '', 'skip offered');
    d.getElementById('sw_skip').click();
    assert.ok(d.querySelector('.setup-step[data-step="6"]').classList.contains('active'));
  } finally { window.close(); }
});

test('submit posts the full wizard payload once, with a stable setup_id', async () => {
  const { window, requests } = boot();
  try {
    await flush();
    const d = window.document;
    fillOwner(window);
    d.querySelector('#sw_catalog input[type=checkbox]').click();
    d.getElementById('sw_header').value = 'Corner Textiles';
    window.PosnicSetup.showStep(6);
    await window.PosnicSetup.submit();
    const posts = requests.filter((r) => r.url.includes('api/install/wizard'));
    assert.equal(posts.length, 1, 'one submit');
    const body = JSON.parse(posts[0].options.body);
    assert.ok(/^setup-/.test(body.setup_id), 'client-generated setup id');
    assert.equal(body.key, 'k');
    assert.equal(body.secret, 's');
    assert.equal(body.shop.name, 'Corner Textiles');
    assert.equal(body.admin.username, 'ashaowner');
    assert.equal(body.admin.password, 'Owner!pass194');
    assert.equal(body.admin.password_confirm, 'Owner!pass194');
    assert.deepEqual(body.businessCategories, ['inner-wear']);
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
    window.PosnicSetup.showStep(6);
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
