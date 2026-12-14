const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/*
 * The business-catalog seeding tab on the inventory settings page: how an
 * EXISTING shop seeds a vertical after signup. Drives the shipped settings
 * markup and the shipped item-settings module with only the network
 * stubbed - the checkbox tree, the already-seeded markers, the additive
 * warning, the posted selection and the result summary.
 */
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'frontend/modules/settings_write.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/item-settings-report.js');

const MENU = {
  version: 1,
  verticals: [
    {
      id: 'clothing',
      label: 'Clothing & Fashion',
      subcategories: [
        {
          id: 'inner-wear', label: 'Innerwear', itemTypeCount: 7, seeded: true,
          skuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}',
          itemTypes: [{ name: 'Bra', code: 'BRA', hsn: '6212', gstRule: 'apparel-threshold' }],
        },
        {
          id: 'kids-wear', label: 'Kids wear', itemTypeCount: 5, seeded: false,
          skuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}',
          itemTypes: [{ name: 'Shorts', code: 'SHR', hsn: '6103', gstRule: 'apparel-threshold' }],
        },
      ],
    },
    {
      id: 'grocery',
      label: 'Grocery',
      subcategories: [
        { id: 'staples', label: 'Staples', itemTypeCount: 9, seeded: false },
      ],
    },
  ],
};

function boot() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;

  const posts = [];
  const alerts = [];
  const PosnicPro = {
    local: { get: () => null },
    alert: (type, message) => alerts.push(type + ': ' + message),
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    itemStockPreference: { load: () => {}, save: (v, ok) => ok() },
    get: (params, ok) => {
      const url = typeof params === 'string' ? params : params.url;
      if (url === 'setup/catalog') return ok({ type: 'success', data: JSON.parse(JSON.stringify(MENU)) });
      return ok({ type: 'success', data: { canManage: true, enabled: false, days: 3, values: {}, schemes: [] } });
    },
    post: (params, ok) => {
      posts.push({ url: params.url, body: JSON.parse(params.data) });
      return ok({
        type: 'success',
        data: { categories: { created: 2, existing: 1 }, variants: { created: 1, existing: 0 }, itemTypes: { created: 5, existing: 2 } },
      });
    },
    put: (params, ok) => ok({ type: 'success', data: {} }),
  };
  dom.window.PosnicPro = PosnicPro;
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  return { dom, $, PosnicPro, posts, alerts };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openTab($) {
  $('a[href="#inv-sub-catalog"]').trigger('shown.bs.tab');
}

test('the tab and section exist in the shipped inventory settings page, not a Features card', () => {
  const { dom } = boot();
  try {
    assert.ok(dom.window.document.querySelector('a[href="#inv-sub-catalog"]'), 'tab link');
    assert.ok(dom.window.document.getElementById('catalog_seed_tree'), 'tree host');
    assert.ok(dom.window.document.getElementById('catalog_seed_apply'), 'apply button');
    /* AGENTS.md: settings never live in the Features switch grid. */
    assert.ok(!dom.window.document.querySelector('#v-pills-features #catalog_seed_tree, .features-card #catalog_seed_tree'),
      'the section is not inside a Features card');
    /* The additive warning is in the section's own text. */
    const pane = dom.window.document.getElementById('inv-sub-catalog');
    assert.ok(/additive/.test(pane.textContent), 'warns that seeding is additive');
    assert.ok(/merge/i.test(pane.textContent), 'warns that sizes merge into variant masters');
  } finally { dom.window.close(); }
});

test('the tree renders verticals with subcategories and marks the seeded ones', async () => {
  const { dom, $ } = boot();
  try {
    openTab($);
    await wait(10);
    const labels = $('#catalog_seed_tree .catalog-subcategory');
    assert.equal(labels.length, 3, 'every subcategory of every vertical renders');
    const seeded = $('#catalog_seed_tree .catalog-subcategory.catalog-seeded input');
    assert.equal(seeded.length, 1, 'exactly the seeded subcategory is marked');
    assert.equal(seeded.val(), 'inner-wear');
    assert.ok(!seeded.prop('disabled'), 'a seeded subcategory can be chosen again after catalog growth');
    assert.ok(!seeded.prop('checked'), 'but reseeding is never preselected without the operator opting in');
    assert.ok(/already seeded/.test($('#catalog_seed_tree .catalog-seeded').text()));
  } finally { dom.window.close(); }
});

