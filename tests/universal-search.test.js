'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

test('header search resolves action wording, settings and role changes through the normal click path', () => {
  const frontend = path.resolve(__dirname, '../frontend');
  const read = (file) => fs.readFileSync(path.join(frontend, file), 'utf8');
  const dom = new JSDOM(
    read('layouts/header.html') + read('layouts/sidebar.html') + read('modules/settings_write.html'),
    { runScripts: 'outside-only', url: 'http://localhost/dashboard.html' },
  );
  const w = dom.window,
    d = w.document;
  const routes = [];
  w.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  w.hasher = { setHash: (hash) => routes.push(hash) };
  w.PosnicPro = { authority: require('./helpers/ui-authority'),
    local: { get: key => key === 'branch_id_set' ? '1234567890abcdef12345678' : null },
    userACL: {
      sales: { write: true },
      customer: { write: true },
      receiving: { write: true },
      branch: { write: true },
      report: { read: true },
    },
    i18n: { t: (_, s) => s },
    get: (params, done) => {
      if (params.url === 'extensions/v1') done({extensions:[{
        id:'rewards', displayName:'Rewards', searchPages:[
          {target:'ledger', label:'Points history', keywords:['points ledger'], action:'open'},
          {target:'issue', label:'Issue points', keywords:['points'], action:'create'},
        ],
      }]});
    },
    post: () => {},
  };
  w.eval(read('static/script/js/core/command-palette.js'));
  function matches(q) {
    d.getElementById('posnic-header-search').click();
    const input = d.getElementById('cmdk-input');
    input.value = q;
    input.dispatchEvent(new w.Event('input'));
    return [...d.querySelectorAll('#cmdk-list [role=option]')];
  }
  for (const verb of ['add', 'new', 'create'])
    for (const noun of ['sale', 'sales']) {
      matches(verb + ' ' + noun)[0].click();
      assert.equal(routes.at(-1), 'sales/new');
    }
  w.PosnicPro.desktopSettings = { canManageMaintenance: () => true };
  matches('technician access')[0].click();
  assert.equal(routes.at(-1), 'settings/systemstatus');
  w.PosnicPro.desktopSettings.canManageMaintenance = () => false;
  assert.ok(!matches('technician access').some(row => row.textContent.includes('Manage maintenance access')));
  for (const [q, route] of [
    ['sales create', 'sales/new'],
    ['create a client', 'customers/new'],
    ['new purchase', 'receivings/new'],
    ['number format', 'branches/1234567890abcdef12345678/edit'],
    ['configure invoice', 'settings/invoices'],
    ['check cloud access', 'settings/cloudsync'],
  ]) {
    matches(q)[0].click();
    assert.equal(routes.at(-1), route);
  }
  for (const phrase of ['view sales','show sale','list the sales','sales view','open sales history']) {
    const rows = matches(phrase);
    assert.equal(rows.length,1,phrase);
    assert.match(rows[0].textContent,/Sales History/i);
    d.getElementById('cmdk-input').dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter'}));
    assert.equal(routes.at(-1),'sales');
  }
  for (const [phrase,label] of [['view sales report','Sales Report'],['view points ledger','Points history'],['add points','Issue points']]) {
    const rows = matches(phrase);
    assert.equal(rows.length,1,phrase);
    assert.ok(rows[0].textContent.includes(label),phrase);
    w.PosnicPro.palette.close();
  }
  for (const phrase of ['Purchase correction limit', 'Spoilage correction limit', 'Sales return limit']) {
    assert.ok(matches(phrase).some((r) => r.textContent.includes(phrase)), phrase);
    w.PosnicPro.palette.close();
  }
  assert.ok(matches('measurement id').some((r) => /Measurement id/i.test(r.textContent)));
  w.PosnicPro.palette.close();
  for (const [phrase, label] of [
    ['default SKU scheme', 'Business default'],
    ['internal barcode generation', 'Enable internal item identifiers'],
    ['receiving default margin', 'Default margin %'],
    ['receiving pricing mode', 'Pricing mode'],
    ['receiving price rounding', 'Suggestion rounding'],
  ]) {
    assert.ok(matches(phrase).some((r) => r.textContent.includes(label)), phrase);
    w.PosnicPro.palette.close();
  }
  assert.equal(matches('repair legacy SKU').length, 0, 'hidden fresh-shop repair is not offered');
  w.PosnicPro.palette.close();
  d.getElementById('legacy_sku_section').hidden = false;
  assert.ok(matches('repair legacy SKU').some((r) => r.textContent.includes('Review numeric SKUs')), 'eligible repair action');
  w.PosnicPro.palette.close();
  w.PosnicPro.userACL.sales.write = false;
  assert.equal(matches('new sales').length, 0);
  w.PosnicPro.userACL.branch.write = false;
  w.PosnicPro.palette.close();
  assert.ok(!matches('number format').some(row => row.textContent.includes('Number format')));
  w.PosnicPro.palette.close();
  assert.ok(!matches('receiving default margin').some(row => row.textContent.includes('Default margin %')),
    'restricted users do not receive the exact pricing-setting control');
  w.PosnicPro.palette.close();
  assert.ok(!matches('receiving price rounding').some(row => row.textContent.includes('Suggestion rounding')),
    'restricted users do not receive the exact rounding control');
  w.PosnicPro.palette.close();
  const restricted = matches('check cloud access').map(row => row.textContent);
  assert.ok(!restricted.some(label => /Cloud Sync/i.test(label)), restricted.join(', '));
  dom.window.close();
});

