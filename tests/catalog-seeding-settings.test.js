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
const REVIEW_PAGE = path.join(ROOT, 'frontend/modules/skuReview.html');
const MODULE = path.join(ROOT, 'frontend/static/script/js/modules/js/item-settings-report.js');

const MENU = {
  version: 1,
  verticals: [
    {
      id: 'clothing',
      label: 'Clothing & Fashion',
      suggestedSkuScheme: '{type}-{brand}-{colour}-{size}-{seq:3}',
      subcategories: [
        {
          id: 'inner-wear', label: 'Innerwear', itemTypeCount: 7, seeded: true,
          itemTypes: [{ name: 'Bra', code: 'BRA', hsn: '6212', gstRule: 'apparel-threshold' }],
        },
        {
          id: 'kids-wear', label: 'Kids wear', itemTypeCount: 5, seeded: false,
          itemTypes: [{ name: 'Shorts', code: 'SHR', hsn: '6103', gstRule: 'apparel-threshold' }],
        },
      ],
    },
    {
      id: 'grocery',
      label: 'Grocery',
      subcategories: [
        { id: 'staples', label: 'Staples', itemTypeCount: 9, seeded: false },
        {
          /* Seeded in an earlier catalog version; the catalog has since
             grown two types this branch does not carry. The server annotates
             exactly this pairing, and the row must stay marked AND
             reselectable - reseeding is how the additions arrive. */
          id: 'spices', label: 'Spices', itemTypeCount: 6, seeded: true,
          newTypesAvailable: true, newTypeCount: 2,
          itemTypes: [{ name: 'Turmeric', code: 'TUR', hsn: '0910', gstRule: 'food-basic' }],
        },
      ],
    },
  ],
};

