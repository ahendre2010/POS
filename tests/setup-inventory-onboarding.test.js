const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * The inventory guide is part of the shipped dashboard checklist, not a
 * separate wizard. These tests drive that shipped markup and module with only
 * the network and permission list stubbed, so route targets, restricted-user
 * visibility, live progress and browser-local dismissal are checked together.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/dashboard.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/dashboard.js');

const ALL_DONE_CHECKS = ['outlet', 'items', 'receipt', 'employees', 'taxes']
  .map((key) => ({ key, done: true }));

function boot({ acl = null, storage = {} } = {}) {
  if (!Object.prototype.hasOwnProperty.call(storage, 'branch_id_set')) storage.branch_id_set = 'branch-test';
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>');
  const $ = require('jquery')(dom.window);
  const access = acl || {
    item: { read: true, write: true },
    supplier: { read: true, write: true },
    receiving: { read: true, write: true },
    sales: { read: true, write: true },
  };

  const PosnicPro = {
    userACL: access,
    aclLoaded: () => true,
    checkAccess: (module, permission) => !!(access[module] && access[module][permission] === true),
    local: {
      get: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null),
      set: (key, value) => { storage[key] = String(value); },
      remove: (key) => { delete storage[key]; },
    },
    i18n: {
      t: (key, english) => english,
      is: () => false,
      change: () => Promise.resolve(),
    },
    alert: () => {},
    authority: { moduleAdmin: () => false },
    HideSideBarModal: () => {},
    escapeHtml: (value) => String(value),
    users: { logoutCheck: () => {} },
    demoSamples: { load: () => {}, paint: () => {}, remove: () => {} },
    get: () => {},
  };

  const quietConsole = { log: () => {}, error: () => {}, warn: () => {} };
  new dom.window.Function('PosnicPro', '$', 'jQuery', 'window', 'document', 'console',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, $, dom.window, dom.window.document, quietConsole);

  return { dom, $, PosnicPro, storage };
}

function render($, PosnicPro, inventory = {}) {
  PosnicPro.dashboard.renderSetupChecklist({ checks: ALL_DONE_CHECKS, inventory });
}

function hrefs($) {
  return $('.inventory-onboarding-step > a').map(function () { return $(this).attr('href'); }).get();
}

test('the guide stays inside the setup checklist and links the inventory sequence to owning flows', () => {
  const { $, PosnicPro } = boot();
  render($, PosnicPro, { items: false, suppliers: false, receiving: false, purchaseOrders: false });

  assert.notStrictEqual($('#setup_checklist_strip')[0].style.display, 'none');
  assert.notStrictEqual($('#inventory_onboarding_guide')[0].style.display, 'none');
  /* The purchase-driven sequence: catalogue -> supplier -> purchase intake
     -> receive -> labels -> scan-back. */
  assert.deepStrictEqual(hrefs($), [
    '#/bulkitems',
    '#/suppliers/new',
    '#/purchaseorders/new',
    '#/receivings/new',
    '#/items',
    '#/sales/new',
  ]);
  assert.strictEqual($('[data-inventory-action="open-labels"]').attr('href'), '#/items');
  assert.strictEqual($('#inventory_onboarding_progress').text(), '0 of 6 done');
});

test('ordinary setup cards still render beside the optional inventory guide', () => {
  const { $, PosnicPro } = boot();
  const checks = ALL_DONE_CHECKS.map((check) => (
    check.key === 'items' ? { key: 'items', done: false } : check
  ));
  PosnicPro.dashboard.renderSetupChecklist({
    checks,
    inventory: { items: false, suppliers: false, receiving: false },
  });

  assert.strictEqual($('#setup_checklist_cards a[href="#/items/new"]').length, 1);
  assert.notStrictEqual($('#inventory_onboarding_guide')[0].style.display, 'none');
});

test('a restricted user is offered only the inventory destinations their ACL allows', () => {
  const { $, PosnicPro } = boot({
    acl: {
      item: { read: true, write: false },
      supplier: { read: false, write: false },
      receiving: { read: false, write: false },
      sales: { read: true, write: false },
    },
  });
  render($, PosnicPro, { items: false, suppliers: false, receiving: false });

  /* item write is missing, so catalogue AND the catalog-writing purchase
     intake step are both hidden - only the read-level label step remains. */
  assert.deepStrictEqual(hrefs($), ['#/items']);
  assert.strictEqual($('.inventory-onboarding-step[data-step="purchase"]').length, 0);
  assert.strictEqual($('.inventory-onboarding-step[data-step="labels"]').length, 1);
  assert.strictEqual($('.inventory-onboarding-step[data-step="labels"] .badge').text(), '5');
  assert.strictEqual($('#inventory_onboarding_progress').text(), '0 of 1 done');
});

