(function () {
    function show(id) {
        PosnicPro.HideSideBarModal();
        $('.page_loader,#osk-container').hide();
        $('.nav-link-active,.tab-pane-active,.dropdown-item,.vertical-menu li a').removeClass('active');
        $('#v-pills-inventory-tab,#view_' + id + '_page').addClass('active');
        $('#v-pills-inventory').addClass('show active');
        $('.page-title-box,#' + id).show();
    }
    function failed() { PosnicPro.alert('error', PosnicPro.i18n.t('lang_expiry_load_failed', 'Could not load expiry reminders. Please try again.')); }
    function identifiersFailed() { PosnicPro.alert('error', PosnicPro.i18n.t('lang_identifier_load_failed', 'Could not load item identifier settings. Please try again.')); }
    function normalizeIdentifierSetting(value) {
        value = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        return {
            enabled: value.enabled === true,
            generate_barcode: value.generate_barcode === true,
            generate_sku: value.generate_sku === true
        };
    }
    function renderIdentifierSetting(value, canManage) {
        var setting = normalizeIdentifierSetting(value), canWrite = canManage === true;
        $('#internal_identifiers_enabled').prop('checked', setting.enabled).prop('disabled', !canWrite);
        $('#internal_generate_barcode').prop('checked', setting.generate_barcode).prop('disabled', !canWrite || !setting.enabled);
        $('#internal_generate_sku').prop('checked', setting.generate_sku).prop('disabled', !canWrite || !setting.enabled);
        $('#internal_identifiers_save').prop('disabled', !canWrite);
        $('#internal_identifier_status').text(canWrite ? '' : PosnicPro.i18n.t('lang_item_settings_admin', 'An administrator can change item settings.'));
    }
    function loadIdentifierSetting() {
        $('#internal_identifier_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
        PosnicPro.get({ url: 'items/internalIdentifierSettings' }, function (response) {
            if (response.type !== 'success' || !response.data) { $('#internal_identifier_status').text(''); identifiersFailed(); return; }
            renderIdentifierSetting(response.data.values, response.data.canManage);
        }, function () { $('#internal_identifier_status').text(''); identifiersFailed(); });
    }
    PosnicPro.itemsettings = {
        showDataTablePage: function () {
            PosnicPro.local.set('posnic_core_tab', '#core-tab-inventory');
            hasher.setHash('settings/general');
        },
        load: function () {
            if (!$('#inventory_approval_settings').length) {
                var panel = $('<div id="inventory_approval_settings" class="card mt-3"><div class="card-body"><h5><lang class="lang_mobile_inventory">Mobile inventory</lang></h5><p>Staff with item write permission confirm directly by default. Require manager approval for selected mobile inventory actions:</p></div></div>');
                $('<label class="d-block"><input type="checkbox" id="mobile_inventory_enabled"> Enable mobile inventory</label>').appendTo(panel.find('.card-body'));
                ['count','receive','damage','loss'].forEach(function (mode) { $('<label class="mr-3">').append($('<input type="checkbox" class="inventory-approval-mode">').val(mode)).append(document.createTextNode(' ' + mode)).appendTo(panel.find('.card-body')); });
                $('<button type="button" class="btn btn-primary d-block mt-3" id="inventory_approval_save"><lang class="lang_save_inventory_policy">Save inventory policy</lang></button>').appendTo(panel.find('.card-body'));
                panel.appendTo('#mobile_inventory_settings');
            }
            PosnicPro.get('mobile/v1/inventory/policy', function (r) {
                if (!Array.isArray(r.approvalActions)) return;
                $('#mobile_inventory_enabled').prop('checked', r.enabled === true).prop('disabled', !r.canManage);
                $('.inventory-approval-mode').each(function () { $(this).prop('checked', r.approvalActions.indexOf($(this).val()) >= 0).prop('disabled', !r.canManage); });
                $('#inventory_approval_save').prop('disabled', !r.canManage);
            });
            $('#item_settings_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
            $('#item_settings_save_stock,#expiry_reminders_save').prop('disabled', true);
            PosnicPro.itemStockPreference.load('#item_stock_preference');
            PosnicPro.get({url:'items/expiryReminders'}, function (r) {
                if (r.type !== 'success') { failed(); return; }
                $('#item_stock_preference,#item_settings_save_stock,#expiry_reminders_enabled,#expiry_reminders_days,#expiry_reminders_save').prop('disabled', !r.data.canManage);
                $('#expiry_reminders_enabled').prop('checked', r.data.enabled);
                $('#expiry_reminders_days').val(r.data.days);
                $('#item_settings_status').text(r.data.canManage ? '' : PosnicPro.i18n.t('lang_item_settings_admin', 'An administrator can change item settings.'));
            }, failed);
        }
    };
    var page = 1, request = 0;
    PosnicPro.expiryreport = {
        showDataTablePage: function () {
            var host = $('#expiry-report-search');
            PosnicPro.listFilter.reportPopup(host, $('#expiry-report-filters'), $('#expiry_report_search'), host.find('button'));

            show('expiryreport');
            this.load(1);
        },
        load: function (next) {
            var ticket = ++request, branch = PosnicPro.local.get('branch_id_set');
            var days = Number($('#expiry_report_days').val());
            var period = $('#expiry_report_period').val();
            $('#expiry_report_days').prop('disabled',period !== 'window').parent().prop('hidden',period !== 'window');
            if (period === 'window' && (!Number.isInteger(days) || days < 0 || days > 365 || $('#expiry_report_days').val() === '')) { failed(); return; }
            var chips = $('#expiry_applied').empty();
            function chip(label, selector, reset) {
                $('<button type="button" class="btn btn-sm btn-light">').text(label).append('<span class="lf-chip-remove" aria-hidden="true">×</span>').attr('aria-label','Remove '+label)
                    .appendTo(chips).on('click',function(){ $(selector).val(reset); PosnicPro.expiryreport.load(1); });
            }
            if (period !== 'all') chip(period === 'window' ? 'Days ahead: '+days : $('#expiry_report_period :selected').text(),'#expiry_report_period','all');
            if ($('#expiry_report_status').val() !== 'all') chip($('#expiry_report_status :selected').text(),'#expiry_report_status','all');
            if ($('#expiry_report_search').val()) chip($('#expiry_report_search').val(),'#expiry_report_search','');
            $('#expiry_report_summary').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
            $('#expiry_report_paging').removeClass('d-flex').addClass('d-none');
            $('#expiry_report_previous,#expiry_report_next').prop('disabled', true);
            $('#expiry_report_rows').empty();
            PosnicPro.get({url:'items/expiryReport', data:{ page:next, period:period, days:period === 'window' ? days : 0, search:$('#expiry_report_search').val(), status:$('#expiry_report_status').val(), sort:$('#expiry_report_sort').val() }}, function (r) {
                if (ticket !== request || branch !== PosnicPro.local.get('branch_id_set')) return;
                if (r.type !== 'success') { $('#expiry_report_summary').text(''); failed(); return; }
                var d = r.data; page = d.page;
                $('#expiry_report_summary').text(d.total + ' ' + PosnicPro.i18n.t('lang_products_due_for_expiry_review', 'products due for expiry review'))
                    .attr('title', [d.from || d.today,d.through,d.timezone].join(' · '));
                d.rows.forEach(function (row) {
                    var tr = $('<tr>').appendTo('#expiry_report_rows');
                    [row.name, row.sku, row.expiryDate, row.quantity, row.daysRemaining < 0 ? PosnicPro.i18n.t('lang_expired', 'Expired') : row.daysRemaining === 0 ? PosnicPro.i18n.t('lang_expires_today', 'Expires today') : row.daysRemaining + ' ' + PosnicPro.i18n.t('lang_days_remaining', 'days remaining')].forEach(function (value) { $('<td>').text(value).appendTo(tr); });
                });
                if (!d.rows.length) $('<tr>').append($('<td colspan="5">').text(PosnicPro.i18n.t('lang_no_products_expiry_review', 'No products to review.'))).appendTo('#expiry_report_rows');
                $('#expiry_report_page').text(page + ' / ' + Math.max(1, Math.ceil(d.total / 25)));
                $('#expiry_report_paging').toggleClass('d-flex', d.total > 25).toggleClass('d-none', d.total <= 25);
                $('#expiry_report_previous').toggle(page > 1).prop('disabled', page <= 1);
                $('#expiry_report_next').toggle(page * 25 < d.total).prop('disabled', page * 25 >= d.total);
            }, function () { if (ticket === request) { $('#expiry_report_summary').text(''); failed(); } });
        }
    };
    var expiryDelay;
    $(document).on('input', '#expiry_report_search,#expiry_report_days', function () {
        clearTimeout(expiryDelay);
        if ($('#expiry_report_days')[0].checkValidity() && $('#expiry_report_days').val() !== '') expiryDelay = setTimeout(function () { PosnicPro.expiryreport.load(1); },240);
    }).on('change','#expiry_report_sort,#expiry_report_status,#expiry_report_period',function () { clearTimeout(expiryDelay); PosnicPro.expiryreport.load(1); });
    $(document).on('submit', '#expiry_report_filters', function (e) { e.preventDefault(); PosnicPro.expiryreport.load(1); });
    $(document).on('click', '#expiry_report_previous', function () { PosnicPro.expiryreport.load(page - 1); });
    $(document).on('click', '#expiry_report_next', function () { PosnicPro.expiryreport.load(page + 1); });
    $(document).on('click', '#item_settings_save_stock', function () {
        var button = $(this).prop('disabled', true);
        PosnicPro.itemStockPreference.save($('#item_stock_preference').val(), function () { button.prop('disabled', false); PosnicPro.alert('success', PosnicPro.i18n.t('lang_item_settings_saved', 'Item settings saved.')); }, function () { button.prop('disabled', false); });
    });
    $(document).on('click', '#expiry_reminders_save', function () {
        var days = Number($('#expiry_reminders_days').val()), button = $(this);
        if (!Number.isInteger(days) || days < 0 || days > 365 || $('#expiry_reminders_days').val() === '') { PosnicPro.alert('error', PosnicPro.i18n.t('lang_expiry_days_invalid', 'Choose a reminder period between 0 and 365 days.')); return; }
        button.prop('disabled', true);
        PosnicPro.put({url:'items/expiryReminders/preference',data:JSON.stringify({enabled:$('#expiry_reminders_enabled').prop('checked'),days:days})},function(r){button.prop('disabled',false);if(r.type!=='success'){failed();return;}PosnicPro.alert('success',PosnicPro.i18n.t('lang_expiry_preferences_saved','Expiry reminder settings saved.'));PosnicPro.expiryReminders.refresh();},function(){button.prop('disabled',false);failed();});
    });
    /* ---------------------------------------------------------------
       SKU schemes (retail-onboarding design section 3): the per-item-type
       templates purchase intake uses when it suggests SKUs for blank
       fields. This tab is where a shop reads and edits them - the Features
       grid stays switches-only. The list shows the template, the next
       sequence the generator will hand out, and a save per scheme; the
       server validates and refuses a template that cannot stay unique. */
    function skuSchemesFailed() {
        PosnicPro.alert('error', PosnicPro.i18n.t('lang_sku_schemes_load_failed', 'Could not load the SKU schemes. Please try again.'));
    }
    function renderSkuSchemes(schemes, canManage) {
        var host = $('#sku_scheme_rows').empty();
        schemes.forEach(function (scheme) {
            var tr = $('<tr></tr>').attr('data-scheme-id', scheme.id);
            var label = scheme.item_type ? scheme.item_type_name : PosnicPro.i18n.t('lang_sku_scheme_branch_default', 'Branch default');
            $('<td></td>').text(label + (scheme.item_type_code ? ' (' + scheme.item_type_code + ')' : '')).appendTo(tr);
            $('<td></td>').append($('<input type="text" class="form-control form-control-sm sku-scheme-template">')
                .val(scheme.template).prop('disabled', !canManage)).appendTo(tr);
            $('<td></td>').addClass('sku-scheme-next').text(scheme.next_seq).appendTo(tr);
            $('<td></td>').append($('<input type="checkbox" class="sku-scheme-active">').prop('checked', scheme.active !== false).prop('disabled', !canManage)).appendTo(tr);
            $('<td></td>').append($('<button type="button" class="btn btn-sm btn-primary sku-scheme-save"></button>')
                .text(PosnicPro.i18n.t('lang_save_title', 'Save')).prop('disabled', !canManage)).appendTo(tr);
            host.append(tr);
        });
        $('#sku_scheme_status').text(canManage ? '' : PosnicPro.i18n.t('lang_item_settings_admin', 'An administrator can change item settings.'));
    }
    function loadSkuSchemes() {
        if (!$('#sku_scheme_rows').length) return;
        $('#sku_scheme_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
        PosnicPro.get({ url: 'items/skuSchemes' }, function (response) {
            if (response.type !== 'success' || !response.data) { $('#sku_scheme_status').text(''); skuSchemesFailed(); return; }
            $('#sku_scheme_status').text('');
            renderSkuSchemes(response.data.schemes || [], response.data.canManage);
        }, function () { $('#sku_scheme_status').text(''); skuSchemesFailed(); });
    }
    $(document).on('shown.bs.tab', 'a[href="#inv-sub-sku-schemes"]', loadSkuSchemes);
    $(document).on('click', '.sku-scheme-save', function () {
        var button = $(this).prop('disabled', true);
        var tr = $(this).closest('tr');
        var payload = {
            template: tr.find('.sku-scheme-template').val(),
            active: tr.find('.sku-scheme-active').prop('checked')
        };
        PosnicPro.put({ url: 'items/skuSchemes/' + tr.attr('data-scheme-id'), data: JSON.stringify(payload) }, function (response) {
            button.prop('disabled', false);
            if (response.type !== 'success') {
                PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_sku_scheme_save_failed', 'Could not save the SKU scheme.'));
                return;
            }
            var warnings = (response.data && response.data.warnings) || [];
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_sku_scheme_saved', 'SKU scheme saved.') + (warnings.length ? ' ' + warnings.join(' ') : ''));
        }, function () {
            button.prop('disabled', false);
            PosnicPro.alert('error', PosnicPro.i18n.t('lang_sku_scheme_save_failed', 'Could not save the SKU scheme.'));
        });
    });

    /* ---------------------------------------------------------------
       Business catalog seeding (existing installations). The first-run
       wizard seeds a NEW shop; this tab is how an EXISTING shop seeds the
       same catalog later - a second vertical, a vertical added after
       signup. It lives here on the inventory settings page because that is
       where item types belong, never in a Features card. The tree is the
       catalog's own verticals and subcategories; a subcategory the branch
       already carries is marked but left unselected and selectable. Catalog
       growth is exactly what re-seeding is for: existing types stay untouched
       and only missing ones are added, so the operator must opt in to the
       additions explicitly. */
    function catalogFailed() {
        PosnicPro.alert('error', PosnicPro.i18n.t('lang_catalog_load_failed', 'Could not load the business catalog. Please try again.'));
    }
    function disclosureArrow() {
        return $('<span class="tree-disclosure" aria-hidden="true"></span>');
    }
    function renderCatalogTree(menu) {
        var host = $('#catalog_seed_tree').empty();
        (menu.verticals || []).forEach(function (vertical) {
            /* Verticals expand to subcategories; each subcategory expands to
               the item types it would seed - name, HSN hint, GST rule - and
               the SKU scheme it carries, read-only here because editing
               schemes lives in the SKU schemes tab above. Native details/
               summary keeps the disclosure keyboard-operable and
               presentational: the checkbox is still the only thing the seed
               reads, while the explicit leading arrow stays inline with the
               row it expands. */
            var box = $('<details class="catalog-vertical mb-2"></details>').appendTo(host);
            $('<summary class="catalog-tree-summary font-weight-bold"></summary>').append(disclosureArrow(), document.createTextNode(vertical.label)).appendTo(box);
            (vertical.subcategories || []).forEach(function (sub) {
                var subDetails = $('<details class="catalog-subcategory-details"></details>').appendTo(box);
                var summary = $('<summary class="catalog-tree-summary"></summary>').appendTo(subDetails);
                summary.append(disclosureArrow());
                var label = $('<label class="catalog-subcategory mb-0"></label>').appendTo(summary);
                /* Checking the box must not toggle the disclosure: stop the
                   label's own click AND the synthetic click label activation
                   fires on the input, both of which bubble through summary. */
                label.on('click', function (event) { event.stopPropagation(); });
                var checkbox = $('<input type="checkbox" class="catalog-seed-check">').val(sub.id).prependTo(label);
                checkbox.on('click', function (event) { event.stopPropagation(); });
                label.append(document.createTextNode(sub.label + ' (' + (sub.itemTypeCount || 0) + ')'));
                if (sub.seeded) {
                    label.addClass('text-muted catalog-seeded');
                    label.append($('<small class="ml-1"></small>').text(PosnicPro.i18n.t('lang_catalog_already_seeded', 'already seeded')));
                }
                var body = $('<div class="small text-muted catalog-subcategory-body"></div>').appendTo(subDetails);
                var types = sub.itemTypes || [];
                if (types.length) {
                    var list = $('<ul class="mb-1"></ul>').appendTo(body);
                    types.forEach(function (type) {
                        var text = type.name + (type.code ? ' (' + type.code + ')' : '');
                        var hints = [];
                        if (type.hsn) hints.push('HSN ' + type.hsn);
                        if (type.gstRule) hints.push(type.gstRule);
                        if (hints.length) text += ' - ' + hints.join(', ');
                        $('<li></li>').text(text).appendTo(list);
                    });
                }
                if (sub.skuScheme) {
                    $('<div class="catalog-subcategory-scheme"></div>')
                        .text(PosnicPro.i18n.t('lang_catalog_sku_scheme', 'Item code pattern') + ': ')
                        .append($('<code></code>').text(sub.skuScheme))
                        .appendTo(body);
                }
            });
        });
    }
    function loadCatalogTree() {
        if (!$('#catalog_seed_tree').length) return;
        $('#catalog_seed_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
        PosnicPro.get({ url: 'setup/catalog' }, function (response) {
            if (response.type !== 'success' || !response.data) { $('#catalog_seed_status').text(''); catalogFailed(); return; }
            $('#catalog_seed_status').text('');
            renderCatalogTree(response.data);
        }, function () { $('#catalog_seed_status').text(''); catalogFailed(); });
    }
    function renderCatalogResult(result) {
        var host = $('#catalog_seed_result').empty();
        if (!result) return;
        var summary = PosnicPro.i18n.t('lang_catalog_seed_summary', 'Seeding applied.')
            + ' ' + (result.categories.created || 0) + ' ' + PosnicPro.i18n.t('lang_catalog_categories_created', 'categories created') + ', '
            + (result.itemTypes.created || 0) + ' ' + PosnicPro.i18n.t('lang_catalog_types_created', 'item types created') + ', '
            + (result.itemTypes.existing || 0) + ' ' + PosnicPro.i18n.t('lang_catalog_types_kept', 'existing types kept untouched');
        $('<div class="small text-muted catalog-seed-summary"></div>').text(summary).appendTo(host);
    }
    $(document).on('shown.bs.tab', 'a[href="#inv-sub-catalog"]', loadCatalogTree);
    $(document).on('click', '#catalog_seed_apply', function () {
        var selected = $('.catalog-seed-check:checked').map(function () { return $(this).val(); }).get();
        if (!selected.length) {
            PosnicPro.alert('warning', PosnicPro.i18n.t('lang_catalog_pick_one', 'Choose at least one business subcategory to seed.'));
            return;
        }
        var button = $(this).prop('disabled', true);
        PosnicPro.post({ url: 'setup/seed-catalog', data: JSON.stringify({ subcategories: selected }) }, function (response) {
            button.prop('disabled', false);
            if (response.type !== 'success') {
                PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_catalog_seed_failed', 'Could not seed the catalog.'));
                return;
            }
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_catalog_seeded', 'Catalog seeding applied.'));
            renderCatalogResult(response.data);
            loadCatalogTree();
        }, function () {
            button.prop('disabled', false);
            PosnicPro.alert('error', PosnicPro.i18n.t('lang_catalog_seed_failed', 'Could not seed the catalog.'));
        });
    });
    $(document).on('shown.bs.tab', 'a[href="#inv-sub-identifiers"]', loadIdentifierSetting);
    $(document).on('change', '#internal_identifiers_enabled', function () {
        var enabled = $(this).prop('checked'), canWrite = !$('#internal_identifiers_save').prop('disabled');
        $('#internal_generate_barcode,#internal_generate_sku').prop('disabled', !canWrite || !enabled);
    });
    $(document).on('click', '#internal_identifiers_save', function () {
        var button = $(this).prop('disabled', true);
        var payload = {
            enabled: $('#internal_identifiers_enabled').prop('checked'),
            generate_barcode: $('#internal_generate_barcode').prop('checked'),
            generate_sku: $('#internal_generate_sku').prop('checked')
        };
        PosnicPro.put({ url: 'items/internalIdentifierSettings', data: JSON.stringify(payload) }, function (response) {
            button.prop('disabled', false);
            if (response.type !== 'success') { PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_identifier_save_failed', 'Could not save item identifier settings.')); return; }
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_identifier_settings_saved', 'Item identifier settings saved.'));
            renderIdentifierSetting(response.data?.values || payload, response.data?.canManage);
        }, function () {
            button.prop('disabled', false);
            PosnicPro.alert('error', PosnicPro.i18n.t('lang_identifier_save_failed', 'Could not save item identifier settings.'));
        });
    });
})();
$(document).on('click', '#inventory_approval_save', function () {
    var button = $(this).prop('disabled', true);
    var approvalActions = $('.inventory-approval-mode:checked').map(function () { return $(this).val(); }).get();
    PosnicPro.post({url:'mobile/v1/inventory/policy', data:JSON.stringify({enabled:$('#mobile_inventory_enabled').prop('checked'),approvalActions:approvalActions})}, function (r) {
        button.prop('disabled', false);
        PosnicPro.alert(Array.isArray(r.approvalActions) ? 'success' : 'error', Array.isArray(r.approvalActions) ? PosnicPro.i18n.t('lang_inventory_policy_saved', 'Inventory policy saved.') : PosnicPro.i18n.t('lang_could_not_save_inventory_policy', 'Could not save inventory policy.'));
    }, function () { button.prop('disabled', false); PosnicPro.alert('error', PosnicPro.i18n.t('lang_could_not_save_inventory_policy', 'Could not save inventory policy.')); });
});