function boot() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + fs.readFileSync(PAGE, 'utf8') + fs.readFileSync(REVIEW_PAGE, 'utf8') + '</body></html>', { runScripts: 'outside-only' });
  const $ = require('jquery')(dom.window);
  dom.window.$ = $;
  dom.window.jQuery = $;

  const gets = [];
  const posts = [];
  const puts = [];
  const alerts = [];
  const state = {
    types: [], itemTypeLoads: 0,
    schemeCanManage: true,
    identifier: { enabled: true, generate_barcode: true, generate_sku: false },
    repair: { eligible: 2, preview: [
      { item_id: 'legacy1', name: 'Bra White 32-C', sku: '3', inferred_type: 'Bra', typeless: false, system_generated: false, has_barcode: false, expected_sku: 'BRA-NAVY-004' },
      { item_id: 'generated1', name: 'Production Verify Blank Codes', sku: '001', inferred_type: '', typeless: true, system_generated: true, has_barcode: false, expected_sku: '', preview_error: 'No item type could be inferred. Enter a replacement SKU or leave this SKU unchanged.' },
    ] },
    repairResults: [{ item_id: 'legacy1', name: 'Bra White 32-C', status: 'relabeled', previous_sku: '3', sku: 'BRA-NAVY-004', barcode: '20123456', barcode_status: 'generated' }],
  };
  const PosnicPro = {
    local: { get: () => null },
    alert: (type, message) => alerts.push(type + ': ' + message),
    i18n: { t: (key, english) => english },
    HideSideBarModal: () => {},
    itemStockPreference: { load: () => {}, save: (v, ok) => ok() },
    get: (params, ok) => {
      const url = typeof params === 'string' ? params : params.url;
      gets.push(url);
      if (url === 'setup/catalog') return ok({ type: 'success', data: JSON.parse(JSON.stringify(MENU)) });
      if (url === 'setup/item-types') {
        state.itemTypeLoads += 1;
        return ok({ type: 'success', data: state.types.map((type) => ({ ...type })) });
      }
      if (url === 'items/skuSchemes') {
        return ok({
          type: 'success',
          data: {
            canManage: state.schemeCanManage,
            defaultScheme: { id: 'default1', scope: 'default', template: '{type}-{seq:4}', next_seq: 7, active: true },
            schemes: [
              { id: 'default1', scope: 'default', template: '{type}-{seq:4}', next_seq: 7, active: true },
              { id: 'override1', scope: 'subcategory', subcategory_id: 'kids-wear', subcategory_label: 'Kids wear', template: '{type}-{size}-{seq:3}', next_seq: 2, active: true },
            ],
            itemTypes: [
              { id: 'type1', name: 'Bra', code: 'BRA', subcategory_id: 'inner-wear', subcategory_label: 'Innerwear' },
              { id: 'type2', name: 'Shorts', code: 'SHR', subcategory_id: 'kids-wear', subcategory_label: 'Kids wear' },
            ],
          },
        });
      }
      if (url === 'items/internalIdentifierSettings') {
        return ok({ type: 'success', data: { values: { ...state.identifier }, canManage: true } });
      }
      if (url === 'items/repair-legacy-skus') {
        return ok({ type: 'success', data: { confirmed: false, eligible: state.repair.eligible, preview: state.repair.preview.map((row) => ({ ...row })) } });
      }
      return ok({ type: 'success', data: { canManage: true, enabled: false, days: 3, values: {}, schemes: [] } });
    },
    post: (params, ok) => {
      posts.push({ url: params.url, body: JSON.parse(params.data) });
      if (params.url === 'items/repair-legacy-skus') {
        const body = JSON.parse(params.data);
        if (body.confirm === true) return ok({ type: 'success', data: { confirmed: true, results: state.repairResults.map((row) => ({ ...row })) } });
        throw new Error('repair dry-run must use GET');
      }
      if (params.url === 'items/skuSchemes') return ok({ type: 'success', data: { warnings: [] } });
      return ok({
        type: 'success',
        data: { categories: { created: 2, existing: 1 }, variants: { created: 1, existing: 0 }, itemTypes: { created: 5, existing: 2 } },
      });
    },
    put: (params, ok) => {
      puts.push({ url: params.url, body: JSON.parse(params.data) });
      return ok({ type: 'success', data: { warnings: [] } });
    },
    delete: (params, ok) => ok({ type: 'success', data: {} }),
  };
  dom.window.PosnicPro = PosnicPro;
  dom.window.hasher = { hash: '', setHash(value) { this.hash = value; } };
  new dom.window.Function('PosnicPro', '$', 'window', 'document',
    fs.readFileSync(MODULE, 'utf8'))(PosnicPro, $, dom.window, dom.window.document);
  return { dom, $, PosnicPro, gets, posts, puts, alerts, state };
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
    assert.equal(labels.length, 4, 'every subcategory of every vertical renders');
    /* Both seeded rows carry the marker, but they are not the same row:
       fully seeded is done, seeded-with-additions is a choice. */
    const seeded = $('#catalog_seed_tree .catalog-subcategory.catalog-seeded');
    assert.equal(seeded.length, 2, 'exactly the seeded subcategories are marked');
    assert.ok(/already seeded/.test(seeded.first().text()));
    const fullySeeded = $('.catalog-seed-check[value="inner-wear"]');
    assert.ok(fullySeeded.prop('checked'), 'a fully seeded line reads as done');
    assert.ok(fullySeeded.prop('disabled'), 'and offers no pointless second application');
    const withAdditions = $('.catalog-seed-check[value="spices"]');
    assert.ok(!withAdditions.prop('disabled'), 'a seeded line with catalog additions can be chosen again');
    assert.ok(!withAdditions.prop('checked'), 'but reseeding is never preselected without the operator opting in');
    const badge = withAdditions.closest('label').find('.catalog-new-types');
    assert.equal(badge.length, 1, 'the additions carry a visible badge');
    assert.match(badge.text(), /new types available/, 'the badge says reseeding picks up additions');
    assert.match(badge.text(), /2/, 'and how many the catalog has added');
  } finally { dom.window.close(); }
});