test('the receiving link respects the granular goods-receipt gate', () => {
  const { $, PosnicPro } = boot({
    acl: {
      item: { read: true, write: true },
      supplier: { read: true, write: true },
      receiving: { read: true, write: true },
      sales: { read: true, write: true },
      pos: { purchase_receive: false },
    },
  });
  render($, PosnicPro, { items: false, suppliers: false, receiving: false });

  assert.strictEqual($('.inventory-onboarding-step[data-step="receiving"]').length, 0);
  assert.deepStrictEqual(hrefs($), ['#/bulkitems', '#/suppliers/new', '#/items', '#/sales/new']);
});

test('an already stocked shop is not newly nagged about physical checks', () => {
  const { $, PosnicPro } = boot();
  render($, PosnicPro, { items: true, suppliers: true, receiving: true, purchaseOrders: true });

  assert.strictEqual($('#inventory_onboarding_guide')[0].style.display, 'none');
  assert.strictEqual($('#setup_checklist_strip')[0].style.display, 'none');
});

test('catalogue, supplier and receiving progress come from live state rather than clicks', () => {
  const { $, PosnicPro } = boot({
    storage: { 'inventory_onboarding_guide_started:branch-test': 'true' },
  });
  render($, PosnicPro, { items: true, suppliers: true, receiving: true, purchaseOrders: true });

  for (const key of ['catalogue', 'supplier', 'purchase', 'receiving']) {
    assert.strictEqual($(`.inventory-onboarding-step[data-step="${key}"] .icon-check-circle`).length, 1,
      `${key} should be shown complete`);
  }
  assert.strictEqual($('#inventory_onboarding_progress').text(), '4 of 6 done');
  assert.strictEqual($('[data-inventory-guide-done]').length, 2,
    'only test printing and scan-back need an explicit local confirmation');
});

test('the label step uses the existing Items flow and opens its shelf-label wizard', async () => {
  const { dom, PosnicPro } = boot();
  const host = dom.window.document.createElement('div');
  host.id = 'view_print_lable';
  dom.window.document.body.appendChild(host);
  let opened = 0;
  dom.window.PosnicShelfLabels = { open: () => { opened += 1; } };

  PosnicPro.dashboard.openShelfLabelWizard();
  assert.strictEqual(dom.window.location.hash, '#/items');
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.strictEqual(opened, 1);
});

test('physical-step confirmation and guide dismissal persist in browser-local state', () => {
  const { $, PosnicPro, storage } = boot();
  render($, PosnicPro, { items: false, suppliers: false, receiving: false, purchaseOrders: false });
  assert.strictEqual(storage['inventory_onboarding_guide_started:branch-test'], 'true');

  $('[data-inventory-guide-done="labels"]').trigger('click');
  assert.strictEqual(JSON.parse(storage['inventory_onboarding_guide_progress:branch-test']).labels, true);
  assert.strictEqual($('#inventory_onboarding_progress').text(), '1 of 6 done');
  assert.strictEqual($('[data-inventory-guide-done="labels"]').length, 0);
  assert.strictEqual($('[data-inventory-guide-done="scan"]').length, 1);

  PosnicPro.dashboard.dismissInventoryOnboardingGuide();
  assert.strictEqual(storage['inventory_onboarding_guide_dismissed:branch-test'], 'true');
  assert.strictEqual($('#inventory_onboarding_guide')[0].style.display, 'none');

  render($, PosnicPro, { items: false, suppliers: false, receiving: false });
  assert.strictEqual($('#inventory_onboarding_guide')[0].style.display, 'none',
    'a skipped guide must not reappear on the next checklist refresh');

  storage.branch_id_set = 'branch-two';
  render($, PosnicPro, { items: false, suppliers: false, receiving: false });
  assert.notStrictEqual($('#inventory_onboarding_guide')[0].style.display, 'none',
    'skipping one branch must not hide onboarding for another branch on the same till');
});