test('label designer is discoverable from All and Inventory only with item read access', async()=>{
  const root=path.resolve(__dirname,'../frontend');
  const dom=new JSDOM(fs.readFileSync(path.join(root,'layouts/header.html'),'utf8')+'<div id="view_print_lable"></div>',{runScripts:'outside-only',url:'https://example.test/dashboard.html'});
  const w=dom.window,d=w.document;let opened=0;
  w.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
  w.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
  w.hasher={setHash:hash=>{w.location.hash='#/'+hash;}};
  w.PosnicShelfLabels={open:()=>opened++};
  w.PosnicPro={ authority: require('./helpers/ui-authority'),local:{get:()=>null},userACL:{item:{read:true}},i18n:{t:(_,fallback)=>fallback},get:()=>{},post:()=>{}};
  w.eval(fs.readFileSync(path.join(root,'static/script/js/core/command-palette.js'),'utf8'));
  const search=()=>{d.getElementById('posnic-header-search').click();const input=d.getElementById('cmdk-input');input.value='QR label';input.dispatchEvent(new w.Event('input'));return [...d.querySelectorAll('#cmdk-list [role=option]')];};
  let rows=search();assert.equal(rows.length,1);assert.match(rows[0].textContent,/Print shelf/);
  rows[0].click();await new Promise(r=>setTimeout(r,250));assert.equal(opened,1);assert.equal(w.location.hash,'#/items');
  w.PosnicPro.userACL.item.read=false;rows=search();assert.equal(rows.length,0);
  dom.window.close();
});

test('Business catalog is discoverable through the palette and opens its nested settings tab by clicks', async () => {
  const root = path.resolve(__dirname, '../frontend');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const dom = new JSDOM(
    read('layouts/header.html') + read('modules/settings_write.html'),
    { runScripts: 'outside-only', url: 'https://example.test/dashboard.html' },
  );
  const w = dom.window, d = w.document;
  const routes = [];
  w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  w.hasher = { setHash: (hash) => { routes.push(hash); w.location.hash = '#/' + hash; } };
  /* Bootstrap is not part of this harness: stand in for its pill behaviour
     so the normal click path activates the tab that was clicked. */
  for (const selector of ['a[href="#core-tab-inventory"]', 'a[href="#inv-sub-catalog"]']) {
    d.querySelector(selector).addEventListener('click', function () {
      this.classList.add('active');
    });
  }
  w.PosnicPro = {
    authority: require('./helpers/ui-authority'),
    local: { get: () => null },
    userACL: { branch: { write: true } },
    i18n: { t: (_, fallback) => fallback },
    get: () => {},
    post: () => {},
  };
  w.eval(read('static/script/js/core/command-palette.js'));
  function matches(q) {
    d.getElementById('posnic-header-search').click();
    const input = d.getElementById('cmdk-input');
    input.value = q;
    input.dispatchEvent(new w.Event('input'));
    return [...d.querySelectorAll('#cmdk-list [role=option]')];
  }
  try {
    for (const q of ['Business catalog', 'seed catalog', 'item types', 'catalog seeding']) {
      const rows = matches(q);
      assert.ok(rows.some((row) => row.textContent.includes('Business catalog')), q + ' finds the Business catalog entry');
      w.PosnicPro.palette.close();
    }
    const rows = matches('Business catalog');
    rows.find((row) => row.textContent.includes('Business catalog')).click();
    assert.equal(routes.at(-1), 'settings/general', 'routes to the core settings page');
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(d.querySelector('a[href="#core-tab-inventory"]').classList.contains('active'), 'the Inventory core tab was activated through a click');
    assert.ok(d.querySelector('a[href="#inv-sub-catalog"]').classList.contains('active'), 'the Business catalog nested tab was activated through a click');
    /* Restricted users without branch write permission never see the entry. */
    w.PosnicPro.userACL.branch.write = false;
    w.PosnicPro.palette.close();
    for (const q of ['Business catalog', 'seed catalog']) {
      assert.ok(!matches(q).some((row) => row.textContent.includes('Business catalog')), q + ' is hidden without branch write');
      w.PosnicPro.palette.close();
    }
  } finally { dom.window.close(); }
});