test('subcategories expand to item types while the vertical carries at most one suggested scheme', async () => {
  const { dom, $ } = boot();
  try {
    openTab($);
    await wait(10);
    /* verticals and subcategories are disclosures, collapsed by default */
    const verticals = $('#catalog_seed_tree details.catalog-vertical');
    assert.equal(verticals.length, 2, 'one disclosure per vertical');
    assert.ok(!verticals[0].open, 'collapsed until expanded');
    const subDetails = $('#catalog_seed_tree details.catalog-subcategory-details');
    assert.equal(subDetails.length, 4, 'one disclosure per subcategory');
    const firstSummary = subDetails.first().children('summary');
    assert.equal(firstSummary.prop('tagName'), 'SUMMARY', 'native keyboard-operable disclosure');
    assert.ok(firstSummary.hasClass('catalog-tree-summary'));
    assert.ok(firstSummary.children().first().hasClass('tree-disclosure'),
      'arrow is the first inline cell of the row it expands');
    assert.ok(firstSummary.children().eq(1).hasClass('catalog-subcategory'),
      'the checkbox label follows the arrow in the same summary row');
    /* expanding one reveals what it represents: item types with the HSN and
       GST rule hints. Scheme ownership is not repeated under each row; the
       vertical carries one advisory suggestion at most. */
    const inner = $('#catalog_seed_tree details.catalog-subcategory-details').first();
    assert.match(inner.find('.catalog-subcategory-body').text(), /Bra \(BRA\)/);
    assert.match(inner.find('.catalog-subcategory-body').text(), /HSN 6212/);
    assert.match(inner.find('.catalog-subcategory-body').text(), /apparel-threshold/);
    assert.equal(inner.find('.catalog-subcategory-scheme').length, 0, 'no per-subcategory scheme ownership');
    assert.match(verticals.first().find('.catalog-vertical-scheme').text(), /\{type\}-\{brand\}-\{colour\}-\{size\}-\{seq:3\}/);
    assert.equal(inner.find('input[type=text], textarea').length, 0, 'nothing editable - editing lives in the SKU schemes tab');
    /* expansion is presentational: the checkbox selection is unchanged */
    assert.equal($('.catalog-seed-check').length, 4, 'still exactly one checkbox per subcategory');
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
    /* Fully seeded rows cannot join the post at all: the disabled marker
       is not a choice and must not ride along into a reseed. */
    $('.catalog-seed-check[value="inner-wear"]').prop('checked', true);
    /* The row that CAN be reselected is the one with catalog additions,
       and the badge is what tells the operator why reseeding is additive. */
    $('.catalog-seed-check[value="spices"]').prop('checked', true);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body.subcategories, ['spices'],
      'the additive server-side seed decides what is missing; the operator chose the refresh explicitly');
  } finally { dom.window.close(); }
});

