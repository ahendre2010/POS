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
        $('#internal_identifier_status').text(canWrite ? '' : PosnicPro.i18n.t('lang_item_settings_admin', 'An administrator can change item settings.'));
    }
    var identifierConsentDirty = false;
    function loadIdentifierSetting() {
        $('#internal_identifier_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
        PosnicPro.get({ url: 'items/internalIdentifierSettings' }, function (response) {
            if (response.type !== 'success' || !response.data) { $('#internal_identifier_status').text(''); identifiersFailed(); return; }
            renderIdentifierSetting(response.data.values, response.data.canManage);
            identifierConsentDirty = false;
        }, function () { $('#internal_identifier_status').text(''); identifiersFailed(); });
    }
    PosnicPro.itemIdentifierSettings = {
        reload: loadIdentifierSetting,
        dirty: function () { return identifierConsentDirty; },
        markSaved: function () { identifierConsentDirty = false; }
    };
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
        /* Re-rendering after a seed must not collapse the tree the operator
           just worked open - the seeded row and its marker are exactly what
           they need to see. Expansion is remembered per vertical/subcategory
           id and restored below. */
        var openKeys = {};
        $('#catalog_seed_tree details[data-tree-key][open]').each(function () {
            openKeys[$(this).attr('data-tree-key')] = true;
        });
        var host = $('#catalog_seed_tree').empty();
        (menu.verticals || []).forEach(function (vertical) {
            /* Verticals expand to subcategories; each subcategory expands to
               the item types it would seed - name, HSN hint, GST rule. At
               most one vertical-level SKU suggestion is shown as advice;
               scheme ownership and editing arrive with the later sku-schemes
               port - until then the suggestion is reference text only.
               Native details/
               summary keeps the disclosure keyboard-operable and
               presentational: the checkbox is still the only thing the seed
               reads, while the explicit leading arrow stays inline with the
               row it expands. */
            var box = $('<details class="catalog-vertical mb-2"></details>').attr('data-tree-key', 'v:' + vertical.id).appendTo(host);
            if (openKeys['v:' + vertical.id]) box.attr('open', 'open');
            $('<summary class="catalog-tree-summary font-weight-bold"></summary>').append(disclosureArrow(), document.createTextNode(vertical.label)).appendTo(box);
            if (vertical.suggestedSkuScheme) {
                $('<div class="small text-muted ml-4 mb-1 catalog-vertical-scheme"></div>')
                    .text(PosnicPro.i18n.t('lang_catalog_suggested_sku_scheme', 'Suggested exception pattern') + ': ')
                    .append($('<code></code>').text(vertical.suggestedSkuScheme))
                    .appendTo(box);
            }
            (vertical.subcategories || []).forEach(function (sub) {
                var subDetails = $('<details class="catalog-subcategory-details"></details>').attr('data-tree-key', 's:' + sub.id).appendTo(box);
                if (openKeys['s:' + sub.id]) subDetails.attr('open', 'open');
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
                    label.addClass('catalog-seeded');
                    label.append($('<small class="ml-1"></small>').text(PosnicPro.i18n.t('lang_catalog_already_seeded', 'already seeded')));
                    if (sub.newTypesAvailable) {
                        /* Seeded, but the catalog has grown since: the row
                           stays marked AND reselectable, because reseeding
                           is exactly how the additions arrive - additive,
                           existing types untouched. The badge says why this
                           one seeded row still offers a choice. */
                        label.addClass('catalog-seeded-has-new');
                        label.append($('<small class="ml-1 badge badge-info catalog-new-types"></small>')
                            .text(PosnicPro.i18n.t('lang_catalog_new_types_available', 'new types available')
                                + (sub.newTypeCount ? ' (' + sub.newTypeCount + ')' : '')));
                    } else {
                        /* Fully seeded reads as done, not as one more blank
                           box inviting a pointless second application:
                           checked and disabled, matching what the seed
                           itself would conclude - every type of this
                           subcategory exists. */
                        checkbox.prop('checked', true).prop('disabled', true);
                        label.addClass('text-muted');
                    }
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
        /* Seeded rows render checked-but-disabled as a marker; a disabled
           box is not a choice and must not ride along into the reseed. */
        var selected = $('.catalog-seed-check:checked:not(:disabled)').map(function () { return $(this).val(); }).get();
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
            /* The seed just created item types: the branch table below the
               tree must show them at once, not after the operator leaves
               and reopens the tab. */
            loadItemTypes();
        }, function () {
            button.prop('disabled', false);
            PosnicPro.alert('error', PosnicPro.i18n.t('lang_catalog_seed_failed', 'Could not seed the catalog.'));
        });
    });
    /* ---------------------------------------------------------------
       SKU schemes: ONE business default, prominent first, and exceptions
       only where a subcategory or item type genuinely differs. The Features
       grid stays switches-only; this inventory page owns the policy. */
    function skuSchemesFailed() {
        PosnicPro.alert('error', PosnicPro.i18n.t('lang_sku_schemes_load_failed', 'Could not load the SKU schemes. Please try again.'));
    }
    function skuSchemeExample(template, typeCode, brand) {
        /* A preview of the same collapse the server renders: a blank optional
           segment leaves no doubled or trailing dash behind (SKU-011). The
           server is authoritative - colour-master codes and the
           sequence are its own - this is the operator-facing illustration. */
        return String(template || '')
            .replace(/\{type\}/g, typeCode || 'ABC')
            .replace(/\{brand\}/g, brand == null ? 'BRND' : brand)
            .replace(/\{colour\}/g, 'WH')
            .replace(/\{size\}/g, '38')
            .replace(/\{seq:(\d+)\}/g, function (match, width) { return '1'.padStart(Number(width) || 3, '0'); })
            .replace(/-{2,}/g, '-')
            .replace(/^-|-$/g, '');
    }
    function refreshSkuDefaultExample() {
        var first = ($('#sku_override_target option:first').data('code') || 'ABC');
        var template = $('#sku_default_template').val();
        $('#sku_default_example').text(template ? 'e.g. ' + skuSchemeExample(template, first) : '');
        /* SKU-011 made visible: the operator sees exactly what leaving Brand
           empty does before they create an unbranded item. */
        $('#sku_default_example_blank').text(template && /\{brand\}/.test(template)
            ? PosnicPro.i18n.t('lang_sku_blank_brand_example', 'Brand left blank: {sku} - blank fields are simply left out, never a doubled dash.')
                .replace('{sku}', skuSchemeExample(template, first, ''))
            : '');
    }
    function renderSkuSchemes(data, canManage) {
        data = data || {};
        var schemes = data.schemes || [];
        var branchDefault = data.defaultScheme || schemes.filter(function (s) { return s.scope === 'default'; })[0] || null;
        if (branchDefault) {
            $('#sku_default_panel').attr('data-scheme-id', branchDefault.id);
            $('#sku_default_template').val(branchDefault.template).prop('disabled', !canManage);
            $('#sku_default_active').prop('checked', branchDefault.active !== false).prop('disabled', !canManage);
            $('#sku_default_next').text(branchDefault.next_seq);
            $('#sku_default_save').prop('disabled', !canManage);
        }
        var typeBySub = {};
        (data.itemTypes || []).forEach(function (type) {
            if (!type.subcategory_id) return;
            if (!typeBySub[type.subcategory_id]) typeBySub[type.subcategory_id] = { label: type.subcategory_label || type.subcategory_id, code: type.code || 'ABC' };
        });
        var existingSubcategories = {}, existingItemTypes = {};
        schemes.forEach(function (scheme) {
            if (scheme.scope === 'subcategory') existingSubcategories[scheme.subcategory_id] = true;
            if (scheme.scope === 'item-type') existingItemTypes[scheme.item_type] = true;
        });
        var select = $('#sku_override_target').empty();
        var targets = [];
        Object.keys(typeBySub).forEach(function (id) {
            if (existingSubcategories[id]) return;
            targets.push({
                value: 'subcategory:' + id,
                label: typeBySub[id].label + ' · ' + PosnicPro.i18n.t('lang_subcategory_title', 'Subcategory'),
                code: typeBySub[id].code,
                sort: typeBySub[id].label
            });
        });
        (data.itemTypes || []).forEach(function (type) {
            if (!type.id || existingItemTypes[type.id]) return;
            /* Item-type exceptions remain available even inside an overridden
               subcategory: they are the more specific row in the documented
               precedence chain. Only an exact existing type override is hidden. */
            targets.push({
                value: 'item-type:' + type.id,
                label: type.name + (type.subcategory_label ? ' (' + type.subcategory_label + ')' : '') + ' · ' + PosnicPro.i18n.t('lang_item_type', 'Item type'),
                code: type.code || 'ABC',
                sort: (type.subcategory_label || '') + ' ' + (type.name || '')
            });
        });
        targets.sort(function (a, b) { return a.sort.localeCompare(b.sort); }).forEach(function (target) {
            $('<option></option>').val(target.value).text(target.label).attr('data-code', target.code).appendTo(select);
        });
        $('#sku_override_add,#sku_override_template,#sku_override_target').prop('disabled', !canManage || !select.find('option').length);

        var host = $('#sku_scheme_rows').empty();
        schemes.filter(function (scheme) { return scheme.scope !== 'default'; }).forEach(function (scheme) {
            var tr = $('<tr></tr>').attr('data-scheme-id', scheme.id);
            var label = scheme.scope === 'subcategory'
                ? (scheme.subcategory_label || scheme.subcategory_id) + ' · ' + PosnicPro.i18n.t('lang_subcategory_title', 'Subcategory')
                : scheme.item_type_name + (scheme.subcategory_label ? ' · ' + scheme.subcategory_label : '');
            $('<td></td>').text(label + (scheme.item_type_code ? ' (' + scheme.item_type_code + ')' : '')).appendTo(tr);
            $('<td></td>').append($('<input type="text" class="form-control form-control-sm sku-scheme-template">')
                .val(scheme.template).prop('disabled', !canManage)).appendTo(tr);
            $('<td></td>').addClass('sku-scheme-next').text(scheme.next_seq).appendTo(tr);
            $('<td></td>').append($('<input type="checkbox" class="sku-scheme-active">').prop('checked', scheme.active !== false).prop('disabled', !canManage)).appendTo(tr);
            $('<td></td>').append(
                $('<button type="button" class="btn btn-sm btn-primary sku-scheme-save"></button>')
                    .text(PosnicPro.i18n.t('lang_save_title', 'Save')).prop('disabled', !canManage),
                document.createTextNode(' '),
                /* Removal is the honest undo for an exception that turned out
                   unnecessary: the business default simply governs the type
                   again. The default itself never gets this button - the API
                   refuses it too - because generation needs exactly one. */
                $('<button type="button" class="btn btn-sm btn-outline-danger sku-scheme-remove"></button>')
                    .text(PosnicPro.i18n.t('lang_remove_title', 'Remove')).prop('disabled', !canManage)
                    .attr('title', PosnicPro.i18n.t('lang_sku_override_remove_hint', 'Remove this override - the business default applies instead.'))
            ).appendTo(tr);
            host.append(tr);
        });
        if (!host.children().length) {
            host.append($('<tr></tr>').append($('<td colspan="5" class="text-muted"></td>').text(PosnicPro.i18n.t('lang_no_sku_overrides', 'No overrides - the business default applies everywhere.'))));
        }
        refreshSkuDefaultExample();
        $('#sku_scheme_status').text(canManage ? '' : PosnicPro.i18n.t('lang_item_settings_admin', 'An administrator can change item settings.'));
    }
    function loadSkuSchemes() {
        if (!$('#sku_scheme_rows').length) return;
        $('#sku_scheme_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
        PosnicPro.get({ url: 'items/skuSchemes' }, function (response) {
            if (response.type !== 'success' || !response.data) { $('#sku_scheme_status').text(''); skuSchemesFailed(); return; }
            $('#sku_scheme_status').text('');
            renderSkuSchemes(response.data, response.data.canManage);
        }, function () { $('#sku_scheme_status').text(''); skuSchemesFailed(); });
    }
    function saveSkuScheme(id, payload, button) {
        PosnicPro.put({ url: 'items/skuSchemes/' + id, data: JSON.stringify(payload) }, function (response) {
            if (button) button.prop('disabled', false);
            if (response.type !== 'success') {
                PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_sku_scheme_save_failed', 'Could not save the SKU scheme.'));
                return;
            }
            var warnings = (response.data && response.data.warnings) || [];
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_sku_scheme_saved', 'SKU scheme saved.') + (warnings.length ? ' ' + warnings.join(' ') : ''));
            loadSkuSchemes();
        }, function (xhr) {
            if (button) button.prop('disabled', false);
            /* The server names the exact template problem ('needs exactly
               one {seq:n} segment...') - hiding it behind the generic
               sentence leaves the operator guessing what to correct. */
            var msg = '';
            try { msg = (JSON.parse(xhr.responseText) || {}).message || ''; } catch (e) { /* no body */ }
            PosnicPro.alert('error', msg || PosnicPro.i18n.t('lang_sku_scheme_save_failed', 'Could not save the SKU scheme.'));
        });
    }
    $(document).on('shown.bs.tab', 'a[href="#inv-sub-sku-schemes"]', loadSkuSchemes);
    $(document).on('input', '#sku_default_template', refreshSkuDefaultExample);
    $(document).on('click', '#sku_default_save', function () {
        var button = $(this).prop('disabled', true);
        saveSkuScheme($('#sku_default_panel').attr('data-scheme-id'), {
            template: $('#sku_default_template').val(),
            active: $('#sku_default_active').prop('checked')
        }, button);
    });
    $(document).on('click', '.sku-scheme-save', function () {
        var button = $(this).prop('disabled', true);
        var tr = $(this).closest('tr');
        saveSkuScheme(tr.attr('data-scheme-id'), {
            template: tr.find('.sku-scheme-template').val(),
            active: tr.find('.sku-scheme-active').prop('checked')
        }, button);
    });
    $(document).on('click', '.sku-scheme-remove', function () {
        var button = $(this).prop('disabled', true);
        var tr = $(this).closest('tr');
        var label = $.trim(tr.find('td').first().text() || '');
        /* A destructive click on a branch policy row confirms in the
           operator's own words what falls back afterwards. */
        if (!window.confirm(PosnicPro.i18n.t('lang_sku_override_remove_confirm', 'Remove the SKU override for {target}? The business default template applies to it from then on - existing SKUs are not changed.').replace('{target}', label))) {
            button.prop('disabled', false);
            return;
        }
        PosnicPro.delete({ url: 'items/skuSchemes/' + tr.attr('data-scheme-id') }, function (response) {
            button.prop('disabled', false);
            if (response.type !== 'success') {
                PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_sku_override_remove_failed', 'Could not remove the SKU override.'));
                return;
            }
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_sku_override_removed', 'SKU override removed - the business default applies.'));
            loadSkuSchemes();
        }, function (xhr) {
            button.prop('disabled', false);
            var msg = '';
            try { msg = (JSON.parse(xhr.responseText) || {}).message || ''; } catch (e) { /* no body */ }
            PosnicPro.alert('error', msg || PosnicPro.i18n.t('lang_sku_override_remove_failed', 'Could not remove the SKU override.'));
        });
    });
    $(document).on('click', '#sku_override_add', function () {
        var button = $(this).prop('disabled', true);
        var chosen = String($('#sku_override_target').val() || '');
        var payload = {
            template: $('#sku_override_template').val(),
            active: true
        };
        if (chosen.indexOf('item-type:') === 0) payload.item_type = chosen.slice('item-type:'.length);
        else payload.subcategory_id = chosen.slice('subcategory:'.length);
        PosnicPro.post({ url: 'items/skuSchemes', data: JSON.stringify(payload) }, function (response) {
            button.prop('disabled', false);
            if (response.type !== 'success') {
                PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_sku_scheme_save_failed', 'Could not save the SKU scheme.'));
                return;
            }
            $('#sku_override_template').val('');
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_sku_override_added', 'SKU override added.'));
            loadSkuSchemes();
        }, function (xhr) {
            button.prop('disabled', false);
            var msg = '';
            try { msg = (JSON.parse(xhr.responseText) || {}).message || ''; } catch (e) { /* no body */ }
            PosnicPro.alert('error', msg || PosnicPro.i18n.t('lang_sku_scheme_save_failed', 'Could not save the SKU scheme.'));
        });
    });

    /* ---------------------------------------------------------------
       BC-008: branch item types with their live usage counts. Delete is
       only ever offered at zero usage - an in-use type shows its count as
       the reason it stays, and the server re-checks inside the write lock
       regardless of what this list displayed. */
    function itemTypesFailed() {
        PosnicPro.alert('error', PosnicPro.i18n.t('lang_item_types_load_failed', 'Could not load the item types. Please try again.'));
    }
    function renderItemTypeRows(types) {
        var host = $('#item_type_rows').empty();
        (types || []).forEach(function (type) {
            var usage = Number(type.usage_count) || 0;
            var tr = $('<tr></tr>').attr('data-type-id', type._id);
            $('<td></td>').text(type.name + (type.subcategory_label ? ' · ' + type.subcategory_label : '')).appendTo(tr);
            $('<td></td>').text(type.code || '').appendTo(tr);
            $('<td></td>').text(PosnicPro.i18n.t('lang_item_type_usage_count', '{count} items').replace('{count}', usage)).appendTo(tr);
            var action = $('<td class="text-right"></td>').appendTo(tr);
            if (usage === 0) {
                action.append($('<button type="button" class="btn btn-sm btn-outline-danger item-type-delete"></button>')
                    .text(PosnicPro.i18n.t('lang_delete', 'Delete'))
                    .attr('data-type-name', type.name));
            } else {
                action.append($('<button type="button" class="btn btn-sm btn-outline-secondary" disabled></button>')
                    .text(PosnicPro.i18n.t('lang_delete', 'Delete'))
                    .attr('title', PosnicPro.i18n.t('lang_item_type_in_use_hint', 'In use - move or delete its items first.')));
            }
            host.append(tr);
        });
        if (!host.children().length) {
            host.append($('<tr></tr>').append($('<td colspan="4" class="text-muted"></td>')
                .text(PosnicPro.i18n.t('lang_no_item_types_yet', 'No item types yet - seed the catalog above to create them.'))));
        }
    }
    function loadItemTypes() {
        if (!$('#item_type_rows').length) return;
        $('#item_type_status').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
        PosnicPro.get({ url: 'setup/item-types' }, function (response) {
            if (response.type !== 'success' || !Array.isArray(response.data)) { $('#item_type_status').text(''); itemTypesFailed(); return; }
            $('#item_type_status').text('');
            renderItemTypeRows(response.data);
        }, function () { $('#item_type_status').text(''); itemTypesFailed(); });
    }
    $(document).on('shown.bs.tab', 'a[href="#inv-sub-catalog"]', loadItemTypes);
    $(document).on('click', '.item-type-delete', function () {
        var button = $(this).prop('disabled', true);
        var tr = $(this).closest('tr');
        var name = $(this).attr('data-type-name') || '';
        if (!window.confirm(PosnicPro.i18n.t('lang_item_type_delete_confirm', 'Delete the item type "{name}"? No items use it. This does not touch any item, and you can seed the type again later.').replace('{name}', name))) {
            button.prop('disabled', false);
            return;
        }
        PosnicPro.delete({ url: 'setup/item-types/' + tr.attr('data-type-id') }, function (response) {
            button.prop('disabled', false);
            if (response.type !== 'success') {
                PosnicPro.alert(response.type || 'error', response.message || PosnicPro.i18n.t('lang_item_type_delete_failed', 'Could not delete the item type.'));
                return;
            }
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_item_type_deleted', 'Item type deleted.'));
            loadItemTypes();
            loadCatalogTree();
        }, function (xhr) {
            button.prop('disabled', false);
            /* The 409 refusal names the live usage count - show the server's
               own sentence rather than a generic failure. */
            var msg = '';
            try { msg = (JSON.parse(xhr.responseText) || {}).message || ''; } catch (e) { /* no body */ }
            PosnicPro.alert('error', msg || PosnicPro.i18n.t('lang_item_type_delete_failed', 'Could not delete the item type.'));
            loadItemTypes();
        });
    });

    $(document).on('shown.bs.tab', 'a[href="#inv-sub-identifiers"]', function () { loadIdentifierSetting(); refreshLegacySectionVisibility(); });
    /* A fresh shop has no legacy problem, so it never sees one: the repair
       section stays hidden unless the silent dry-run actually finds items
       that qualify. It appears exactly when there is something to repair
       and disappears again once nothing remains. */
    function refreshLegacySectionVisibility() {
        PosnicPro.post({ url: 'items/repair-legacy-skus', data: JSON.stringify({}) }, function (response) {
            if (response.type !== 'success' || !response.data) return;
            $('#legacy_sku_section').prop('hidden', !response.data.eligible);
        }, function () { /* silent - no repair noise on a healthy shop */ });
    }
    $(document).on('change', '#internal_identifiers_enabled,#internal_generate_barcode,#internal_generate_sku', function () {
        identifierConsentDirty = true;
    });
    $(document).on('change', '#internal_identifiers_enabled', function () {
        var enabled = $(this).prop('checked'), canWrite = !$('#internal_identifiers_enabled').prop('disabled');
        $('#internal_generate_barcode,#internal_generate_sku').prop('disabled', !canWrite || !enabled);
    });
    /* Numeric-SKU repair is a reviewed batch workflow. Settings only exposes
       the exceptional entry point; the row work happens on its own full page
       because a repair batch can be long enough that a settings-card table
       would hide exactly the rows the operator is meant to decide. */
    function legacyRepairFailed() {
        PosnicPro.alert('error', PosnicPro.i18n.t('lang_legacy_sku_repair_failed', 'Could not repair the legacy SKUs. Please try again.'));
    }
    function repairStatusLabel(status) {
        var labels = {
            relabeled: PosnicPro.i18n.t('lang_repair_status_relabeled', 'Relabeled'),
            repaired: PosnicPro.i18n.t('lang_repair_status_repaired', 'Repaired'),
            skipped: PosnicPro.i18n.t('lang_repair_status_skipped', 'Skipped'),
            unchanged: PosnicPro.i18n.t('lang_repair_status_unchanged', 'Unchanged'),
            failed: PosnicPro.i18n.t('lang_repair_status_failed', 'Failed')
        };
        return labels[status] || status || '';
    }
    function repairDecisionRows() {
        return $('#sku_review_rows tr').map(function () {
            var row = $(this);
            var relabel = row.find('.legacy-relabel-sku').prop('checked') === true;
            var fillBarcode = row.find('.legacy-fill-barcode').prop('checked') === true;
            var replacement = $.trim(row.find('.legacy-new-sku').val() || '');
            var expected = String(row.attr('data-expected-sku') || '');
            return {
                item_id: row.attr('data-item-id'),
                relabel_sku: relabel,
                fill_barcode: fillBarcode,
                sku_mode: replacement && replacement !== expected ? 'manual' : 'generated',
                sku: replacement
            };
        }).get();
    }
    function setSkuReviewApplyEnabled(enabled) {
        $('#sku_review_apply,#sku_review_apply_footer').prop('disabled', !enabled);
    }
    function updateSkuReviewBulkState() {
        var relabel = $('#sku_review_rows .legacy-relabel-sku');
        var barcode = $('#sku_review_rows .legacy-fill-barcode');
        $('#sku_review_relabel_all').prop('checked', relabel.length > 0 && relabel.filter(':checked').length === relabel.length);
        $('#sku_review_barcode_all').prop('checked', barcode.length > 0 && barcode.filter(':checked').length === barcode.length);
    }
    function updateSkuReviewSummary() {
        var rows = $('#sku_review_rows tr');
        var visible = rows.filter(function () { return $(this).css('display') !== 'none'; }).length;
        var skuChanges = rows.find('.legacy-relabel-sku:checked').length;
        var barcodes = rows.find('.legacy-fill-barcode:checked').length;
        $('#sku_review_summary').text(rows.length ? PosnicPro.i18n.t('lang_sku_review_summary', '{shown} of {total} shown · {sku} SKU changes · {barcodes} barcodes')
            .replace('{shown}', visible).replace('{total}', rows.length).replace('{sku}', skuChanges).replace('{barcodes}', barcodes) : '');
    }
    function applySkuReviewFilter() {
        var query = $.trim($('#sku_review_filter').val() || '').toLowerCase();
        $('#sku_review_rows tr').each(function () {
            var row = $(this);
            row.toggle(!query || String(row.attr('data-search') || '').indexOf(query) >= 0);
        });
        updateSkuReviewSummary();
    }
    function renderRepairReview(data) {
        var body = $('#sku_review_rows').empty();
        $('#sku_review_results').prop('hidden', true).empty();
        $('#sku_review_table_wrap').prop('hidden', !data.eligible);
        $('#sku_review_empty').prop('hidden', !!data.eligible);
        $('#sku_review_filter').prop('disabled', !data.eligible).val('');
        setSkuReviewApplyEnabled(!!data.eligible);
        if (!data.eligible) {
            $('#sku_review_summary').text('');
            return;
        }
        (data.preview || []).forEach(function (row) {
            var expected = row.expected_sku || '';
            var hasGeneratedReplacement = !!expected;
            var searchText = [row.name, row.sku, row.inferred_type || '', row.system_generated ? 'software generated' : ''].join(' ').toLowerCase();
            var tr = $('<tr></tr>')
                .attr('data-item-id', row.item_id)
                .attr('data-expected-sku', expected)
                .attr('data-search', searchText)
                .appendTo(body);
            var nameCell = $('<td></td>').appendTo(tr);
            nameCell.append($('<div></div>').text(row.name));
            if (row.system_generated) {
                nameCell.append($('<small class="d-block text-muted"></small>').text(PosnicPro.i18n.t('lang_system_generated_sku', 'Software generated')));
            }
            $('<td><code></code></td>').appendTo(tr).find('code').text(row.sku);
            var typeCell = $('<td></td>').appendTo(tr);
            if (row.inferred_type) typeCell.text(row.inferred_type);
            else typeCell.append($('<span class="badge badge-warning"></span>').text(PosnicPro.i18n.t('lang_typeless', 'Typeless')));
            /* A typeless row has no trustworthy generated replacement. Start
               it unchanged rather than offering a second meaningless numeric
               code; the operator can still tick it and type the correct SKU. */
            var relabelBox = $('<input type="checkbox" class="legacy-relabel-sku">').prop('checked', hasGeneratedReplacement);
            $('<td class="text-center"></td>').appendTo(tr).append(relabelBox);
            var input = $('<input type="text" class="form-control form-control-sm legacy-new-sku" maxlength="120" spellcheck="false">')
                .val(expected)
                .prop('disabled', !hasGeneratedReplacement);
            $('<td></td>').appendTo(tr).append(input);
            if (row.preview_error && !(row.typeless && !expected)) {
                input.closest('td').append($('<small class="d-block text-danger"></small>').text(row.preview_error));
            }
            var barcodeCell = $('<td class="text-center"></td>').appendTo(tr);
            if (row.has_barcode) {
                barcodeCell.append($('<small class="text-muted"></small>').text(PosnicPro.i18n.t('lang_barcode_present', 'Present')));
            } else {
                barcodeCell.append($('<input type="checkbox" class="legacy-fill-barcode">').prop('checked', true));
            }
            relabelBox.on('change', function () {
                input.prop('disabled', !relabelBox.prop('checked'));
                updateSkuReviewBulkState();
                updateSkuReviewSummary();
            });
            input.on('input', updateSkuReviewSummary);
        });
        updateSkuReviewBulkState();
        applySkuReviewFilter();
        if (data.truncated) {
            $('#sku_review_summary').text($('#sku_review_summary').text() + ' ' + PosnicPro.i18n.t('lang_sku_review_truncated', 'Only the first 200 eligible items are in this batch.'));
        }
    }
    function renderRepairResults(host, rows) {
        host.empty();
        var repaired = rows.filter(function (r) { return r.status === 'relabeled' || r.status === 'repaired'; });
        var failedRows = rows.filter(function (r) { return r.status === 'failed'; });
        host.append($('<p class="text-success"></p>').text(PosnicPro.i18n.t('lang_numeric_sku_repaired_count', '{count} item(s) repaired.').replace('{count}', repaired.length)));
        if (failedRows.length) {
            host.append($('<p class="text-danger"></p>').text(PosnicPro.i18n.t('lang_legacy_sku_some_failed', '{count} item(s) could not be relabeled.').replace('{count}', failedRows.length)));
        }
        var wrap = $('<div class="table-responsive" style="max-height:calc(100vh - 310px);overflow-y:auto;"></div>').appendTo(host);
        var table = $('<table class="table table-sm table-striped mb-0"></table>').appendTo(wrap);
        table.append($('<thead><tr><th></th><th></th><th></th><th></th><th></th></tr></thead>'));
        var headers = table.find('th');
        headers.eq(0).text(PosnicPro.i18n.t('lang_item_title', 'Item'));
        headers.eq(1).text(PosnicPro.i18n.t('lang_current', 'Current'));
        headers.eq(2).text(PosnicPro.i18n.t('lang_new_sku', 'New SKU'));
        headers.eq(3).text(PosnicPro.i18n.t('lang_fill_barcode', 'Fill barcode'));
        headers.eq(4).text(PosnicPro.i18n.t('lang_status_title', 'Status'));
        var body = $('<tbody></tbody>').appendTo(table);
        rows.forEach(function (row) {
            var tr = $('<tr></tr>').appendTo(body);
            $('<td></td>').appendTo(tr).text(row.name || row.item_id);
            $('<td><code></code></td>').appendTo(tr).find('code').text(row.previous_sku || '');
            $('<td><code></code></td>').appendTo(tr).find('code').text(row.sku || '-');
            $('<td></td>').appendTo(tr).text(row.barcode || (row.barcode_status === 'unchanged' ? PosnicPro.i18n.t('lang_barcode_present', 'Present') : '-'));
            var statusCell = $('<td></td>').appendTo(tr).text(repairStatusLabel(row.status));
            if (row.message) statusCell.append($('<small class="d-block text-danger"></small>').text(row.message));
        });
    }
    function openIdentifierSettings() {
        hasher.setHash('settings/general');
        var attempts = 0;
        var timer = setInterval(function () {
            if (++attempts > 50) { clearInterval(timer); return; }
            var core = document.querySelector('a[href="#core-tab-inventory"]');
            var nested = document.querySelector('a[href="#inv-sub-identifiers"]');
            if (!core || !nested) return;
            if (!core.classList.contains('active')) { core.click(); return; }
            if (!nested.classList.contains('active')) { nested.click(); return; }
            clearInterval(timer);
        }, 120);
    }
    function submitSkuReview() {
        setSkuReviewApplyEnabled(false);
        var decisions = repairDecisionRows();
        PosnicPro.post({ url: 'items/repair-legacy-skus', data: JSON.stringify({ confirm: true, decisions: decisions }) }, function (response) {
            if (response.type !== 'success' || !response.data) { setSkuReviewApplyEnabled(true); legacyRepairFailed(); return; }
            $('#sku_review_table_wrap').prop('hidden', true);
            $('#sku_review_empty').prop('hidden', true);
            $('#sku_review_filter').prop('disabled', true);
            $('#sku_review_summary').text('');
            setSkuReviewApplyEnabled(false);
            renderRepairResults($('#sku_review_results').prop('hidden', false), response.data.results || []);
            refreshLegacySectionVisibility();
        }, function () { setSkuReviewApplyEnabled(true); legacyRepairFailed(); });
    }
    PosnicPro.skureview = {
        showDataTablePage: function () {
            PosnicPro.HideSideBarModal();
            $('.page_loader,#osk-container').hide();
            $('.nav-link-active,.tab-pane-active,.dropdown-item,.vertical-menu li a').removeClass('active');
            $('#v-pills-inventory-tab,#view_items_page').addClass('active');
            $('#v-pills-inventory').addClass('show active');
            $('.page-title-box,#skureview').show();
            $('.dashboard_img_menu').hide();
            this.load();
        },
        load: function () {
            setSkuReviewApplyEnabled(false);
            $('#sku_review_summary').text(PosnicPro.i18n.t('lang_loading', 'Loading…'));
            $('#sku_review_results').prop('hidden', true).empty();
            PosnicPro.post({ url: 'items/repair-legacy-skus', data: JSON.stringify({}) }, function (response) {
                if (response.type !== 'success' || !response.data) { $('#sku_review_summary').text(''); legacyRepairFailed(); return; }
                renderRepairReview(response.data);
            }, function () { $('#sku_review_summary').text(''); legacyRepairFailed(); });
        }
    };
    $(document).on('click', '#legacy_sku_review', function () {
        hasher.setHash('items/sku-review');
    });
    $(document).on('input', '#sku_review_filter', applySkuReviewFilter);
    $(document).on('change', '#sku_review_relabel_all', function () {
        $('#sku_review_rows .legacy-relabel-sku').prop('checked', $(this).prop('checked')).trigger('change');
    });
    $(document).on('change', '#sku_review_barcode_all', function () {
        $('#sku_review_rows .legacy-fill-barcode').prop('checked', $(this).prop('checked'));
        updateSkuReviewSummary();
    });
    $(document).on('change', '#sku_review_rows .legacy-fill-barcode', function () {
        updateSkuReviewBulkState();
        updateSkuReviewSummary();
    });
    $(document).on('click', '#sku_review_apply,#sku_review_apply_footer', function () {
        submitSkuReview();
    });
    $(document).on('click', '#sku_review_back,#sku_review_cancel', openIdentifierSettings);

})();
$(document).on('click', '#inventory_approval_save', function () {
    var button = $(this).prop('disabled', true);
    var approvalActions = $('.inventory-approval-mode:checked').map(function () { return $(this).val(); }).get();
    PosnicPro.post({url:'mobile/v1/inventory/policy', data:JSON.stringify({enabled:$('#mobile_inventory_enabled').prop('checked'),approvalActions:approvalActions})}, function (r) {
        button.prop('disabled', false);
        PosnicPro.alert(Array.isArray(r.approvalActions) ? 'success' : 'error', Array.isArray(r.approvalActions) ? PosnicPro.i18n.t('lang_inventory_policy_saved', 'Inventory policy saved.') : PosnicPro.i18n.t('lang_could_not_save_inventory_policy', 'Could not save inventory policy.'));
    }, function () { button.prop('disabled', false); PosnicPro.alert('error', PosnicPro.i18n.t('lang_could_not_save_inventory_policy', 'Could not save inventory policy.')); });
});