test('SKU schemes and item identifiers open exact nested settings tabs with item-read permission', async () => {
  const root = path.resolve(__dirname, '../frontend');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const dom = new JSDOM(
    read('layouts/header.html') + read('modules/settings_write.html'),
    { runScripts: 'outside-only', url: 'https://example.test/dashboard.html' },
  );
  const w = dom.window, d = w.document;
  const routes = [];
  w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  w.hasher = { setHash: (hash) => { routes.push(hash); w.location.hash = '#/' + hash; } };
  for (const selector of ['a[href="#core-tab-inventory"]', 'a[href="#inv-sub-sku-schemes"]', 'a[href="#inv-sub-identifiers"]']) {
    d.querySelector(selector).addEventListener('click', function () { this.classList.add('active'); });
  }
  w.PosnicPro = {
    authority: require('./helpers/ui-authority'),
    local: { get: () => null },
    userACL: { item: { read: true } },
    i18n: { t: (_, fallback) => fallback },
    get: () => {},
    post: () => {},
  };
  w.eval(read('static/script/js/core/command-palette.js'));
  function matches(q) {
    d.getElementById('posnic-header-search').click();
    const input = d.getElementById('cmdk-input');
    input.value = q;
    input.dispatchEvent(new w.Event('input'));
    return [...d.querySelectorAll('#cmdk-list [role=option]')];
  }
  try {
    for (const [query, label, tab] of [
      ['SKU schemes', 'SKU schemes', 'a[href="#inv-sub-sku-schemes"]'],
      ['internal barcode generation', 'Item identifiers', 'a[href="#inv-sub-identifiers"]'],
    ]) {
      const rows = matches(query);
      const row = rows.find((candidate) => candidate.textContent.includes(label));
      assert.ok(row, query + ' finds ' + label);
      row.click();
      assert.equal(routes.at(-1), 'settings/general');
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.ok(d.querySelector('a[href="#core-tab-inventory"]').classList.contains('active'), 'Inventory tab active for ' + label);
      assert.ok(d.querySelector(tab).classList.contains('active'), label + ' nested tab active');
      w.PosnicPro.palette.close();
    }
    w.PosnicPro.userACL.item.write = true;
    const reviewRow = matches('repair numeric SKUs').find((candidate) => candidate.textContent.includes('Numeric SKU review'));
    assert.ok(reviewRow, 'an item writer finds the dedicated review screen');
    reviewRow.click();
    assert.equal(routes.at(-1), 'items/sku-review');
    w.PosnicPro.palette.close();
    w.PosnicPro.userACL.item.write = false;
    assert.ok(!matches('repair numeric SKUs').some((row) => row.textContent.includes('Numeric SKU review')), 'the write workflow is hidden without item write');
    w.PosnicPro.palette.close();

    w.PosnicPro.userACL.item.read = false;
    assert.ok(!matches('SKU schemes').some((row) => row.textContent.includes('SKU schemes')), 'hidden without item read');
    assert.ok(!matches('internal barcode generation').some((row) => row.textContent.includes('Item identifiers')), 'identifiers hidden without item read');
  } finally { dom.window.close(); }
});