test('a fully seeded line cannot be reselected, so it never joins a reseed post', async () => {
  const { dom, $, posts } = boot();
  try {
    openTab($);
    await wait(10);
    /* Even forced-checking the disabled row keeps it out of the payload -
       the :not(:disabled) selector is the last line of honesty. */
    $('.catalog-seed-check[value="inner-wear"]').prop('checked', true);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.equal(posts.length, 0, 'a fully seeded line alone is an empty selection');
    $('.catalog-seed-check[value="staples"]').prop('checked', true);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body.subcategories, ['staples'],
      'the fully seeded line does not ride along with a real selection either');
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

test('a successful seed reloads the branch item-type table immediately', async () => {
  const { dom, $, state } = boot();
  try {
    openTab($);
    await wait(10);
    const loadsOnOpen = state.itemTypeLoads;
    assert.ok(loadsOnOpen >= 1, 'opening the tab loads the item types');
    assert.match($('#item_type_rows').text(), /No item types yet/, 'the table starts empty before any seed');
    /* The seed creates types on the server; the operator must see them in
       the table at once, not after leaving and reopening the tab. */
    state.types = [
      { _id: 'type1', name: 'Bra', code: 'BRA', subcategory_label: 'Innerwear', usage_count: 0 },
      { _id: 'type2', name: 'Shorts', code: 'SHR', subcategory_label: 'Kids wear', usage_count: 3 },
    ];
    $('.catalog-seed-check[value="kids-wear"]').prop('checked', true);
    $('#catalog_seed_apply').trigger('click');
    await wait(10);
    assert.ok(state.itemTypeLoads > loadsOnOpen, 'the item types are reloaded after the successful seed');
    const rows = $('#item_type_rows').text();
    assert.match(rows, /Bra/, 'the seeded type is visible immediately');
    assert.match(rows, /Shorts/, 'every seeded type is visible immediately');
    assert.ok(!/No item types yet/.test(rows), 'the empty state is gone once types exist');
  } finally { dom.window.close(); }
});


test('SKU schemes render, edit the default, add an override and respect read-only access', async () => {
  const { dom, $, posts, puts } = boot();
  try {
    $('a[href="#inv-sub-sku-schemes"]').trigger('shown.bs.tab');
    await wait(10);
    assert.equal($('#sku_default_template').val(), '{type}-{seq:4}');
    assert.equal($('#sku_default_next').text(), '7');
    assert.equal($('#sku_scheme_rows tr').length, 1, 'one existing override renders');
    assert.match($('#sku_scheme_rows').text(), /Kids wear/);
    assert.equal($('#sku_override_target option[value="subcategory:kids-wear"]').length, 0, 'an existing subcategory override is not offered twice');
    assert.equal($('#sku_override_target option[value="item-type:type1"]').length, 1, 'an item-type override target remains available');

    $('#sku_default_template').val('{type}-{brand}-{seq:3}').trigger('input');
    assert.match($('#sku_default_example').text(), /BRA-BRND-001/);
    assert.match($('#sku_default_example_blank').text(), /BRA-001/);
    $('#sku_default_active').prop('checked', false);
    $('#sku_default_save').trigger('click');
    await wait(10);
    const saveDefault = puts.find((row) => row.url === 'items/skuSchemes/default1');
    assert.deepEqual(saveDefault.body, { template: '{type}-{brand}-{seq:3}', active: false });

    $('#sku_override_target').val('item-type:type1');
    $('#sku_override_template').val('{type}-{size}-{seq:2}');
    $('#sku_override_add').trigger('click');
    await wait(10);
    const add = posts.find((row) => row.url === 'items/skuSchemes');
    assert.deepEqual(add.body, { template: '{type}-{size}-{seq:2}', active: true, item_type: 'type1' });
  } finally { dom.window.close(); }
});

test('SKU scheme controls are disabled for a read-only item operator', async () => {
  const { dom, $ } = boot();
  try {
    dom.window.PosnicPro.get = ((original) => (params, ok, fail) => {
      const url = typeof params === 'string' ? params : params.url;
      if (url === 'items/skuSchemes') {
        return original(params, (response) => {
          response.data.canManage = false;
          return ok(response);
        }, fail);
      }
      return original(params, ok, fail);
    })(dom.window.PosnicPro.get);
    $('a[href="#inv-sub-sku-schemes"]').trigger('shown.bs.tab');
    await wait(10);
    assert.equal($('#sku_default_template').prop('disabled'), true);
    assert.equal($('#sku_default_save').prop('disabled'), true);
    assert.equal($('#sku_override_add').prop('disabled'), true);
    assert.equal($('.sku-scheme-save').prop('disabled'), true);
    assert.match($('#sku_scheme_status').text(), /administrator/i);
  } finally { dom.window.close(); }
});


test('the dedicated review route is registered before generic item detail routing and shipped in the dashboard module list', () => {
  const routes = fs.readFileSync(path.join(ROOT, 'frontend/static/script/js/routes.js'), 'utf8');
  assert.ok(routes.indexOf("addRoute('items/sku-review'") >= 0, 'explicit route exists');
  assert.ok(routes.indexOf("addRoute('items/sku-review'") < routes.indexOf("addRoute('{module}/{id}'"), 'it wins before items/{id} detail routing');
  const map = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/pages_html_map.json'), 'utf8'));
  assert.ok(map.files.includes('modules/skuReview.html'), 'the page is included in the dashboard build');
});

test('item identifier settings use the core save path and legacy repair opens the dedicated review screen', async () => {
  const { dom, $, gets, posts } = boot();
  try {
    $('a[href="#inv-sub-identifiers"]').trigger('shown.bs.tab');
    await wait(10);
    assert.equal($('#internal_identifiers_enabled').prop('checked'), true);
    assert.equal($('#internal_generate_barcode').prop('checked'), true);
    assert.equal($('#internal_generate_sku').prop('checked'), false);
    assert.equal($('#legacy_sku_section').prop('hidden'), false, 'eligible legacy rows reveal the repair entry');

    assert.equal($('#internal_identifiers_save').length, 0, 'identifier settings use the normal Core Settings save button, not a second inner Save');
    assert.equal($('#legacy_sku_review_result').length, 0, 'settings carries no embedded batch-review table');
    const settingsJs = fs.readFileSync(path.join(ROOT, 'frontend/static/script/js/modules/js/settings.js'), 'utf8');
    assert.match(settingsJs, /inventory_internal_identifiers:\s*\{[\s\S]*internal_generate_barcode[\s\S]*internal_generate_sku/, 'the normal save payload carries identifier consent');
    assert.match(settingsJs, /itemIdentifierSettings\.reload\(\)/, 'the normal reset button reloads identifier consent');

    $('#legacy_sku_review').trigger('click');
    assert.equal(dom.window.hasher.hash, 'items/sku-review', 'the settings entry navigates to the dedicated screen');
    dom.window.PosnicPro.skureview.showDataTablePage();
    await wait(10);

    assert.equal($('#sku_review_rows tr').length, 2);
    assert.match($('#sku_review_summary').text(), /2 of 2 shown/);
    const legacyRow = $('#sku_review_rows tr[data-item-id="legacy1"]');
    assert.match(legacyRow.text(), /Bra White 32-C/);
    assert.equal(legacyRow.find('.legacy-new-sku').val(), 'BRA-NAVY-004', 'the operator sees the expected replacement before confirming');
    assert.equal(legacyRow.find('.legacy-relabel-sku').prop('checked'), true);
    assert.equal(legacyRow.find('.legacy-fill-barcode').prop('checked'), true);

    const typelessRow = $('#sku_review_rows tr[data-item-id="generated1"]');
    assert.match(typelessRow.text(), /Typeless/);
    assert.match(typelessRow.text(), /Software generated/);
    assert.equal(typelessRow.find('.legacy-relabel-sku').prop('checked'), false, 'a typeless numeric is unchanged unless the operator chooses otherwise');
    assert.equal(typelessRow.find('.legacy-new-sku').prop('disabled'), true);
    assert.equal(typelessRow.find('.legacy-new-sku').val(), '', 'no replacement is invented for it');
    assert.equal(typelessRow.find('small').filter(function () { return /Type a SKU|No item type/.test($(this).text()); }).length, 0,
      'typeless guidance is not repeated on every row');
    assert.equal($('#skureview .card-body > p').filter(function () { return /Type a SKU or leave unchanged/.test($(this).text()); }).length, 1,
      'one batch-level hint explains the choice');
    typelessRow.find('.legacy-relabel-sku').prop('checked', true).trigger('change');
    assert.equal(typelessRow.find('.legacy-new-sku').prop('disabled'), false, 'the operator can choose to supply a proper SKU');
    typelessRow.find('.legacy-new-sku').val('MANUAL-BRA-001').trigger('input');

    /* Filtering is only a review aid. Hiding rows must not silently drop the
       decisions already made on them from the confirmation payload. */
    $('#sku_review_filter').val('no such item').trigger('input');
    assert.match($('#sku_review_summary').text(), /0 of 2 shown/);
    assert.equal(gets.filter((url) => url === 'items/repair-legacy-skus').length >= 2, true,
      'visibility and review are read-only GET dry runs');
    $('#sku_review_apply_footer').trigger('click');
    await wait(10);
    const confirm = posts.find((row) => row.url === 'items/repair-legacy-skus' && row.body.confirm === true);
    assert.ok(confirm, 'only the apply action confirms writes');
    assert.deepEqual(confirm.body.decisions, [
      { item_id: 'legacy1', relabel_sku: true, fill_barcode: true, sku_mode: 'generated', sku: 'BRA-NAVY-004' },
      { item_id: 'generated1', relabel_sku: true, fill_barcode: true, sku_mode: 'manual', sku: 'MANUAL-BRA-001' },
    ]);
    assert.match($('#sku_review_results').text(), /Relabeled/);
    assert.equal($('#sku_review_table_wrap').prop('hidden'), true, 'final outcomes replace the decision table');
    assert.equal($('#sku_review_next_batch').length, 1, 'a completed batch offers the next review pass');
    const dryRuns = gets.filter((url) => url === 'items/repair-legacy-skus').length;
    $('#sku_review_next_batch').trigger('click');
    await wait(10);
    assert.equal(gets.filter((url) => url === 'items/repair-legacy-skus').length, dryRuns + 1,
      'the next-batch action performs a fresh GET dry run');
    assert.equal($('#sku_review_table_wrap').prop('hidden'), false, 'remaining rows are reviewable again');
  } finally { dom.window.close(); }
});


test('SKU review asks before discarding edited decisions', async () => {
  const { dom, $ } = boot();
  try {
    dom.window.PosnicPro.skureview.showDataTablePage();
    await wait(10);
    dom.window.confirm = () => false;
    $('#sku_review_rows tr[data-item-id="generated1"] .legacy-new-sku').val('MANUAL-001').trigger('input');
    $('#sku_review_cancel').trigger('click');
    assert.equal(dom.window.hasher.hash, '', 'a rejected confirmation keeps the operator on the review');
    dom.window.confirm = () => true;
    $('#sku_review_cancel').trigger('click');
    assert.equal(dom.window.hasher.hash, 'settings/general', 'an accepted confirmation leaves knowingly');
  } finally { dom.window.close(); }
});

test('bulk review controls update every row while individual rows can still be changed', async () => {
  const { dom, $ } = boot();
  try {
    dom.window.PosnicPro.skureview.showDataTablePage();
    await wait(10);
    $('#sku_review_relabel_all').prop('checked', false).trigger('change');
    assert.equal($('#sku_review_rows .legacy-relabel-sku:checked').length, 0);
    $('#sku_review_barcode_all').prop('checked', false).trigger('change');
    assert.equal($('#sku_review_rows .legacy-fill-barcode:checked').length, 0);
    $('#sku_review_rows tr[data-item-id="legacy1"] .legacy-relabel-sku').prop('checked', true).trigger('change');
    assert.equal($('#sku_review_rows .legacy-relabel-sku:checked').length, 1, 'a row can opt back in after bulk unchecking');
    assert.equal($('#sku_review_relabel_all').prop('checked'), false, 'the bulk control reflects mixed decisions');
  } finally { dom.window.close(); }
});