test('subcategories expand to their item types and read-only SKU scheme', async () => {
  const { dom, $ } = boot();
  try {
    openTab($);
    await wait(10);
    /* verticals and subcategories are disclosures, collapsed by default */
    const verticals = $('#catalog_seed_tree details.catalog-vertical');
    assert.equal(verticals.length, 2, 'one disclosure per vertical');
    assert.ok(!verticals[0].open, 'collapsed until expanded');
    const subDetails = $('#catalog_seed_tree details.catalog-subcategory-details');
    assert.equal(subDetails.length, 3, 'one disclosure per subcategory');
    const firstSummary = subDetails.first().children('summary');
    assert.equal(firstSummary.prop('tagName'), 'SUMMARY', 'native keyboard-operable disclosure');
    assert.ok(firstSummary.hasClass('catalog-tree-summary'));
    assert.ok(firstSummary.children().first().hasClass('tree-disclosure'),
      'arrow is the first inline cell of the row it expands');
    assert.ok(firstSummary.children().eq(1).hasClass('catalog-subcategory'),
      'the checkbox label follows the arrow in the same summary row');
    /* expanding one reveals what it represents: item types with the HSN and
       GST rule hints, plus the scheme it seeds - read-only here */
    const inner = $('#catalog_seed_tree details.catalog-subcategory-details').first();
    assert.match(inner.find('.catalog-subcategory-body').text(), /Bra \(BRA\)/);
    assert.match(inner.find('.catalog-subcategory-body').text(), /HSN 6212/);
    assert.match(inner.find('.catalog-subcategory-body').text(), /apparel-threshold/);
    assert.match(inner.find('.catalog-subcategory-scheme').text(), /\{type\}-\{brand\}-\{colour\}-\{size\}-\{seq:3\}/);
    assert.equal(inner.find('input[type=text], textarea').length, 0, 'nothing editable - editing lives in the SKU schemes tab');
    /* expansion is presentational: the checkbox selection is unchanged */
    assert.equal($('.catalog-seed-check').length, 3, 'still exactly one checkbox per subcategory');
  } finally { dom.window.close(); }
});

test('applying posts only the unseeded selection and shows the honest counts', async () => {
  const { dom, $, posts } = boot();
  try {
    openTab($);
    await wait(10);
    $('.catalog-seed-check[value="kids-wear"]').prop('checked', true);
    $('.catalog-seed-check[value="staples"]').prop('checked', true);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'setup/seed-catalog');
    assert.deepEqual(posts[0].body.subcategories.sort(), ['kids-wear', 'staples'],
      'the unselected already-seeded line does not join the post by default');
    const summary = $('#catalog_seed_result').text();
    assert.ok(/5/.test(summary) && /2/.test(summary), `created and kept counts visible: ${summary}`);
  } finally { dom.window.close(); }
});

test('an already-seeded line can be deliberately reselected to pick up catalog additions', async () => {
  const { dom, $, posts } = boot();
  try {
    openTab($);
    await wait(10);
    $('.catalog-seed-check[value="inner-wear"]').prop('checked', true);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body.subcategories, ['inner-wear'],
      'the additive server-side seed decides what is missing; the operator chose the refresh explicitly');
  } finally { dom.window.close(); }
});

test('applying with nothing new selected is a warning, never a post', async () => {
  const { dom, $, posts, alerts } = boot();
  try {
    openTab($);
    await wait(10);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.equal(posts.length, 0, 'an empty selection never reaches the server');
    assert.ok(alerts.some((a) => a.startsWith('warning')), 'the operator is told to choose');
  } finally { dom.window.close(); }
});
