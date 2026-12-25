/*
 * Two faster ways to add items, beside the full form rather than instead of
 * it. Both pages post to the same endpoint with the same field names as the
 * full form, so an item added here is indistinguishable from one added the
 * long way. Deliberately NOT done: no barcode is invented for an item left
 * without one - the full form does not generate them either, and a catalogue
 * full of made-up codes is harder to fix than a catalogue with blanks.
 */
(function () {
    'use strict';

    /* Mirrors what the full form sends (items.js, PosnicPro.items.item);
       fields left out default server side: prices to 0, unit to "qty",
       status to regular. */
    function itemPayload(f) {
        return {
            name: f.name,
            selling_price: f.selling_price || 0,
            company_price: f.company_price || 0,
            mrp_price: f.mrp_price || 0,
            available_quantity: f.quantity || 0,
            barcode_id: f.barcode || '',
            sku_id: f.sku || '',
            category_id: f.category_id || '',
            category_name: f.category_name || '',
            unit: f.unit || '',
            unit_id: f.unit_id || '',
            tax_id: f.tax_id || '',
            tax_name: f.tax_name || '',
            tax: f.tax || 0,
            tax_type: f.tax_type || PosnicPro.local.get('tax_type') || 'inclusive',
            // The full form ships this checked, so an item added quickly counts
            // stock the same way as one added the long way.
            inventory: f.inventory !== false,
            // Sellable in New Sale by default (the full form ships this checked
            // too) - without it, bulk/quick items are hidden from every sale view.
            ecommerce: false,
            // Allow selling even when stock is 0 (industry-standard flexible
            // default). Stock is still tracked; the shopkeeper can restrict an
            // item later by unchecking "allow negative stock" on it.
            negative_stock: true,
            item_weight_machine_based: false,
            // Imageless items dress themselves (stable from the name).
            tile_color: (PosnicPro.autoTile && PosnicPro.autoTile(f.name).color) || '',
            tile_shape: (PosnicPro.autoTile && PosnicPro.autoTile(f.name).shape) || '',
            description: ''
        };
    }

    /*
     * Create one item. The endpoint answers 409 with status "exist" when an
     * identical item (same name, barcode and all three prices) is already on
     * file; that is reported as its own outcome rather than a failure.
     */
    function createItem(fields, onDone) {
        var params = {
            url: 'items',
            method: 'POST',
            data: JSON.stringify(itemPayload(fields))
        };
        PosnicPro.request(params, function (response) {
            if (response && response.type === 'success') {
                onDone({ ok: true, data: response.data });
            } else {
                onDone({ ok: false, message: (response && response.message) || 'Could not save' });
            }
        }, function (xhr) {
            var message = 'Could not save';
            var duplicate = false;
            try {
                var body = JSON.parse(xhr.responseText);
                message = body.message || message;
                duplicate = xhr.status === 409;
            } catch (e) {
                // A non-JSON body means the request never reached the handler -
                // the status line is the only thing left worth reporting.
                message = 'Could not save (' + (xhr.status || 'no response') + ')';
            }
            onDone({ ok: false, duplicate: duplicate, message: message });
        });
    }

    function num(sel) {
        var v = parseFloat($(sel).val());
        return isNaN(v) ? 0 : v;
    }

    PosnicPro.quickitems = {
        added: [],

        showDataTablePage: function () {
            PosnicPro.HideSideBarModal();
            $('.nav-link-active,.tab-pane-active,.dropdown-item').removeClass('active');
            $('.vertical-layout').removeClass('toggle-menu');
            $('.vertical-menu li a').removeClass('active');
            $('.page_loader,#osk-container').hide();
            $('.page-title-box,#quickitems').show();
            $('#v-pills-inventory-tab,#view_items_page').addClass('active');
            $('#v-pills-inventory').addClass('show active');

            PosnicPro.quickitems.loadOptions();
            PosnicPro.quickitems.bind();
            $('#qa_name').focus();
        },

        // The router calls showAdd for #/<module>/new; this page is the same
        // page either way.
        showAdd: function () {
            PosnicPro.quickitems.showDataTablePage();
        },

        bound: false,
        bind: function () {
            if (PosnicPro.quickitems.bound) return;
            PosnicPro.quickitems.bound = true;

            /* Enter moves on rather than submitting, so a catalogue can be
               keyed in without reaching for the mouse once per item. */
            $('#qa_name').on('keydown', function (e) {
                if (e.which === 13) {
                    e.preventDefault();
                    $('#qa_selling_price').focus();
                }
            });
            $('#qa_selling_price, #qa_quantity').on('keydown', function (e) {
                if (e.which === 13) {
                    e.preventDefault();
                    PosnicPro.quickitems.save();
                }
            });

            // Warn about a name already used, without blocking it: two items
            // can legitimately share a name at different sizes or prices.
            $('#qa_name').on('blur', function () {
                var name = $.trim($(this).val());
                if (!name) { $('#qa_name_hint').text(''); return; }
                var seen = PosnicPro.quickitems.added.filter(function (a) {
                    return a.name.toLowerCase() === name.toLowerCase();
                });
                $('#qa_name_hint').text(seen.length
                    ? 'You already added "' + name + '" in this sitting.' : '');
            });
        },

        toggleMore: function () {
            var $more = $('#qa_more');
            $more.slideToggle(120);
            $('#qa_more_toggle i').toggleClass('icon-chevron-down icon-chevron-up');
        },

        loadOptions: function () {
            if (PosnicPro.quickitems.optionsLoaded) return;
            PosnicPro.quickitems.optionsLoaded = true;

            PosnicPro.get({ url: 'categories/getCategoryAjaxList', data: 'query=' }, function (r) {
                var html = '<option value="" data-t="lang_no_category">No category</option>';
                $.each((r && r.suggestions) || [], function (i, c) {
                    html += '<option value="' + c.id + '" data-name="' + c.name + '">' + c.name + '</option>';
                });
                $('#qa_category').html(html);
            }, function () { /* a missing list must not stop the page working */ });

            PosnicPro.get({ url: 'setting/getUnitAjaxList', data: 'query=' }, function (r) {
                var html = '<option value="">qty</option>';
                $.each((r && r.suggestions) || [], function (i, u) {
                    html += '<option value="' + u.unit_id + '" data-value="' + u.unit_value + '">'
                        + u.unit_name + ' - ' + u.unit_value + '</option>';
                });
                $('#qa_unit').html(html);
            }, function () {});

            PosnicPro.get({ url: 'setting/getTaxAll', data: { tax_group: 'all' } }, function (r) {
                var html = '<option value="" data-t="lang_no_tax">No tax</option>';
                $.each((r && r.data) || [], function (i, t) {
                    html += '<option value="' + t.tax_id + '" data-name="' + t.tax_name + '"'
                        + ' data-value="' + t.tax_value + '">' + t.tax_name + '</option>';
                });
                $('#qa_tax').html(html);
                var def = PosnicPro.local.get('default_tax_id');
                if (def && $('#qa_tax option[value="' + def + '"]').length) $('#qa_tax').val(def);
            }, function () {});
        },

        save: function () {
            var name = $.trim($('#qa_name').val());
            if (!name) {
                PosnicPro.alert('error', PosnicPro.i18n.t('lang_an_item_needs_a_name', 'An item needs a name.'));
                $('#qa_name').focus();
                return false;
            }

            /* The server refuses the same numbers; catching them here keeps
               the bad item out BEFORE the write, with focus on the culprit. */
            var numericCheck = [
                ['#qa_selling_price', 'selling price'],
                ['#qa_company_price', 'cost price'],
                ['#qa_mrp_price', 'MRP']
            ];
            for (var n = 0; n < numericCheck.length; n++) {
                var raw = $.trim($(numericCheck[n][0]).val() || '');
                if (raw !== '' && (!isFinite(Number(raw)) || Number(raw) < 0)) {
                    PosnicPro.alert('error', 'Enter a valid non-negative ' + numericCheck[n][1] + '.');
                    $(numericCheck[n][0]).focus();
                    return false;
                }
            }
            var qtyRaw = $.trim($('#qa_quantity').val() || '');
            if (qtyRaw !== '') {
                var qtyNum = Number(qtyRaw);
                if (!isFinite(qtyNum) || qtyNum < 0) {
                    PosnicPro.alert('error', PosnicPro.i18n.t('lang_enter_a_valid_non_negative_quantity', 'Enter a valid non-negative quantity.'));
                    $('#qa_quantity').focus();
                    return false;
                }
                if (qtyNum > 10000000) {
                    PosnicPro.alert('error', 'The quantity ' + qtyNum + ' is not a realistic stock count. Check the number and try again.');
                    $('#qa_quantity').focus();
                    return false;
                }
            }

            var $cat = $('#qa_category').find('option:selected');
            var $unit = $('#qa_unit').find('option:selected');
            var $tax = $('#qa_tax').find('option:selected');

            var fields = {
                name: name,
                selling_price: num('#qa_selling_price'),
                company_price: num('#qa_company_price'),
                mrp_price: num('#qa_mrp_price'),
                quantity: num('#qa_quantity'),
                barcode: $.trim($('#qa_barcode').val()),
                sku: $.trim($('#qa_sku').val()),
                category_id: $('#qa_category').val() || '',
                category_name: $cat.data('name') || '',
                unit_id: $('#qa_unit').val() || '',
                unit: $unit.data('value') || '',
                tax_id: $('#qa_tax').val() || '',
                tax_name: $tax.data('name') || '',
                tax: $tax.data('value') || 0,
                inventory: $('#qa_track_inventory').is(':checked')
            };

            $('#qa_save').prop('disabled', true);
            createItem(fields, function (result) {
                $('#qa_save').prop('disabled', false);
                if (!result.ok) {
                    PosnicPro.alert('error', result.message);
                    return;
                }
                PosnicPro.quickitems.remember(name, fields.selling_price, result.data);
                PosnicPro.quickitems.clearForm();
            });
            return false;
        },

        remember: function (name, price, data) {
            PosnicPro.quickitems.added.unshift({
                name: name,
                price: price,
                id: (data && (data.id || data._id)) || ''
            });
            var html = '';
            $.each(PosnicPro.quickitems.added, function (i, a) {
                html += '<div class="d-flex justify-content-between align-items-center py-2"'
                    + ' style="border-bottom:1px solid rgba(0,0,0,.06);">'
                    + '<span style="color:inherit;">' + $('<i>').text(a.name).html() + '</span>'
                    + '<span>' + Number(a.price || 0).toFixed(2)
                    + (a.id ? ' <a href="#/items/' + a.id + '/edit" class="ml-2">edit</a>' : '')
                    + '</span></div>';
            });
            $('#qa_recent').html(html);
            $('#qa_count').text('(' + PosnicPro.quickitems.added.length + ')');
        },

        /*
         * Clear for the next item, but keep category, unit and tax - a
         * catalogue is entered in runs, so the classification usually holds
         * from one item to the next while the name and price never do.
         */
        clearForm: function () {
            $('#qa_name, #qa_selling_price, #qa_quantity, #qa_company_price,'
                + ' #qa_mrp_price, #qa_barcode, #qa_sku').val('');
            $('#qa_name_hint').text('');
            $('#qa_name').focus();
        }
    };

    /*
     * Current paste order. The pre-intake spreadsheet order had quantity after
     * cost; full-row pastes are classified conservatively so that quantity is
     * rejected or ignored in place, never shifted into barcode.
     */
    var COLUMNS = ['name', 'selling_price', 'company_price', 'barcode', 'category',
        'sku', 'unit', 'tax', 'mrp_price', 'supplier'];
    var LEGACY_COLUMNS = ['name', 'selling_price', 'company_price', 'quantity', 'barcode', 'category',
        'sku', 'unit', 'tax', 'mrp_price', 'supplier'];

    function compactPasteValue(value) {
        return $.trim(value == null ? '' : String(value));
    }

    function probableBarcode(value) {
        var v = compactPasteValue(value);
        if (!v || /\s/.test(v)) return false;
        if (/^\d+$/.test(v)) return v.length >= 6;
        return /^[A-Za-z0-9_-]{8,64}$/.test(v) && /\d/.test(v);
    }

    function numericPasteValue(value) {
        var v = compactPasteValue(value);
        return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(v) ? v : '';
    }

    /* A fourth cell is intrinsically ambiguous: it is the barcode in the
       current format and quantity in the legacy format. Barcode-shaped and
       category-shaped neighbours settle ordinary sheets; anything uncertain
       is treated as legacy so a stock count is refused rather than mis-filed. */
    function pasteLayout(cells) {
        var fourth = compactPasteValue(cells[3]);
        var fifth = compactPasteValue(cells[4]);
        if (!fourth) return probableBarcode(fifth) || /^\d+$/.test(fifth) ? 'legacy' : 'current';
        var numeric = numericPasteValue(fourth);
        if (!numeric) {
            if (/^\d+(?:\.\d+)?\D/.test(fourth) && probableBarcode(fifth)) return 'legacy';
            return 'current';
        }
        var digits = numeric.replace(/\D/g, '');
        if (digits.length >= 9 && !probableBarcode(fifth)) return 'current';
        if (fifth && !/\d/.test(fifth)) return 'current';
        return 'legacy';
    }

    var NUMERIC_COLUMNS = ['selling_price', 'company_price', 'mrp_price'];

    /* Price carry-forward copies prices only, never type, attributes,
       references or identifiers. A carried value is marked so a row
       containing nothing else is still empty; manual typing claims the
       cell, and paste writes remove the marker. */
    function bulkRowHasOperatorContent($tr) {
        var dirty = false;
        $tr.find('.bulk-cell').each(function () {
            if (dirty) return;
            var input = $(this);
            var col = input.data('col');
            var value = $.trim(input.val() || '');
            if (!value) return;
            if (input.attr('data-carried') === '1') return;
            if ((col === 'name' || col === 'sku') && input.attr('data-generated') === '1') return;
            dirty = true;
        });
        if (!dirty && typeEngine() && Object.keys(bulkReadAttributes($tr)).length) dirty = true;
        return dirty;
    }

    function applyBulkPriceCarryForward($tr) {
        if (!$tr || !$tr.length || $tr.data('priceCarryApplied')) return;
        var priceCols = ['company_price', 'selling_price', 'mrp_price'];
        var hasEmpty = priceCols.some(function (col) {
            return !$.trim($tr.find('input[data-col="' + col + '"]').val() || '');
        });
        if (!hasEmpty) return;
        var previous = $tr.prev('tr');
        if (!previous.length || !bulkRowHasOperatorContent(previous)) return;
        var copied = false;
        priceCols.forEach(function (col) {
            var target = $tr.find('input[data-col="' + col + '"]');
            if ($.trim(target.val() || '')) return;
            var value = $.trim(previous.find('input[data-col="' + col + '"]').val() || '');
            if (!value) return;
            target.val(value).attr('data-carried', '1');
            copied = true;
        });
        if (copied) $tr.data('priceCarryApplied', true);
    }

    /*
     * Posting a bare category name would produce items labelled with a
     * category nothing else in the app knows about, so a typed name is
     * matched against the real list and an unmatched name is reported rather
     * than quietly saved as a label. categoryIndex stays null when the list
     * is unreadable - unknown is different from "the shop has none".
     */
    var categoryIndex = null;

    function loadCategoryIndex() {
        PosnicPro.get({ url: 'categories/getCategoryAjaxList', data: 'query=' }, function (r) {
            categoryIndex = {};
            $.each((r && r.suggestions) || [], function (i, c) {
                categoryIndex[String(c.name).trim().toLowerCase()] = { id: c.id, name: c.name };
            });
        }, function () {
            categoryIndex = null;
        });
    }

    function resolveCategory(typed) {
        if (!typed) return { id: '', name: '' };
        if (!categoryIndex) return { id: '', name: typed };
        var hit = categoryIndex[String(typed).trim().toLowerCase()];
        return hit ? { id: hit.id, name: hit.name } : { id: '', name: typed, unknown: true };
    }

    /* A batch id is the grid's half of the idempotency contract: random,
       URL-safe, and meaningless beyond recognising a retry. */
    function newBatchId() {
        if (window.crypto && window.crypto.getRandomValues) {
            var bytes = new Uint8Array(16);
            window.crypto.getRandomValues(bytes);
            return Array.from(bytes, function (b) {
                return ('0' + b.toString(16)).slice(-2);
            }).join('');
        }
        return 'batch' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
    }

    /*
     * Whether internal identifier generation is permitted comes from the
     * branch document (items/internalIdentifierSettings, shared through
     * PosnicIdentifierSettings), not a browser cache. Generation is opt-in:
     * an unreadable or absent answer means off, and the server re-checks the
     * stored setting before generating regardless of what any grid believed.
     */
    function identifierSettings() {
        return window.PosnicIdentifierSettings ? window.PosnicIdentifierSettings.cached() : null;
    }

    function refreshIdentifierSettings() {
        if (window.PosnicIdentifierSettings) {
            window.PosnicIdentifierSettings.refresh(function () {
                PosnicPro.bulkitems.applyGenerationSetting();
            });
        }
    }

    function fill(template, values) {
        return String(template).replace(/\{([a-z_]+)\}/g, function (match, key) {
            return values[key] === undefined ? match : values[key];
        });
    }

    /* The shared scheme-driven intakeTypeEngine - deliberately not a second
       copy. A typed or scanned SKU is never overwritten. */
    var typeEngine = function () { return PosnicPro.intakeTypeEngine; };
    var bulkGenerateTimers = {};

    function typesAvailable() {
        return typeEngine() && typeEngine().types().length > 0;
    }

    function bulkTypeSelectHtml() {
        var html = '<select class="form-control form-control-sm bulk-type" aria-label="'
            + PosnicPro.i18n.t('lang_intake_item_type', 'Item type') + '">';
        html += '<option value="">—</option>';
        typeEngine().types().forEach(function (type) {
            html += '<option value="' + type._id + '">' + $('<i>').text(type.name).html() + '</option>';
        });
        return html + '</select>';
    }

    function bulkRowKey($tr) {
        var key = $tr.data('rowKey');
        if (!key) {
            key = 'r' + ($tr.index() + 1);
            $tr.data('rowKey', key);
        }
        return key;
    }

    function bulkRenderAttributes($tr) {
        if (!typeEngine()) return;
        var host = $tr.find('.bulk-attrs');
        var type = typeEngine().typeById($tr.find('select.bulk-type').val());
        typeEngine().renderInputs(host, bulkRowKey($tr), type, 'bulk-attr');
        bulkRefreshName($tr);
    }

    function bulkReadAttributes($tr) {
        if (!typeEngine()) return {};
        return typeEngine().readInputs($tr.find('.bulk-attrs'), 'bulk-attr');
    }

    /* A blank or engine-filled input may be rewritten; anything the operator
       typed themselves is never overwritten. Clearing back to blank hands
       control back to the engine. */
    function bulkGeneratedEditable(input) {
        return !$.trim(input.val() || '') || input.attr('data-generated') === '1';
    }

    function bulkRefreshName($tr) {
        if (!typeEngine()) return;
        var input = $tr.find('input[data-col="name"]');
        if (!input.length || !bulkGeneratedEditable(input)) return;
        var type = typeEngine().typeById($tr.find('select.bulk-type').val());
        if (!type) return;
        var attributes = bulkReadAttributes($tr);
        /* A bare type choice is exploration, not a row yet; one real signal
           (an attribute or a price) turns the suggestion on. */
        var signal = Object.keys(attributes).length
            || $.trim($tr.find('input[data-col="selling_price"]').val() || '');
        var suggestion = signal ? typeEngine().suggestedName(type, attributes) : '';
        if (suggestion && input.val() !== suggestion) {
            input.val(suggestion).attr('data-generated', '1');
        }
    }

    function bulkMaybeGenerate($tr) {
        if (!typeEngine()) return;
        if (!PosnicPro.bulkitems.generationChoice().sku) return;
        var typeId = $tr.find('select.bulk-type').val();
        var type = typeEngine().typeById(typeId);
        /* Typeless rows use the branch's default scheme, so "generate missing
           SKUs" also covers rows the type picker never touched. */
        var attributes = type ? bulkReadAttributes($tr) : {};
        /* Only the scheme's own segments gate the question, not the variant
           list: a {type}-{brand}-{seq} template generates as soon as brand is
           known, without waiting for a size the SKU never encodes. */
        var required = type ? typeEngine().schemeAttributeFields(type.sku_scheme) : [];
        if (required.some(function (field) { return !attributes[field]; })) return;
        /* A row the operator has not started must not burn a sequence
           number; one real signal - a typed name, price or attribute - is
           what makes the row exist. */
        if (!type) {
            var started = $.trim($tr.find('input[data-col="name"]').val() || '')
                || $.trim($tr.find('input[data-col="selling_price"]').val() || '');
            if (!started) return;
        }
        var sku = $tr.find('input[data-col="sku"]');
        if (!bulkGeneratedEditable(sku)) return;
        typeEngine().suggestSku(typeId, attributes, function (data) {
            /* Consent is revocable while the server is thinking: a late
               answer must not reintroduce a withdrawn generated value. */
            if (!PosnicPro.bulkitems.generationChoice().sku) return;
            if (!bulkGeneratedEditable(sku)) return; // the operator typed while the server thought
            sku.val(data.sku).attr('data-generated', '1').attr('data-sku-receipt', data.receipt || '');
            /* The SKU column lives behind 'More columns', so the status
               column mirrors the suggestion until the row is saved or edited -
               the generated identifier is always visible BEFORE the write. */
            if (!sku.is(':visible')) {
                var mirror = sku.closest('tr').find('.bulk-status');
                /* The mirror is a live copy of the generated value, so it is
                   replaced when regeneration answers - but overwriting an
                   unrelated validation error would hide the real problem. */
                if (mirror.length && (!$.trim(mirror.text() || '') || mirror.attr('data-sku-mirror') === '1')) {
                    mirror.text('SKU: ' + data.sku).css('color', '#6c757d')
                        .attr('data-sku-mirror', '1');
                }
            }
            /* Surface the server's over-length warnings rather than silently
               writing a SKU that risks not fitting labels and scanners. */
            var warns = (data && data.warnings) || [];
            if (warns.length) {
                var warner = sku.closest('tr').find('.bulk-status');
                if (warner.length) {
                    warner.text($.trim(warner.text() || '') + ( $.trim(warner.text() || '') ? ' · ' : '') + warns.join(' '))
                        .css('color', '#856404');
                }
            }
        }, function () {
            /* A generation failure is quiet, never a block: the cell stays
               editable and the batch can still save typed or blank values. */
        });
    }

    function bulkScheduleGenerate($tr) {
        var key = bulkRowKey($tr);
        clearTimeout(bulkGenerateTimers[key]);
        bulkGenerateTimers[key] = setTimeout(function () { bulkMaybeGenerate($tr); }, 400);
    }

    function bulkBindTypeEngine() {
        if (PosnicPro.bulkitems._typeBound) return;
        PosnicPro.bulkitems._typeBound = true;

        $('#bulk_rows').on('change', 'select.bulk-type', function () {
            var $tr = $(this).closest('tr');
            bulkRenderAttributes($tr);
            bulkScheduleGenerate($tr);
            /* Catalogues arrive in runs of one type: rows sprouted after the
               choice open with it already selected, and rows already rendered
               empty inherit it unless the operator typed anything into them. */
            if ($.trim($(this).val() || '')) PosnicPro.bulkitems.stickyType = $(this).val();
            var chosen = PosnicPro.bulkitems.stickyType;
            if (chosen) {
                $('#bulk_rows tr').each(function () {
                    var $other = $(this);
                    if ($other.is($tr)) return;
                    var sel = $other.find('select.bulk-type');
                    if (!sel.length || $.trim(sel.val() || '')) return;
                    var dirty = false;
                    $other.find('input.bulk-cell, .bulk-attr').each(function () {
                        if ($.trim($(this).val() || '')) dirty = true;
                    });
                    if (dirty) return;
                    sel.val(chosen);
                    bulkRenderAttributes($other);
                });
            }
        });
        $('#bulk_rows').on('input', '.bulk-attr', function () {
            var $tr = $(this).closest('tr');
            bulkRefreshName($tr);
            bulkScheduleGenerate($tr);
        });
        /* A hand edit claims the field; clearing it hands the field back. */
        $('#bulk_rows').on('input', 'input[data-col="name"], input[data-col="sku"]', function () {
            $(this).attr('data-generated', $.trim($(this).val() || '') ? '' : '1');
            if ($(this).data('col') === 'sku') {
                $(this).removeAttr('data-sku-receipt');
                var status = $(this).closest('tr').find('.bulk-status[data-sku-mirror="1"]');
                status.text('').removeAttr('data-sku-mirror').css('color', '');
                return;
            }
            /* The name is not a scheme input, so a generated SKU never
               regenerates for typing it. But a typeless row whose SKU is
               still blank has no other trigger: its first real content is
               what makes it a row. */
            var sku = $(this).closest('tr').find('input[data-col="sku"]');
            if (!$.trim(sku.val() || '')) bulkScheduleGenerate($(this).closest('tr'));
        });
        /* Internal barcodes are random values the server allocates inside
           the batch write itself, so there is no live scheme to ask. The grid
           marks blank-barcode content rows when the box is ticked and unmarks
           them when unticked, so the operator sees what will happen BEFORE it
           happens. */
        function refreshBarcodeMirror($tr) {
            var status = $tr.find('.bulk-status');
            var mirrored = status.attr('data-barcode-mirror') === '1';
            var on = $('#bulk_gen_barcode').is(':checked')
                && PosnicPro.bulkitems.generationChoice().barcode;
            var blank = !$.trim($tr.find('input[data-col="barcode"]').val() || '');
            var hasContent = $.trim($tr.find('input[data-col="name"]').val() || '')
                || $.trim($tr.find('input[data-col="selling_price"]').val() || '');
            if (!on || !blank || !hasContent || $tr.data('saved')) {
                if (mirrored) status.text('').removeAttr('data-barcode-mirror').css('color', '');
                return;
            }
            if (mirrored || status.attr('data-sku-mirror') || $.trim(status.text() || '')) return;
            status.text(PosnicPro.i18n.t('lang_bulk_barcode_on_save', 'barcode generated on save'))
                .css('color', '#6c757d').attr('data-barcode-mirror', '1');
        }
        PosnicPro.bulkitems._refreshBarcodeMirror = refreshBarcodeMirror;
        $(document).on('change', '#bulk_gen_barcode', function () {
            $(this).data('genManual', true);
            $('#bulk_rows tr').each(function () { refreshBarcodeMirror($(this)); });
        });
        /* Ticking the box resolves every eligible row immediately; unticking
           withdraws only SKUs the engine generated and the operator never
           edited. */
        $(document).on('change', '#bulk_gen_sku', function () {
            $(this).data('genManual', true);
            if ($(this).is(':checked')) {
                $('#bulk_rows tr').each(function () { bulkScheduleGenerate($(this)); });
                return;
            }
            Object.keys(bulkGenerateTimers).forEach(function (key) {
                clearTimeout(bulkGenerateTimers[key]);
                delete bulkGenerateTimers[key];
            });
            $('#bulk_rows input[data-col="sku"][data-generated="1"]').each(function () {
                var row = $(this).closest('tr');
                $(this).val('').removeAttr('data-generated').removeAttr('data-sku-receipt');
                /* With consent withdrawn there is no pending scheme SKU, so
                   its hidden-column mirror and any generation warning leave
                   with the value itself. */
                row.find('.bulk-status[data-sku-mirror="1"]')
                    .text('').removeAttr('data-sku-mirror').css('color', '');
            });
        });
    }

    PosnicPro.bulkitems = {
        /*
         * Name and price only, until asked otherwise. A shop with its list as
         * a file has CSV import; this page is for typing a lot of items, where
         * six columns of mostly-empty boxes just get in the way.
         */
        extraShown: false,

        toggleColumns: function () {
            PosnicPro.bulkitems.extraShown = !PosnicPro.bulkitems.extraShown;
            $('.bulk-extra').toggle(PosnicPro.bulkitems.extraShown);
            $('#bulk_columns_toggle').html(PosnicPro.bulkitems.extraShown
                ? '<i class="feather icon-columns mr-2"></i>Fewer columns'
                : '<i class="feather icon-columns mr-2"></i>More columns');
        },

        showDataTablePage: function () {
            PosnicPro.HideSideBarModal();
            $('.nav-link-active,.tab-pane-active,.dropdown-item').removeClass('active');
            $('.vertical-layout').removeClass('toggle-menu');
            $('.vertical-menu li a').removeClass('active');
            $('.page_loader,#osk-container').hide();
            $('.page-title-box,#bulkitems').show();
            $('#v-pills-inventory-tab,#view_items_page').addClass('active');
            $('#v-pills-inventory').addClass('show active');

            if (categoryIndex === null) loadCategoryIndex();
            PosnicPro.bulkitems.applyGenerationSetting();
            refreshIdentifierSettings();
            /* Types are fetched once per sitting and the answer can arrive
               after the first rows exist; existing rows gain their type
               selects then without disturbing anything already typed. */
            if (typeEngine()) {
                bulkBindTypeEngine();
                typeEngine().load(function () {
                    PosnicPro.bulkitems.rebuildTypeCells();
                });
            }
            if (!$('#bulk_rows tr').length) PosnicPro.bulkitems.addRows(8);
            /* The first question the row asks is the first visible field in
               DOM order - the type select in a typed shop, the name input
               where types do not exist. */
            var firstField = $('#bulk_rows tr:first').find('.bulk-cell, .bulk-attr, select.bulk-type').filter(function () {
                return !$(this).prop('disabled') && !$(this).prop('readonly') && $(this).is(':visible');
            }).first();
            if (firstField.length) firstField.trigger('focus');
        },

        /* Rows that predate the types answer gain their selects in place; a
           typeless shop hides the column entirely rather than asking a
           question with no answers. */
        rebuildTypeCells: function () {
            var available = typesAvailable();
            $('#bulk_table thead th.bulk-type-head').toggle(available);
            $('#bulk_rows tr').each(function () {
                var cell = $(this).find('td.bulk-type-cell');
                if (!available) { cell.hide(); return; }
                cell.show();
                if (!cell.find('select.bulk-type').length) {
                    cell.html(bulkTypeSelectHtml() + '<span class="bulk-attrs"></span>');
                } else {
                    /* A reseed mid-sitting can bring new types: refresh the
                       options in place, keeping each row's own choice. */
                    var sel = cell.find('select.bulk-type');
                    var chosen = sel.val();
                    sel.html($(bulkTypeSelectHtml()).html());
                    if (chosen) sel.val(chosen);
                }
            });
        },

        showAdd: function () {
            PosnicPro.bulkitems.showDataTablePage();
        },

        addRows: function (n, suppressCarry) {
            var start = $('#bulk_rows tr').length;
            var html = '';
            for (var i = 0; i < n; i++) {
                var r = start + i;
                var hidden = PosnicPro.bulkitems.extraShown ? '' : ' style="display:none;"';
                /* The type cell is never part of the paste contract - paste
                   maps columns by field name - and the whole column appears
                   only in a shop that HAS types. */
                var typeCell = typesAvailable()
                    ? '<td class="bulk-type-cell" style="min-width:150px;">' + bulkTypeSelectHtml() + '<span class="bulk-attrs"></span></td>'
                    : '<td class="bulk-type-cell" style="display:none;"></td>';
                html += '<tr data-row="' + r + '">'
                    + '<td class="text-muted bulk-rowno">' + (r + 1) + '</td>'
                    + typeCell
                    + '<td><input type="text" class="form-control form-control-sm bulk-cell"'
                    + ' data-col="name" maxlength="100"></td>'
                    + '<td><input type="number" step="0.01" min="0" class="form-control form-control-sm bulk-cell"'
                    + ' data-col="selling_price"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="number" step="0.01" min="0"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="company_price"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="text"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="barcode" maxlength="100"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="text"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="category" maxlength="100"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="text"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="sku" maxlength="100"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="text"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="unit" maxlength="50"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="text"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="tax" maxlength="100"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="number" step="0.01" min="0"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="mrp_price"></td>'
                    + '<td class="bulk-extra"' + hidden + '><input type="text"'
                    + ' class="form-control form-control-sm bulk-cell" data-col="supplier" maxlength="100"></td>'
                    + '<td class="bulk-status text-muted" style="font-size:12px;"></td>'
                    + '</tr>';
            }
            $('#bulk_rows').append(html);
            /* Rows sprouted after the operator chose a type open with that
               type already selected: catalogues are entered in runs. */
            if (typesAvailable() && PosnicPro.bulkitems.stickyType) {
                $('#bulk_rows tr').slice(start).each(function () {
                    var select = $(this).find('select.bulk-type');
                    if (select.length && !$.trim(select.val() || '')) {
                        select.val(PosnicPro.bulkitems.stickyType);
                        bulkRenderAttributes($(this));
                    }
                });
            }
            if (!suppressCarry) {
                $('#bulk_rows tr').slice(start).each(function () {
                    applyBulkPriceCarryForward($(this));
                });
            }
            PosnicPro.bulkitems.bind();
        },

        bound: false,
        bind: function () {
            if (PosnicPro.bulkitems.bound) return;
            PosnicPro.bulkitems.bound = true;

            /* Typing in the last row sprouts another, so nobody has to
               decide up front how many rows they need. */
            $('#bulk_rows').on('input', '.bulk-cell', function () {
                if ($(this).attr('data-carried')) $(this).removeAttr('data-carried');
                var $row = $(this).closest('tr');
                if (!$row.next('tr').length && $.trim($(this).val()) !== '') {
                    PosnicPro.bulkitems.addRows(1);
                }
                /* Typing again is the correction: a stale error banner from
                   the previous attempt is about a grid that no longer exists. */
                $('#bulk_status').empty();
                if (PosnicPro.bulkitems._refreshBarcodeMirror) {
                    PosnicPro.bulkitems._refreshBarcodeMirror($row);
                }
            });

            /* Unsaved rows arm the browser's leave confirmation; once every
               content row is saved the warning stands down. */
            if (!PosnicPro.bulkitems._unloadArmed) {
                PosnicPro.bulkitems._unloadArmed = true;
                window.addEventListener('beforeunload', function (event) {
                    var dirty = false;
                    $('#bulk_rows tr').each(function () {
                        if ($(this).data('saved')) return;
                        var f = PosnicPro.bulkitems.rowFields($(this));
                        if (COLUMNS.some(function (col) { return !!f[col]; })) dirty = true;
                    });
                    if (!dirty) return;
                    event.preventDefault();
                    event.returnValue = '';
                });
            }

            /* Enter walks the row's visible fields in DOM order and sprouts
               the next row at the end. */
            $('#bulk_rows').on('keydown', '.bulk-cell, .bulk-attr, select.bulk-type', function (e) {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                var $tr = $(this).closest('tr');
                var fields = $tr.find('.bulk-cell, .bulk-attr, select.bulk-type').filter(function () {
                    return !$(this).prop('disabled') && !$(this).prop('readonly') && $(this).is(':visible');
                }).get();
                var index = fields.indexOf(this);
                if (index !== -1 && index + 1 < fields.length) {
                    $(fields[index + 1]).trigger('focus');
                    return;
                }
                var next = $tr.next('tr');
                if (!next.length) {
                    PosnicPro.bulkitems.addRows(1);
                    next = $tr.next('tr');
                }
                applyBulkPriceCarryForward(next);
                var first = next.find('.bulk-cell, .bulk-attr, select.bulk-type').filter(function () {
                    return !$(this).prop('disabled') && !$(this).prop('readonly') && $(this).is(':visible');
                }).first();
                if (first.length) first.trigger('focus');
            });

            /* Excel puts tabs between cells and newlines between rows on the
               clipboard, so a spreadsheet block lands straight into the grid
               from wherever the cursor is, growing rows to fit. */
            $('#bulk_rows').on('paste', '.bulk-cell', function (e) {
                var text = (e.originalEvent || e).clipboardData.getData('text/plain');
                if (text.indexOf('\t') === -1 && text.indexOf('\n') === -1) return;
                e.preventDefault();

                var rows = text.replace(/\r/g, '').split('\n').filter(function (l) {
                    return $.trim(l) !== '';
                });
                var startRow = $(this).closest('tr').index();
                var startCol = COLUMNS.indexOf($(this).data('col'));

                var pasteRows = rows.map(function (line) { return line.split('\t'); });
                var layouts = pasteRows.map(function (cells) {
                    return startCol === 0 ? pasteLayout(cells) : 'current';
                });
                var hasLegacyQuantity = pasteRows.some(function (cells, rowIndex) {
                    return layouts[rowIndex] === 'legacy' && compactPasteValue(cells[3]) !== '';
                });
                if (hasLegacyQuantity) {
                    PosnicPro.bulkitems.status('error', PosnicPro.i18n.t('lang_bulk_quantity_column_not_accepted',
                        'This paste has a quantity column. Remove that column and paste again; stock is counted through purchases and receiving, not Bulk Item Add.'));
                    return;
                }

                var needed = startRow + rows.length - $('#bulk_rows tr').length;
                if (needed > 0) PosnicPro.bulkitems.addRows(needed, true);

                var landedInHidden = false;
                $.each(pasteRows, function (r, cells) {
                    var columns = layouts[r] === 'legacy' ? LEGACY_COLUMNS : COLUMNS;
                    var $tr = $('#bulk_rows tr').eq(startRow + r);
                    $.each(cells, function (c, value) {
                        var col = columns[startCol + c];
                        if (!col) return;
                        var $cell = $tr.find('[data-col="' + col + '"]');
                        // Always written, so a paste over existing rows
                        // replaces them rather than leaving stale values.
                        $cell.val($.trim(value)).removeAttr('data-carried').removeAttr('data-generated').removeAttr('data-sku-receipt');
                        if ($.trim(value) && $cell.closest('td').hasClass('bulk-extra')) {
                            landedInHidden = true;
                        }
                    });
                });

                /* Silently filling a hidden column would mean saving data
                   the person pasting never got to check. */
                if (landedInHidden && !PosnicPro.bulkitems.extraShown) {
                    PosnicPro.bulkitems.toggleColumns();
                }
                PosnicPro.bulkitems.status('info',
                    'Pasted ' + rows.length + ' row' + (rows.length === 1 ? '' : 's') + '. Check them, then Save all.');
            });
        },

        status: function (kind, message) {
            var colour = { info: '#0c5460', error: '#721c24', success: '#155724' }[kind] || '#0c5460';
            var background = { info: '#d1ecf1', error: '#f8d7da', success: '#d4edda' }[kind] || '#d1ecf1';
            $('#bulk_status').html('<div style="padding:10px 14px;border-radius:6px;margin-bottom:12px;'
                + 'background:' + background + ';color:' + colour + ';">' + message + '</div>');
        },

        rowFields: function ($tr) {
            var f = {};
            $tr.find('.bulk-cell').each(function () {
                f[$(this).data('col')] = $.trim($(this).val());
            });
            return f;
        },

        /*
         * Validate rows in the grid before writing them as one batch: the
         * server repeats every check itself, these exist for speed, not trust.
         */
        saveAll: function () {
            if (PosnicPro.bulkitems.inFlight) return;

            var entries = PosnicPro.bulkitems.collectEntries();
            if (!entries.length) {
                /* Not an error red: on a grid whose rows are already saved
                   this is simply the truth. */
                PosnicPro.bulkitems.status('info',
                    PosnicPro.i18n.t('lang_bulk_nothing_to_save', 'Nothing to save - every row with a name is already in.'));
                return;
            }

            if (PosnicPro.bulkitems.markInvalidEntries(entries)) {
                PosnicPro.bulkitems.status('error',
                    PosnicPro.i18n.t('lang_bulk_fix_rows_first', 'Fix the rows marked in the Status column - nothing has been written yet.'));
                return;
            }

            var generate = PosnicPro.bulkitems.generationChoice();
            var rows = entries.map(function (e) {
                return PosnicPro.bulkitems.batchRow(e, generate);
            });
            var batchId = PosnicPro.bulkitems.ensureBatchId();

            PosnicPro.bulkitems.inFlight = true;
            $('#bulk_save').prop('disabled', true);
            entries.forEach(function (e) {
                e.$tr.find('.bulk-status').text(PosnicPro.i18n.t('lang_bulk_checking_row', 'checking...')).css('color', '#6c757d');
            });
            PosnicPro.bulkitems.status('info',
                fill(PosnicPro.i18n.t('lang_bulk_checking_rows_count', 'Checking {count} rows...'), { count: rows.length }));

            PosnicPro.request({
                url: 'items/intake-batches',
                method: 'POST',
                data: JSON.stringify({ batch_id: batchId, rows: rows })
            }, function (response) {
                PosnicPro.bulkitems.finishFlight();
                PosnicPro.bulkitems.handleBatchResponse(entries, response);
            }, function (xhr) {
                /* A validation rejection is an ordinary answer, not a
                 * transport failure - it carries the same row review in its
                 * body, just with a 4xx status.
                 */
                var body = null;
                try { body = JSON.parse(xhr.responseText); } catch (e) { /* not a review */ }
                if (body && (body.rows || (body.data && body.data.rows))) {
                    PosnicPro.bulkitems.finishFlight();
                    PosnicPro.bulkitems.handleBatchResponse(entries, body.data && body.data.rows ? body.data : body);
                    return;
                }
                if (xhr.status === 404) {
                    /* An older API does not know the batch endpoint yet;
                       fall back to the row-at-a-time write. */
                    PosnicPro.bulkitems.finishFlight();
                    PosnicPro.bulkitems.saveAllLegacy(entries);
                    return;
                }
                PosnicPro.bulkitems.finishFlight();
                entries.forEach(function (e) {
                    e.$tr.find('.bulk-status').text('not written').css('color', '#721c24');
                });
                /* The batch id is kept: if the server did write some of this
                 * batch before the connection dropped, the retry is recognised
                 * as the same batch rather than written again.
                 */
                PosnicPro.bulkitems.status('error',
                    PosnicPro.i18n.t('lang_bulk_save_no_response',
                        'No answer from the server - nothing in the grid has changed. Try again; a retry cannot double-enter these rows.')
                        + ' (' + (xhr.status || 'no response') + ')');
            });
        },

        inFlight: false,
        finishFlight: function () {
            PosnicPro.bulkitems.inFlight = false;
            $('#bulk_save').prop('disabled', false);
        },

        /* Rows worth writing: unsaved, with something typed in them. The row
           key is stable for the life of the row and is the idempotency handle
           the server uses to recognise a retried row. */
        collectEntries: function () {
            var entries = [];
            $('#bulk_rows tr').each(function (index) {
                var $tr = $(this);
                if ($tr.data('saved')) return;
                var f = PosnicPro.bulkitems.rowFields($tr);
                var hasContent = COLUMNS.some(function (col) {
                    if (!f[col]) return false;
                    /* Engine suggestions are not evidence a row exists:
                       without this distinction every barely touched row
                       would become a nameless catalogue entry. */
                    if ($tr.find('input[data-col="' + col + '"]').attr('data-carried') === '1') {
                        return false;
                    }
                    if ((col === 'name' || col === 'sku')
                        && $tr.find('input[data-col="' + col + '"]').attr('data-generated') === '1') {
                        return false;
                    }
                    return true;
                });
                if (!hasContent && typeEngine() && Object.keys(bulkReadAttributes($tr)).length) hasContent = true;
                if (!hasContent) return;
                var key = $tr.data('rowKey');
                if (!key) {
                    key = 'r' + (index + 1);
                    $tr.data('rowKey', key);
                }
                entries.push({ $tr: $tr, fields: f, key: key, rowNum: index + 1 });
            });
            return entries;
        },

        markInvalidEntries: function (entries) {
            var bad = 0;
            var barcodeRows = {};
            var skuRows = {};

            function mark(e, field, message) {
                bad++;
                e.$tr.find('.bulk-status')
                    .text(field + ': ' + message)
                    .css('color', '#721c24')
                    .attr('title', 'row ' + e.rowNum + ' · ' + field + ': ' + message);
            }

            entries.forEach(function (e) {
                e.$tr.find('.bulk-status').text('').removeAttr('title');
                if (!e.fields.name) {
                    mark(e, 'name', PosnicPro.i18n.t('lang_an_item_needs_a_name', 'An item needs a name.'));
                    return;
                }
                NUMERIC_COLUMNS.forEach(function (col) {
                    if (!e.fields[col]) return;
                    if (isNaN(parseFloat(e.fields[col]))) {
                        mark(e, col, PosnicPro.i18n.t('lang_bulk_not_a_number', 'not a number'));
                    } else if (parseFloat(e.fields[col]) < 0) {
                        mark(e, col, PosnicPro.i18n.t('lang_bulk_not_negative', 'cannot be negative'));
                    }
                });
                if (e.fields.barcode) {
                    var b = e.fields.barcode;
                    if (barcodeRows[b]) {
                        mark(e, 'barcode', fill(PosnicPro.i18n.t('lang_bulk_same_as_row', 'same as row {row}'), { row: barcodeRows[b] }));
                    } else {
                        barcodeRows[b] = e.rowNum;
                    }
                }
                if (e.fields.sku) {
                    var s = e.fields.sku;
                    if (skuRows[s]) {
                        mark(e, 'sku', fill(PosnicPro.i18n.t('lang_bulk_same_as_row', 'same as row {row}'), { row: skuRows[s] }));
                    } else {
                        skuRows[s] = e.rowNum;
                    }
                }
            });
            return bad;
        },

        /*
         * The row shape of the intake batch contract. Generation flags go
         * only on rows whose value is blank - a typed or scanned code is
         * never handed back to be replaced.
         */
        batchRow: function (e, generate) {
            var f = e.fields;
            var skuCell = e.$tr.find('input[data-col="sku"]');
            return {
                row_key: e.key,
                name: f.name,
                sku: f.sku || '',
                sku_generation_receipt: skuCell.attr('data-generated') === '1'
                    ? (skuCell.attr('data-sku-receipt') || '')
                    : '',
                barcode: f.barcode || '',
                alternate_barcodes: [],
                selling_price: parseFloat(f.selling_price) || 0,
                cost_price: parseFloat(f.company_price) || 0,
                mrp_price: $.trim(f.mrp_price || '') === '' ? null : parseFloat(f.mrp_price),
                category: f.category || '',
                unit: f.unit || '',
                tax: f.tax || '',
                supplier: f.supplier || '',
                /* Scheme attributes travel with the row so a review that
                   saw them is never a commit that lost them. */
                item_type: $.trim(e.$tr.find('select.bulk-type').val() || ''),
                attributes: bulkReadAttributes(e.$tr),
                generate: {
                    sku: !!(generate.sku && !f.sku),
                    barcode: !!(generate.barcode && !f.barcode)
                }
            };
        },

        /*
         * Apply the server's row review to the grid: created rows lock with
         * their status cleared, rows already on file lock but keep their
         * note, rejected rows stay editable with the server's message.
         */
        handleBatchResponse: function (entries, response) {
            var rows = (response && response.rows) || [];
            var byKey = {};
            rows.forEach(function (r) { byKey[r.row_key] = r; });

            var created = 0, existing = 0, rejected = 0;
            entries.forEach(function (e) {
                var r = byKey[e.key];
                if (!r) {
                    // A row the review does not mention was not written.
                    e.$tr.find('.bulk-status').text('not written').css('color', '#721c24');
                    rejected++;
                    return;
                }
                if (r.status === 'created' || r.status === 'existing') {
                    e.$tr.data('saved', true);
                    e.$tr.find('.bulk-cell').prop('readonly', true).css('background', '#f6f6f6');
                    /* Lock the type select and attribute inputs too: an
                       editable-looking control whose edits silently go
                       nowhere is a lie. */
                    e.$tr.find('select.bulk-type, .bulk-attr').prop('disabled', true)
                        .css('background', '#f6f6f6');
                    /* Write the server's authoritative generated SKU/barcode
                       back into the locked row so they are readable exactly
                       as they now exist in the catalogue. */
                    if (r.itemid) {
                        var skuCell = e.$tr.find('input[data-col="sku"]');
                        if (skuCell.length && !$.trim(skuCell.val() || '')) skuCell.val(r.itemid);
                    }
                    if (r.barcode_id) {
                        var bcCell = e.$tr.find('input[data-col="barcode"]');
                        if (bcCell.length && !$.trim(bcCell.val() || '')) bcCell.val(r.barcode_id);
                    }
                    if (r.status === 'created') {
                        created++;
                        var ids = [];
                        if (r.itemid) ids.push('SKU ' + r.itemid);
                        if (r.barcode_id) ids.push('barcode ' + r.barcode_id);
                        e.$tr.find('.bulk-status')
                            .text(ids.length ? ids.join(' · ') : '')
                            .css('color', '#155724')
                            .removeAttr('title').removeAttr('data-sku-mirror').removeAttr('data-barcode-mirror');
                    } else {
                        existing++;
                        e.$tr.find('.bulk-status')
                            .text(PosnicPro.i18n.t('lang_bulk_already_on_file', 'already on file'))
                            .css('color', '#856404');
                    }
                    return;
                }
                rejected++;
                var errors = (r.errors && r.errors.length ? r.errors : null);
                var text, title;
                if (errors) {
                    text = errors.map(function (err) {
                        return (typeof err === 'object' && err)
                            ? ((err.field ? err.field + ': ' : '') + (err.message || ''))
                            : String(err);
                    }).join('; ');
                    title = 'row ' + e.rowNum + ' · ' + text;
                } else {
                    text = PosnicPro.i18n.t('lang_bulk_rejected_row', 'rejected');
                    title = 'row ' + e.rowNum;
                }
                e.$tr.find('.bulk-status').text(text).css('color', '#721c24').attr('title', title);
            });

            var overall = response && response.status;
            if (overall === 'partial-failure') {
                /* The batch id is deliberately kept: retrying under the same
                 * id is what lets the server recognise finished rows instead
                 * of writing twice.
                 */
                PosnicPro.bulkitems.status('error',
                    fill(PosnicPro.i18n.t('lang_bulk_partial_failure',
                        '{created} written before the batch stopped - the rest were NOT written. Fix the marked rows and save again; finished rows cannot be written twice.'),
                        { created: created }));
                return;
            }

            // A definite answer - all written, or validation rejected before
            // any write - means the next grid is a new batch, not a retry.
            // Generation consent is per batch, so the boxes reset with it -
            // to the policy default, ticked again for the fresh batch.
            PosnicPro.bulkitems.batchId = null;
            $('#bulk_gen_barcode,#bulk_gen_sku').removeData('genManual');
            PosnicPro.bulkitems.applyGenerationSetting();

            if (!rejected) {
                var msg = existing
                    ? fill(PosnicPro.i18n.t('lang_bulk_created_existing_count',
                        '{created} created; {existing} already on file.'), { created: created, existing: existing })
                    : fill(PosnicPro.i18n.t('lang_bulk_created_count', '{created} created.'), { created: created });
                PosnicPro.bulkitems.status('success', msg);
            } else if (!created && !existing) {
                PosnicPro.bulkitems.status('error',
                    PosnicPro.i18n.t('lang_bulk_rejected_nothing_written',
                        'Nothing was written - see the Status column, fix the rows and save again.'));
            } else {
                var mixedMessage = existing
                    ? PosnicPro.i18n.t('lang_bulk_mixed_existing_rejected',
                        '{created} created; {existing} already on file; {rejected} need attention - see the Status column.')
                    : PosnicPro.i18n.t('lang_bulk_mixed_rejected',
                        '{created} created; {rejected} need attention - see the Status column.');
                PosnicPro.bulkitems.status('error',
                    fill(mixedMessage, {
                        created: created,
                        existing: existing,
                        rejected: rejected
                    }));
            }
        },

        /*
         * Row-at-a-time writing for an API that predates the batch endpoint
         * (mixed-version tills). References are resolved here because the old
         * endpoint does not resolve names.
         */
        saveAllLegacy: function (entries) {
            PosnicPro.bulkitems.status('info',
                fill(PosnicPro.i18n.t('lang_bulk_legacy_saving_count', 'Saving {count} items one at a time (older server)...'), { count: entries.length }));

            var saved = 0, failed = 0;
            function next(i) {
                if (i >= entries.length) {
                    var doneMessage = failed
                        ? PosnicPro.i18n.t('lang_bulk_legacy_done_failed',
                            '{saved} saved; {failed} need attention - see the Status column.')
                        : PosnicPro.i18n.t('lang_bulk_legacy_done', '{saved} saved.');
                    PosnicPro.bulkitems.status(failed ? 'error' : 'success',
                        fill(doneMessage, { saved: saved, failed: failed }));
                    return;
                }
                var e = entries[i];
                e.$tr.find('.bulk-status').text('saving...').css('color', '#6c757d');

                var category = resolveCategory(e.fields.category);
                if (category.unknown) {
                    failed++;
                    e.$tr.find('.bulk-status')
                        .text('no category "' + e.fields.category + '"')
                        .css('color', '#856404');
                    next(i + 1);
                    return;
                }

                createItem({
                    name: e.fields.name,
                    selling_price: parseFloat(e.fields.selling_price) || 0,
                    company_price: parseFloat(e.fields.company_price) || 0,
                    mrp_price: parseFloat(e.fields.mrp_price) || 0,
                    barcode: e.fields.barcode || '',
                    sku: e.fields.sku || '',
                    category_id: category.id,
                    category_name: category.name,
                    inventory: true
                }, function (result) {
                    if (result.ok) {
                        saved++;
                        e.$tr.data('saved', true);
                        e.$tr.find('.bulk-cell').prop('readonly', true).css('background', '#f6f6f6');
                        e.$tr.find('select.bulk-type, .bulk-attr').prop('disabled', true)
                            .css('background', '#f6f6f6');
                        e.$tr.find('.bulk-status').text('').removeAttr('title');
                    } else {
                        failed++;
                        e.$tr.find('.bulk-status')
                            .text(result.duplicate ? 'already exists' : result.message)
                            .css('color', result.duplicate ? '#856404' : '#721c24');
                    }
                    next(i + 1);
                });
            }
            next(0);
        },

        /*
         * One batch id per logical batch: it rotates after a definite answer
         * and survives a lost connection or partial failure, because the
         * server may already hold some of these rows under this id and only
         * the same id protects the retry from writing them again.
         */
        batchId: null,
        ensureBatchId: function () {
            if (!PosnicPro.bulkitems.batchId) {
                PosnicPro.bulkitems.batchId = newBatchId();
            }
            return PosnicPro.bulkitems.batchId;
        },

        /*
         * Identifier generation is a shop setting plus a visible per-batch
         * opt-out: the boxes start ticked when the setting is on, a manual
         * untick is respected for the batch and never silently re-ticked.
         */
        applyGenerationSetting: function () {
            var s = identifierSettings();
            var on = !!(s && s.enabled);
            $('#bulk_generate_box').toggle(on);
            $('#bulk_gen_barcode_wrap').toggle(on && !!s.generate_barcode);
            $('#bulk_gen_sku_wrap').toggle(on && !!s.generate_sku);
            if (!on) {
                $('#bulk_gen_barcode,#bulk_gen_sku').prop('checked', false);
                return;
            }
            if (s.generate_barcode && !$('#bulk_gen_barcode').data('genManual')) $('#bulk_gen_barcode').prop('checked', true);
            if (s.generate_sku && !$('#bulk_gen_sku').data('genManual')) $('#bulk_gen_sku').prop('checked', true);
        },

        generationChoice: function () {
            var s = identifierSettings();
            var on = !!(s && s.enabled);
            return {
                barcode: !!(on && s.generate_barcode && $('#bulk_gen_barcode').is(':checked')),
                sku: !!(on && s.generate_sku && $('#bulk_gen_sku').is(':checked'))
            };
        },

        clear: function () {
            // Only the rows that have not been written yet: clearing the grid
            // must never suggest that saved items were undone.
            $('#bulk_rows tr').each(function () {
                if ($(this).data('saved')) return;
                var row = $(this);
                row.find('.bulk-cell').val('').prop('readonly', false).css('background', '')
                    .removeAttr('data-generated').removeAttr('data-sku-receipt').removeAttr('data-carried');
                row.removeData('priceCarryApplied');
                /* Type and attribute inputs are row content too. */
                row.find('select.bulk-type').val('').prop('disabled', false).css('background', '');
                row.find('.bulk-attr').val('').prop('disabled', false).css('background', '');
                if (typeEngine()) bulkRenderAttributes(row);
                row.find('.bulk-status').text('').removeAttr('title').removeAttr('data-sku-mirror').removeAttr('data-barcode-mirror').css('color', '');
                row.removeData('rowKey');
            });
            // A fresh grid is a fresh batch: generation consent does not
            // carry over.
            PosnicPro.bulkitems.batchId = null;
            $('#bulk_gen_barcode,#bulk_gen_sku').removeData('genManual');
            PosnicPro.bulkitems.applyGenerationSetting();
            PosnicPro.bulkitems.status('info', 'Unsaved rows cleared. Items already saved are untouched.');
        }
    };

    /* The same create flow as a popup: sale and purchase searches open it
       when a typed name matches nothing. */
    PosnicPro.quickitems.popup = function (name, onCreated, options) {
        if (!$('#quick_item_modal').length) {
            $('body').append(
                '<div class="modal fade" id="quick_item_modal" tabindex="-1" role="dialog" aria-hidden="true">' +
                '<div class="modal-dialog modal-dialog-centered modal-sm" role="document"><div class="modal-content">' +
                '<div class="modal-header py-2"><h5 class="modal-title"><lang class="lang_new_item">New item</lang></h5>' +
                '<button type="button" class="close" data-dismiss="modal">&times;</button></div>' +
                '<div class="modal-body">' +
                '<label class="mb-0 small text-muted" for="quick_item_name"><lang class="lang_name_title">Name</lang></label>' +
                '<input type="text" class="form-control mb-2" id="quick_item_name" maxlength="100" autocomplete="off">' +
                '<span id="quick_item_cost_wrap">' +
                '<label class="mb-0 small text-muted" for="quick_item_cost"><lang class="lang_po_cost">Purchase cost</lang></label>' +
                '<input type="number" min="0" step="any" class="form-control mb-2 text-right" id="quick_item_cost" placeholder="0.00" autocomplete="off">' +
                '</span>' +
                '<label class="mb-0 small text-muted" for="quick_item_price"><lang class="lang_selling_price_2">Selling price</lang></label>' +
                '<input type="number" min="0" step="any" class="form-control mb-2 text-right" id="quick_item_price" placeholder="0.00" autocomplete="off">' +
                '<label class="mb-0 small text-muted" for="quick_item_qty"><lang class="lang_stock_on_hand">Stock on hand</lang></label>' +
                '<input type="number" min="0" step="any" class="form-control text-right" id="quick_item_qty" placeholder="0" autocomplete="off">' +
                '<small class="text-muted d-block mt-2"><lang class="lang_saved_to_your_items_add_details_anytime_fr">Saved to your items - add details anytime from the Items page.</lang></small>' +
                '</div>' +
                '<div class="modal-footer py-2">' +
                '<button type="button" class="btn btn-secondary-rgba" data-dismiss="modal"><lang class="lang_cancel_title">Cancel</lang></button>' +
                '<button type="button" class="btn btn-primary" id="quick_item_save"><lang class="lang_save_item">Save item</lang></button>' +
                '</div></div></div></div>');
            $('#quick_item_name').on('keydown', function (e) {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                var purchasing = PosnicPro.quickitems._popupOptions && PosnicPro.quickitems._popupOptions.context === 'purchase';
                $(purchasing ? '#quick_item_cost' : '#quick_item_price').focus();
            });
            $('#quick_item_cost,#quick_item_price,#quick_item_qty').on('keydown', function (e) {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                var purchasing = PosnicPro.quickitems._popupOptions && PosnicPro.quickitems._popupOptions.context === 'purchase';
                if (purchasing && this.id === 'quick_item_cost') { $('#quick_item_price').focus(); return; }
                $('#quick_item_save').click();
            });
            $('#quick_item_save').on('click', function () { PosnicPro.quickitems._popupSave(); });
        }
        PosnicPro.quickitems._onCreated = onCreated || null;
        PosnicPro.quickitems._popupOptions = options || {};
        var purchasing = PosnicPro.quickitems._popupOptions.context === 'purchase';
        $('#quick_item_cost_wrap').toggle(purchasing);
        $('#quick_item_qty').toggle(!purchasing);
        $('label[for="quick_item_qty"]').toggle(!purchasing);
        $('#quick_item_name').val(name || '');
        $('#quick_item_cost,#quick_item_price,#quick_item_qty').val('');
        $('#quick_item_modal').modal('show');
        setTimeout(function () {
            var target = name ? (purchasing ? '#quick_item_cost' : '#quick_item_price') : '#quick_item_name';
            $(target).focus();
        }, 400);
    };

    PosnicPro.quickitems._popupSave = function () {
        var name = $.trim($('#quick_item_name').val());
        if (!name) { $('#quick_item_name').focus(); return; }
        var price = parseFloat($('#quick_item_price').val());
        var cost = parseFloat($('#quick_item_cost').val());
        var purchasing = PosnicPro.quickitems._popupOptions && PosnicPro.quickitems._popupOptions.context === 'purchase';
        /* A purchase order is the commercial plan, not physical stock. The
           quick-created catalog row therefore starts at zero here; the order
           line carries the quantity and receiving writes stock later. */
        var qty = purchasing ? 0 : parseFloat($('#quick_item_qty').val());
        // The sale page caches the shop default tax for quick sales - a new
        // item born at the till inherits it when available.
        var t = (PosnicPro.sales && PosnicPro.sales.quickSale && PosnicPro.sales.quickSale._tax) || null;
        $('#quick_item_save').prop('disabled', true);
        createItem({
            name: name,
            selling_price: isNaN(price) ? 0 : price,
            company_price: isNaN(cost) ? 0 : cost,
            mrp_price: isNaN(price) ? 0 : price,
            quantity: isNaN(qty) ? 0 : qty,
            tax_id: (t && t.id) || '',
            tax_name: (t && t.name) || '',
            tax: (t && t.value) || 0,
            inventory: true
        }, function (result) {
            $('#quick_item_save').prop('disabled', false);
            if (!result.ok) {
                PosnicPro.alert(result.duplicate ? 'warning' : 'error', result.message);
                return;
            }
            $('#quick_item_modal').modal('hide');
            PosnicPro.alert('success', PosnicPro.i18n.t('lang_item_saved', 'Item saved'));
            var id = (result.data && (result.data.id || result.data._id)) || '';
            var cb = PosnicPro.quickitems._onCreated;
            PosnicPro.quickitems._onCreated = null;
            if (cb) {
                cb(id, {
                    name: name,
                    selling_price: isNaN(price) ? 0 : price,
                    company_price: isNaN(cost) ? 0 : cost,
                    quantity: isNaN(qty) ? 0 : qty
                });
            }
        });
    };
}());
