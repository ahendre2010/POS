/*
 * Purchase intake (docs/research/inventory-onboarding-design.md): the
 * purchase-driven inventory onboarding workflow. A supplier invoice or
 * packing list is pasted or scanned into a spreadsheet-like grid, reviewed
 * server-side WITHOUT writing anything, and committed as one idempotent
 * batch: catalog items plus exactly one purchase order.
 *
 * The workflow shape comes straight from the benchmark: Square/Loyverse
 * purchase-order CSV imports, scan-to-receive and duplicate review - but
 * offline-first and review-before-write, because a till cannot ask a cloud
 * whether a barcode is already taken.
 *
 * Scanner input needs no special hardware handling: a keyboard-wedge
 * scanner types the code and presses Enter, so the barcode column is an
 * ordinary text input and Enter advances the row.
 *
 * Item creation, generation and barcode validation live server-side in the
 * catalog batch boundary; this module never constructs items itself.
 */
PosnicPro.purchaseIntake = (function () {
    /* item_type stays LAST: paste fills columns positionally, so a column
       inserted anywhere else would silently shift every spreadsheet a shop
       already has. It is not a pasted column - the type is chosen per row. */
    var COLUMNS = ['barcode', 'sku', 'name', 'quantity', 'cost_price', 'selling_price', 'mrp_price', 'category', 'unit', 'tax', 'item_type'];
    var state = {
        batchId: null,
        reviewToken: null,
        review: null,
        decisions: {},      // row_key -> { resolution, existing_item_id }
        committed: null,
        busy: false,
        itemTypes: null,     // seeded types from GET setup/item-types
        colourMaster: [],    // best-effort typeahead values, free entry regardless
        variantMasters: {},  // lowercase master name -> values; Brand included when one exists
        generateTimers: {},  // stable row key -> debounce handle
        nextRow: 1,          // physical supplier row numbers are stable; removal never renumbers survivors
        mode: 'quick'        // quick typed rows are the default; paste is a mode, not the door
    };

    function t(key, english) {
        return PosnicPro.i18n && PosnicPro.i18n.t ? PosnicPro.i18n.t(key, english) : english;
    }

    function esc(value) {
        return $('<span>').text(value == null ? '' : value).html();
    }

    function fill(template, values) {
        return String(template).replace(/\{([a-z_]+)\}/g, function (match, key) {
            return values[key] === undefined ? match : values[key];
        });
    }

    function decisionButton(rowKey, resolution, itemId, label, extraClass) {
        return $('<button type="button" class="btn btn-sm po-intake-decide"></button>')
            .addClass(extraClass || 'btn-outline-info')
            .attr('data-row-key', rowKey)
            .attr('data-resolution', resolution)
            .attr('data-item-id', itemId || '')
            .text(label);
    }

    function newBatchId() {
        if (window.crypto && window.crypto.randomUUID) return 'pi-' + window.crypto.randomUUID();
        return 'pi-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    }

    function invalidateReview() {
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
    }

    function resetBatch() {
        state.batchId = null;
        state.reviewToken = null;
        state.review = null;
        state.decisions = {};
        state.committed = null;
        /* Generation consent is per batch, never inherited: a new batch
           starts with the boxes unticked even when the setting is on. */
        $('#po_intake_gen_barcode,#po_intake_gen_sku').prop('checked', false);
        $('#po_intake_commit_btn').prop('disabled', true);
        $('#po_intake_review').empty();
        $('#po_intake_done').hide().empty();
    }

    /*
     * Identifier generation is a shop setting plus a fresh decision each
     * batch. The authoritative answer comes from the API (the branch
     * document), never from a cache another page may or may not have
     * written; with the setting off there are no boxes and the flags are
     * always false, and even with it on a box starts unticked. Only blank
     * codes are ever filled - a scanned manufacturer barcode is never
     * handed back as a generated one.
     */
    function applyGenerationSetting(setting) {
        var on = !!(setting && setting.enabled);
        $('#po_intake_generate_box').toggle(on);
        $('#po_intake_gen_barcode_wrap').toggle(on && !!setting.generate_barcode);
        $('#po_intake_gen_sku_wrap').toggle(on && !!setting.generate_sku);
        if (!on) $('#po_intake_gen_barcode,#po_intake_gen_sku').prop('checked', false);
    }

    function refreshGeneration() {
        applyGenerationSetting(window.PosnicIdentifierSettings ? window.PosnicIdentifierSettings.cached() : null);
        if (window.PosnicIdentifierSettings) {
            window.PosnicIdentifierSettings.refresh(function (setting) { applyGenerationSetting(setting); });
        }
    }

    function generationChoice() {
        var setting = window.PosnicIdentifierSettings ? window.PosnicIdentifierSettings.cached() : null;
        var on = !!(setting && setting.enabled);
        return {
            barcode: !!(on && setting.generate_barcode && $('#po_intake_gen_barcode').is(':checked')),
            sku: !!(on && setting.generate_sku && $('#po_intake_gen_sku').is(':checked'))
        };
    }

    function ensureModeStyle() {
        if (document.getElementById('po-intake-mode-style')) return;
        var style = document.createElement('style');
        style.id = 'po-intake-mode-style';
        style.textContent = '#po_intake_grid.po-intake-quick-mode th[data-quick-optional],'
            + '#po_intake_grid.po-intake-quick-mode td[data-quick-optional]{display:none}'
            + '#po_intake_grid .po-intake-row-no{width:42px;text-align:center;font-weight:700;color:#506fe4;background:#f7f9fc}'
            + '#po_intake_grid .po-intake-row-no .po-intake-row-number{font-size:14px}';
        document.head.appendChild(style);
    }

    function arrangeColumns() {
        /* Paste must keep the spreadsheet column order forever - existing
           TSV muscle memory is a contract. Typed mode is not a spreadsheet:
           the type moves beside the row number so Enter reads exactly what
           the eyes read (row -> type/attributes -> name -> qty -> cost). */
        var quick = state.mode === 'quick';
        var head = $('#po_intake_grid thead tr');
        var typeHead = head.find('th[data-column="item_type"]');
        if (quick) typeHead.insertAfter(head.find('th').first());
        else typeHead.insertBefore(head.find('th').last());
        $('#po_intake_rows tr').each(function () {
            var rowEl = $(this);
            var typeCell = rowEl.find('td[data-column="item_type"]');
            if (quick) typeCell.insertAfter(rowEl.find('td').first());
            else typeCell.insertBefore(rowEl.find('td').last());
        });
    }

    function setMode(mode) {
        state.mode = mode === 'paste' ? 'paste' : 'quick';
        ensureModeStyle();
        $('#po_intake_grid').toggleClass('po-intake-quick-mode', state.mode === 'quick');
        arrangeColumns();
        $('#po_intake_mode_btn').text(state.mode === 'quick'
            ? t('lang_intake_paste_mode', 'Paste spreadsheet rows')
            : t('lang_intake_quick_mode', 'Back to typed rows'));
    }

    function toggleMode() {
        setMode(state.mode === 'quick' ? 'paste' : 'quick');
        focusFirstField($('#po_intake_rows tr').first());
    }

    function quickFields(rowEl) {
        /* The rapid path asks for the commercial minimum first: type and
           attributes, what the piece is called, how many arrived, and what
           they cost. Selling is visible because it is suggested, SKU and
           barcode stay out of the way while the system generates them. */
        var fields = [];
        var type = $(rowEl).find('select[data-col="item_type"]');
        if (type.length) fields.push(type[0]);
        $(rowEl).find('.po-intake-attr').each(function () { fields.push(this); });
        ['name', 'quantity', 'cost_price', 'selling_price'].forEach(function (col) {
            var input = $(rowEl).find('input[data-col="' + col + '"]');
            if (input.length) fields.push(input[0]);
        });
        return fields;
    }

    function focusFirstField(rowEl) {
        if (!rowEl || !rowEl.length) return;
        var fields = state.mode === 'quick'
            ? quickFields(rowEl)
            : $(rowEl).find('input[data-col],select[data-col],.po-intake-attr').filter(function () {
                return !$(this).prop('disabled') && !$(this).prop('readonly') && $(this).is(':visible');
            }).get();
        if (fields.length) $(fields[0]).trigger('focus');
    }

    function toggle() {
        var panel = $('#po_intake_panel');
        if (panel.is(':visible')) { panel.hide(); return; }
        /* Intake writes catalog plus exactly one NEW order. Editing an
           existing order is a different promise, and the entry point is
           hidden there - this is the belt-and-braces refusal. */
        if ($.trim($('#po_form_id').val() || '')) {
            PosnicPro.alert('error', t('lang_intake_new_orders_only', 'Intake creates a new purchase order. Save or discard this edit first.'));
            return;
        }
        panel.show();
        ensureModeStyle();
        setMode(state.mode || 'quick');
        refreshGeneration();
        loadItemTypes();
        if (!$('#po_intake_rows tr').length) { for (var i = 0; i < 5; i++) addRow(); }
        focusFirstField($('#po_intake_rows tr').first());
    }

    function rowInputs(rowEl) {
        var out = {};
        $(rowEl).find('input[data-col],select[data-col]').each(function () {
            out[$(this).data('col')] = $(this).val();
        });
        return out;
    }

    /* ------------------------------------------------ item types + SKU schemes
     *
     * The item-type column is backed by the seeded types (GET
     * setup/item-types). Choosing a type reveals the attribute inputs its
     * variant fields ask for - colour/size with typeahead from the seeded
     * masters, free entry always allowed. Once the required attributes are
     * filled AND this batch carries generation consent, the scheme-driven
     * generator is asked live (debounced) and its answer lands in the row's
     * SKU field, editable. A failure is a row warning, never a block; a
     * typed SKU is never overwritten.
     */
    function loadItemTypes(done) {
        if (state.itemTypes) { if (done) done(); return; }
        PosnicPro.get({ url: 'setup/item-types', data: '' }, function (response) {
            state.itemTypes = (response && response.type === 'success' && Array.isArray(response.data)) ? response.data : [];
            rebuildTypeSelects();
            if (done) done();
        }, function () {
            state.itemTypes = [];
            if (done) done();
        });
        /* Colour typeahead values are a convenience, not a taxonomy wall:
           the variant master is asked once, best-effort, and free typing
           always works without it. */
        if (!state.colourMaster.length) {
            PosnicPro.get({ url: 'variants', data: { limit: 100 } }, function (response) {
                var payload = response && response.data;
                var rows = Array.isArray(payload)
                    ? payload
                    : ((payload && (payload.list || payload.variants || payload.rows || payload.data)) || []);
                (rows || []).forEach(function (variant) {
                    var values = (variant.fields || []).map(function (f) { return f.name; }).filter(Boolean);
                    state.variantMasters[String(variant.name || '').toLowerCase()] = values;
                    if (/^colou?r$/i.test(variant.name || '')) state.colourMaster = values;
                });
                /* The master answer is asynchronous while the operator may
                   already be typing the first physical row. Attach only the
                   missing datalists in place - never redraw the row under the
                   typing finger - so a Brand master that arrives a beat later
                   still typeaheads. */
                $('#po_intake_rows tr').each(function () {
                    attachMissingAttributeSuggestions($(this));
                });
            }, function () {});
        }
    }

    function itemTypeById(id) {
        return (state.itemTypes || []).filter(function (type) { return String(type._id) === String(id); })[0] || null;
    }

    function typeSelectHtml() {
        var html = '<select class="form-control form-control-sm po-intake-cell po-intake-type" data-col="item_type" aria-label="'
            + esc(t('lang_intake_item_type', 'Item type')) + '">';
        html += '<option value="">' + esc(t('lang_intake_type_none', '—')) + '</option>';
        (state.itemTypes || []).forEach(function (type) {
            html += '<option value="' + esc(type._id) + '">' + esc(type.name) + '</option>';
        });
        return html + '</select>';
    }

    function rebuildTypeSelects() {
        $('#po_intake_rows select[data-col="item_type"]').each(function () {
            var current = $(this).val();
            var hadFocus = document.activeElement === this;
            var replacement = $(typeSelectHtml()).val(current);
            $(this).replaceWith(replacement);
            /* The type master usually answers just after the panel opens.
               Rebuilding options must not steal the first keystroke of the
               keyboard-first flow it is there to serve. */
            if (hadFocus) replacement.trigger('focus');
        });
    }

    function schemeAttributeFields(template) {
        var fields = [];
        String(template || '').replace(/\{([a-z]+)(?::\d+)?\}/g, function (match, name) {
            if (name !== 'type' && name !== 'seq' && fields.indexOf(name) === -1) fields.push(name);
            return match;
        });
        return fields;
    }

    /* The questions come from the SELECTED TYPE'S SCHEME, not from the two
       controlled variant masters. A scheme that says {brand} must ask for
       brand even when brand is deliberately free text rather than a master;
       controlled size/colour fields then join any scheme-only fields. The
       API also sends attribute_fields for already-seeded catalogs, but the
       client derives the same union so older servers cannot hide the input. */
    function attributeFields(type) {
        if (!type) return [];
        var fields = [];
        schemeAttributeFields(type.sku_scheme).forEach(function (field) {
            if (fields.indexOf(field) === -1) fields.push(field);
        });
        var declared = Array.isArray(type.attribute_fields) && type.attribute_fields.length
            ? type.attribute_fields
            : (type.variant_fields || []);
        declared.forEach(function (field) {
            if (fields.indexOf(field) === -1) fields.push(field);
        });
        return fields;
    }

    function attributeSuggestions(type, field) {
        if (field === 'size') return (type && type.sizes) || [];
        if (field === 'colour') return state.colourMaster;
        return state.variantMasters[field.toLowerCase()] || [];
    }

    function attachMissingAttributeSuggestions(rowEl) {
        var type = itemTypeById($(rowEl).find('select[data-col="item_type"]').val());
        if (!type) return;
        var rowKey = $(rowEl).attr('data-row-key') || 'r' + ($(rowEl).index() + 1);
        $(rowEl).find('.po-intake-attr').each(function () {
            var input = $(this);
            if (input.attr('list')) return;
            var field = input.attr('data-attr');
            var suggestions = attributeSuggestions(type, field);
            if (!suggestions.length) return;
            var listId = 'po_attr_dl_' + rowKey + '_' + field;
            input.attr('list', listId);
            var datalist = $('<datalist></datalist>').attr('id', listId);
            suggestions.forEach(function (value) { datalist.append($('<option></option>').attr('value', value)); });
            $(rowEl).find('.po-intake-attrs').append(datalist);
        });
    }

    /* The attribute inputs a type needs, rendered under its select. Size,
       colour and Brand typeahead from seeded masters when such a master
       exists through a per-row datalist; every attribute remains free text. */
    function renderAttributes(rowEl) {
        var host = $(rowEl).find('.po-intake-attrs').empty();
        var type = itemTypeById($(rowEl).find('select[data-col="item_type"]').val());
        if (!type) return;
        var rowKey = $(rowEl).attr('data-row-key') || 'r' + ($(rowEl).index() + 1);
        attributeFields(type).forEach(function (field) {
            var listId = 'po_attr_dl_' + rowKey + '_' + field;
            /* Literal translation keys: the coverage scanner cannot read a
               composed key, and an untranslated placeholder is what a shop
               types into. Unknown fields fall back to their own name. */
            var label = field === 'size' ? t('lang_intake_attr_size', 'Size')
                : field === 'colour' ? t('lang_intake_attr_colour', 'Colour')
                : field === 'brand' ? t('lang_intake_attr_brand', 'Brand')
                : field.charAt(0).toUpperCase() + field.slice(1);
            var input = $('<input type="text" class="form-control form-control-sm po-intake-attr mt-1" autocomplete="off">')
                .attr('data-attr', field)
                .attr('placeholder', label)
                .attr('aria-label', label);
            var suggestions = attributeSuggestions(type, field);
            if (suggestions.length) {
                input.attr('list', listId);
                var datalist = $('<datalist></datalist>').attr('id', listId);
                suggestions.forEach(function (value) { datalist.append($('<option></option>').attr('value', value)); });
                host.append(datalist);
            }
            host.append(input);
        });
        refreshNameSuggestion(rowEl);
    }

    function rowAttributes(rowEl) {
        var out = {};
        $(rowEl).find('.po-intake-attr').each(function () {
            var value = $.trim($(this).val() || '');
            if (value) out[$(this).attr('data-attr')] = value;
        });
        return out;
    }

    function typeNameAndAttributes(rowEl) {
        var type = itemTypeById($(rowEl).find('select[data-col="item_type"]').val());
        if (!type) return '';
        var attributes = rowAttributes(rowEl);
        var parts = [type.name];
        attributeFields(type).forEach(function (field) {
            if (attributes[field]) parts.push(attributes[field]);
        });
        return parts.join(' ');
    }

    function generatedEditable(input) {
        return !$.trim(input.val() || '') || input.attr('data-generated') === '1';
    }

    /* Names are suggested, never imposed: type plus the attributes already
       typed (Bra Brand 34 Black) is enough for the rapid row, and the
       operator can still replace it when the supplier's wording is better. */
    function refreshNameSuggestion(rowEl) {
        var input = $(rowEl).find('input[data-col="name"]');
        if (!input.length || !generatedEditable(input)) return;
        /* A bare type choice is still exploration, not a supplier line (the
           review contract says so). The suggestion appears as soon as the
           operator gives one real row signal - an attribute, a quantity or a
           cost - so type+qty+cost remains enough without inventing rows. */
        var attributes = rowAttributes(rowEl);
        var signal = Object.keys(attributes).some(function (field) { return !!attributes[field]; })
            || $.trim($(rowEl).find('input[data-col="quantity"]').val() || '')
            || $.trim($(rowEl).find('input[data-col="cost_price"]').val() || '');
        var suggestion = signal ? typeNameAndAttributes(rowEl) : '';
        if (suggestion && input.val() !== suggestion) {
            input.val(suggestion).attr('data-generated', '1');
            invalidateReview(); // a programmatic fill still changes the reviewed payload
        }
    }

    function branchMarginDefault() {
        var settings = {};
        try { settings = JSON.parse(PosnicPro.local.get('general_settings') || '{}') || {}; } catch (e) { settings = {}; }
        return {
            margin: settings.receiving_default_margin,
            mode: settings.receiving_margin_mode === 'markup' ? 'markup' : 'margin'
        };
    }

    /* Cost is part of the physical receipt, selling usually is not. The
       branch's receiving margin default pre-suggests the sale price with the
       exact shared server arithmetic; a typed price is never overwritten. */
    function refreshSellingSuggestion(rowEl) {
        var input = $(rowEl).find('input[data-col="selling_price"]');
        var costInput = $(rowEl).find('input[data-col="cost_price"]');
        if (!input.length || !generatedEditable(input) || !window.PosnicMarginPricing) return;
        var defaults = branchMarginDefault();
        if (defaults.margin === undefined || defaults.margin === null || defaults.margin === '') return;
        var suggested = window.PosnicMarginPricing.suggest(defaults.mode, defaults.margin, Number(costInput.val()));
        if (suggested != null && Number(input.val()) !== Number(suggested)) {
            input.val(suggested).attr('data-generated', '1');
            invalidateReview(); // a programmatic fill still changes the reviewed payload
        }
    }

    function rowWarning(rowEl, message) {
        var host = $(rowEl).find('.po-intake-row-warning');
        if (!host.length) {
            host = $('<small class="text-warning d-block po-intake-row-warning"></small>');
            $(rowEl).find('select[data-col="item_type"]').closest('td').append(host);
        }
        host.text(message || '');
        host.toggle(!!message);
    }

    /* The generation contract, client side: consent is the batch's SKU box;
       the target is a BLANK sku field or one this module itself filled and
       the operator has not since edited. Anything else is left alone. */
    function skuFieldEditable(rowEl) {
        var sku = $(rowEl).find('input[data-col="sku"]');
        return !$.trim(sku.val() || '') || sku.attr('data-generated') === '1';
    }

    function maybeGenerate(rowEl) {
        if (!generationChoice().sku) return;
        var typeId = $(rowEl).find('select[data-col="item_type"]').val();
        var type = itemTypeById(typeId);
        if (!type) return;
        var attributes = rowAttributes(rowEl);
        /* Variant inputs help compose a readable item name, but they do not
           gate a scheme that does not use them: a {type}-{brand}-{seq}
           template must generate as soon as brand is known, without waiting
           for a size or colour the SKU will never encode. */
        var required = schemeAttributeFields(type.sku_scheme);
        var missing = required.filter(function (field) { return !attributes[field]; });
        if (missing.length) return;
        if (!skuFieldEditable(rowEl)) return;
        PosnicPro.post({
            url: 'items/generate-sku',
            data: JSON.stringify({ item_type: typeId, attributes: attributes })
        }, function (response) {
            if (!response || response.type !== 'success' || !response.data || !response.data.sku) {
                rowWarning(rowEl, (response && response.message) || t('lang_intake_sku_generation_failed', 'SKU generation failed - type one instead.'));
                return;
            }
            if (!skuFieldEditable(rowEl)) return; // the operator typed while the server thought
            var sku = $(rowEl).find('input[data-col="sku"]');
            sku.val(response.data.sku).attr('data-generated', '1');
            invalidateReview(); // a programmatic fill still changes the reviewed payload
            rowWarning(rowEl, (response.data.warnings || []).join(' '));
        }, function () {
            rowWarning(rowEl, t('lang_intake_sku_generation_failed', 'SKU generation failed - type one instead.'));
        });
    }

    function scheduleGenerate(rowEl) {
        var key = $(rowEl).attr('data-row-key') || $(rowEl).index();
        clearTimeout(state.generateTimers[key]);
        state.generateTimers[key] = setTimeout(function () { maybeGenerate(rowEl); }, 400);
    }

    function renumberRows() {
        /* Physical row numbers are identities, not positions: deleting a
           mistaken line must not turn physical piece 3 into label row 2.
           Numbers are assigned once in addRow and survive removal. */
    }

    function addRow(values) {
        var optional = ['barcode', 'sku', 'mrp_price', 'category', 'unit', 'tax'];
        var rowNumber = state.nextRow;
        state.nextRow += 1;
        var html = '<tr data-row-key="r' + rowNumber + '"><td class="po-intake-row-no"><span class="po-intake-row-number">' + rowNumber + '</span></td>' + COLUMNS.map(function (col) {
            if (col === 'item_type') {
                return '<td data-column="item_type">' + typeSelectHtml() + '<span class="po-intake-attrs"></span></td>';
            }
            var numeric = ['quantity', 'cost_price', 'selling_price', 'mrp_price'].includes(col);
            return '<td' + (optional.indexOf(col) !== -1 ? ' data-quick-optional="1"' : '') + '><input type="text" class="form-control form-control-sm po-intake-cell" data-col="' + col + '"'
                + (numeric ? ' inputmode="decimal"' : '')
                + ' aria-label="' + esc(col.replace(/_/g, ' ')) + '" autocomplete="off"></td>';
        }).join('') + '<td><button type="button" class="btn btn-sm btn-link text-danger px-1" onclick="PosnicPro.purchaseIntake.removeRow(this);" aria-label="Remove row" data-t-aria-label="lang_intake_remove_row">&times;</button></td></tr>';
        var rowEl = $(html);
        $('#po_intake_rows').append(rowEl);
        arrangeColumns();
        renumberRows();
        if (values) {
            COLUMNS.forEach(function (col, index) {
                if (col === 'item_type') return;
                if (values[index] != null) rowEl.find('input[data-col="' + col + '"]').val(values[index]);
            });
        }
        return rowEl;
    }

    function removeRow(btn) {
        $(btn).closest('tr').remove();
        renumberRows();
        /* Row keys are stable, but a removed line still changes the batch the
           server reviewed. Choices never survive a changed grid. */
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
    }

    function clearRows() {
        $('#po_intake_rows').empty();
        state.nextRow = 1;
        for (var i = 0; i < 5; i++) addRow();
        resetBatch();
    }

    /*
     * Spreadsheet paste: tab-separated columns, newline-separated rows - the
     * shape Excel and Google Sheets put on the clipboard. Commas are NOT a
     * delimiter because product names carry them; a single-column paste of
     * barcodes still lands one code per row, which is how a packing list is
     * scanned in.
     */
    function parsePaste(text) {
        var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        return lines.map(function (line) { return line.split('\t'); });
    }

    function handlePaste(event) {
        var original = event.originalEvent || event;
        var clipboard = original.clipboardData || window.clipboardData;
        if (!clipboard) return;
        var text = clipboard.getData('text/plain');
        if (!text || text.indexOf('\n') === -1 && text.indexOf('\t') === -1) return; // single cell: normal paste
        event.preventDefault();
        setMode('paste');
        var rows = parsePaste(text);
        if (!rows.length) return;
        var startRow = $(event.target).closest('tr');
        var rowsNeeded = startRow.index() + rows.length - $('#po_intake_rows tr').length;
        for (var i = 0; i <= rowsNeeded; i++) addRow();
        rows.forEach(function (cells, offset) {
            var target = $('#po_intake_rows tr').eq(startRow.index() + offset);
            /* A completely empty target row is filled; a row with content is
               overwritten column by column, exactly like a spreadsheet. */
            COLUMNS.forEach(function (col, colIndex) {
                if (col === 'item_type') return; // chosen per row, never pasted
                if (colIndex < cells.length) {
                    target.find('input[data-col="' + col + '"]').val($.trim(cells[colIndex]));
                }
            });
        });
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
    }

    /* Scanner flow: Enter in the barcode column jumps to the next row's
       barcode cell, growing the grid so scanning a whole crate never
       touches the mouse. */
    function handleKeydown(event) {
        if (event.key !== 'Enter') return;
        var input = $(event.target);
        var rowEl = input.closest('tr');
        if (!rowEl.length) return;
        event.preventDefault();
        /* Scanner mode keeps its cradle behaviour: Enter in a visible barcode
           cell moves directly to the next row's barcode. Typed mode instead
           walks field to field and sprouts the next physical row at the end. */
        if (input.data('col') === 'barcode') {
            var scanNext = rowEl.next('tr');
            if (!scanNext.length) scanNext = addRow();
            scanNext.find('input[data-col="barcode"]').trigger('focus');
            return;
        }
        var fields = state.mode === 'quick'
            ? quickFields(rowEl)
            : $(rowEl).find('input[data-col],select[data-col],.po-intake-attr').filter(function () {
                return !$(this).prop('disabled') && !$(this).prop('readonly') && $(this).is(':visible');
            }).get();
        var index = fields.indexOf(event.target);
        if (index === -1) return;
        if (index + 1 < fields.length) {
            $(fields[index + 1]).trigger('focus');
            return;
        }
        var next = rowEl.next('tr');
        if (!next.length) next = addRow();
        focusFirstField(next);
    }

    function collectRows() {
        var rows = [];
        $('#po_intake_rows tr').each(function (index) {
            var rowEl = $(this);
            var values = rowInputs(this);
            /* A row carrying only a chosen type is not a supplier line: the
               emptiness test reads the pasted columns, not the picker. */
            var empty = COLUMNS.filter(function (col) { return col !== 'item_type'; })
                .every(function (col) {
                    var value = $.trim(values[col] || '');
                    if (!value) return true;
                    /* System suggestions are not evidence that a physical
                       piece exists. A fallback scheme can fill SKU the moment
                       a type is chosen; without this distinction every barely
                       touched row would become a quantity-less supplier line. */
                    if (['name', 'sku', 'selling_price'].indexOf(col) !== -1
                        && rowEl.find('input[data-col="' + col + '"]').attr('data-generated') === '1') {
                        return true;
                    }
                    return false;
                });
            if (empty && !Object.keys(rowAttributes(this)).length) return;
            var number = function (v) {
                var trimmed = $.trim(v || '');
                return trimmed === '' ? null : Number(trimmed);
            };
            var key = $(this).attr('data-row-key') || 'r' + (index + 1);
            var decision = state.decisions[key] || {};
            var generation = generationChoice();
            rows.push({
                row_key: key,
                name: $.trim(values.name || ''),
                sku: $.trim(values.sku || ''),
                barcode: $.trim(values.barcode || ''),
                quantity: number(values.quantity),
                cost_price: number(values.cost_price),
                selling_price: number(values.selling_price),
                mrp_price: number(values.mrp_price),
                category: $.trim(values.category || ''),
                unit: $.trim(values.unit || ''),
                tax: $.trim(values.tax || ''),
                item_type: $.trim(values.item_type || ''),
                attributes: rowAttributes(this),
                resolution: decision.resolution || 'auto',
                existing_item_id: decision.existing_item_id || '',
                generate: {
                    sku: !!(generation.sku && !$.trim(values.sku || '')),
                    barcode: !!(generation.barcode && !$.trim(values.barcode || ''))
                }
            });
        });
        return rows;
    }

    function payload() {
        if (!state.batchId) state.batchId = newBatchId();
        return {
            batch_id: state.batchId,
            supplier: {
                id: $('#po_supplier_id').val() || '',
                name: $.trim($('#po_supplier_name').val() || '')
            },
            expected_date: $('#po_expected_date').val() || '',
            notes: $('#po_notes').val() || '',
            receive_now: $('#po_intake_receive_now').is(':checked'),
            rows: collectRows()
        };
    }

    function review() {
        if (state.busy) return;
        var body = payload();
        if (!body.rows.length) {
            PosnicPro.alert('error', t('lang_intake_empty', 'Paste or type at least one supplier line first.'));
            return;
        }
        state.busy = true;
        $('#po_intake_review_btn').prop('disabled', true);
        PosnicPro.post({ url: 'purchaseOrders/intake/preview', data: JSON.stringify(body) }, function (response) {
            state.busy = false;
            $('#po_intake_review_btn').prop('disabled', false);
            if (!response || response.type !== 'success') {
                PosnicPro.alert('error', (response && response.message) || t('lang_intake_review_failed', 'The review failed - nothing was written.'));
                return;
            }
            state.review = response.data;
            state.reviewToken = response.data.review_token;
            renderReview(response.data);
        }, function () {
            state.busy = false;
            $('#po_intake_review_btn').prop('disabled', false);
            PosnicPro.alert('error', t('lang_intake_review_failed', 'The review failed - nothing was written.'));
        });
    }

    function statusLabel(status) {
        if (status === 'create-item') return t('lang_intake_status_create', 'New item');
        if (status === 'use-existing') return t('lang_intake_status_existing', 'Existing item');
        if (status === 'attach-existing') return t('lang_intake_status_attach', 'Attach barcode');
        if (status === 'needs-review') return t('lang_intake_status_review', 'Needs a decision');
        return t('lang_intake_status_error', 'Error');
    }

    function renderReview(data) {
        var host = $('#po_intake_review').empty();
        var counts = data.counts || {};
        var summary = $('<div class="mb-2"></div>');
        summary.append($('<span class="badge badge-success mr-1"></span>').text(fill(t('lang_intake_new_items_count', '{count} new'), { count: counts.create || 0 })));
        summary.append($('<span class="badge badge-info mr-1"></span>').text(fill(t('lang_intake_existing_items_count', '{count} existing'), { count: counts.existing || 0 })));
        if (counts.errors) summary.append($('<span class="badge badge-danger mr-1"></span>').text(fill(t('lang_intake_errors_count', '{count} errors'), { count: counts.errors })));
        if (data.supplier && data.supplier.status !== 'existing') {
            summary.append('<span class="badge badge-warning">' + esc(t('lang_intake_supplier_missing', 'supplier not chosen')) + '</span>');
        }
        host.append(summary);

        var table = $('<table class="table table-sm table-bordered"></table>');
        table.append('<thead><tr><th>' + esc(t('lang_item_title', 'Item')) + '</th><th>' + esc(t('lang_userstatus', 'Status')) + '</th><th>' + esc(t('lang_intake_detail', 'Detail')) + '</th><th></th></tr></thead>');
        var tbody = $('<tbody></tbody>');
        (data.rows || []).forEach(function (row) {
            var normalized = row.normalized || {};
            var name = normalized.name || normalized.barcode || row.row_key;
            var tr = $('<tr></tr>');
            if (row.status === 'error') tr.addClass('table-danger');
            if (row.status === 'needs-review') tr.addClass('table-warning');
            tr.append('<td>' + esc(name) + (normalized.quantity != null ? ' <span class="text-muted">&times; ' + esc(normalized.quantity) + '</span>' : '') + '</td>');
            tr.append('<td><span class="badge badge-' + (row.status === 'error' ? 'danger' : row.status === 'needs-review' ? 'warning' : row.status === 'create-item' ? 'success' : 'info') + '">' + esc(statusLabel(row.status)) + '</span></td>');
            var detail = $('<td></td>');
            (row.errors || []).forEach(function (e) {
                detail.append('<div class="text-danger"><small>' + esc(e.message) + '</small></div>');
            });
            (row.warnings || []).forEach(function (w) {
                detail.append('<div class="text-warning"><small>' + esc(w.message) + '</small></div>');
            });
            if (row.match && row.match.item_name && row.status !== 'create-item') {
                detail.append('<div><small class="text-muted">' + esc(row.match.item_name) + '</small></div>');
            }
            tr.append(detail);
            var actions = $('<td class="text-nowrap"></td>');
            /* A name-candidate or any decision row can be flipped between
               "use the matched item" and "create a new one" - the operator's
               choice feeds the next review, never a silent merge. When the
               row carries a barcode the item does not have yet, confirming
               is a REVIEWED ATTACHMENT (attach-existing), so the scanned
               code joins the item as an alternate instead of vanishing;
               the primary barcode is never overwritten. */
            if (row.status === 'needs-review' && row.match && row.match.item_id) {
                var attach = !!(row.match && row.match.barcode_on_item === false
                    && row.match.strategy !== 'conflict' && (row.normalized || {}).barcode);
                var confirmResolution = attach ? 'attach-existing' : 'use-existing';
                var confirmLabel = attach
                    ? t('lang_intake_use_and_attach', 'Use & attach barcode')
                    : t('lang_intake_use_existing', 'Use existing');
                actions.append(decisionButton(row.row_key, confirmResolution, row.match.item_id, confirmLabel, 'btn-outline-info mr-1'));
                actions.append(decisionButton(row.row_key, 'create-item', '', t('lang_intake_create_new', 'Create new'), 'btn-outline-success'));
            }
            /* A cross-identifier conflict names TWO items: the operator
               picks which one this row really is, or creates a new one.
               Nothing merges silently. */
            if (row.status === 'needs-review' && row.match && row.match.strategy === 'conflict' && row.match.conflict) {
                ['barcode', 'sku'].forEach(function (kind) {
                    var itemId = row.match.conflict[kind + '_item_id'];
                    var itemName = row.match.conflict[kind + '_item_name'];
                    if (!itemId) return;
                    var useLabel = fill(t('lang_intake_use_named_item', 'Use "{name}"'), { name: itemName });
                    actions.append(decisionButton(row.row_key, 'use-existing', itemId, useLabel, 'btn-outline-info mr-1'));
                });
                actions.append(decisionButton(row.row_key, 'create-item', '', t('lang_intake_create_new', 'Create new'), 'btn-outline-success'));
            }
            tr.append(actions);
            tbody.append(tr);
        });
        table.append(tbody);
        host.append(table);

        var unresolved = (data.rows || []).some(function (r) { return r.status === 'error' || r.status === 'needs-review'; });
        $('#po_intake_commit_btn').prop('disabled', unresolved || !state.reviewToken);
        if (unresolved) {
            host.append('<small class="text-muted">' + esc(t('lang_intake_resolve_first', 'Resolve the flagged rows, then review again. Nothing has been written.')) + '</small>');
        } else {
            host.append('<small class="text-success">' + esc(t('lang_intake_ready', 'Review clean - commit writes the items and one purchase order together.')) + '</small>');
        }
    }

    function decide(rowKey, resolution, itemId) {
        state.decisions[rowKey] = { resolution: resolution, existing_item_id: itemId };
        review();
    }

    function commit() {
        if (state.busy || !state.reviewToken) return;
        var body = payload();
        body.review_token = state.reviewToken;
        state.busy = true;
        $('#po_intake_commit_btn').prop('disabled', true);
        PosnicPro.post({ url: 'purchaseOrders/intake/commit', data: JSON.stringify(body) }, function (response) {
            state.busy = false;
            if (!response || response.type !== 'success') {
                var data = (response && response.data) || {};
                var message = (response && response.message) || t('lang_intake_commit_failed', 'The batch could not be committed.');
                if (data.code === 'partial-failure' && data.completed_row_keys && data.completed_row_keys.length) {
                    message += ' ' + t('lang_intake_partial_detail', 'Some rows were written before the failure; committing again reuses them.');
                }
                if (data.code === 'review-mismatch') {
                    message = t('lang_intake_review_again', 'The rows changed since the review - review again before committing.');
                }
                PosnicPro.alert('error', message);
                $('#po_intake_commit_btn').prop('disabled', !state.reviewToken);
                return;
            }
            state.committed = response.data;
            renderDone(response.data);
        }, function () {
            state.busy = false;
            $('#po_intake_commit_btn').prop('disabled', false);
            PosnicPro.alert('error', t('lang_intake_commit_failed', 'The batch could not be committed.'));
        });
    }

    /* After commit the grid is READ-ONLY evidence of what was written.
       Editing it and committing again cannot write the edit - the batch id
       is the idempotency key and the server reuses what the batch already
       wrote - so rather than letting the operator walk into that trap the
       rows lock until "Start a new batch" rotates everything. */
    function lockCommittedGrid() {
        $('#po_intake_rows input').prop('readonly', true).css('background', '#f4f5f7');
        $('#po_intake_rows select').prop('disabled', true);
        $('#po_intake_rows button').prop('disabled', true);
    }

    /*
     * The honest receive action: open the ordinary purchase-order receive
     * overlay for the committed order. Quantities are confirmed by a person
     * in that flow; intake itself never writes stock, and receiving has no
     * batch-level idempotency key yet, so this is a ROUTE, not a write.
     */
    function receiveCommitted() {
        if (!state.committed || !state.committed.purchase_order) return;
        var id = state.committed.purchase_order.id;
        PosnicPro.get({ url: 'purchaseOrders/' + id, data: '' }, function (response) {
            var po = response && response.data;
            if (!po) {
                PosnicPro.alert('error', t('lang_could_not_load_the_order_items', 'Could not load the order items'));
                return;
            }
            if (window.PosnicPro.purchaseorders) {
                PosnicPro.purchaseorders._detail = po;
                PosnicPro.purchaseorders.receive(String(po._id));
            }
        }, function () {
            PosnicPro.alert('error', t('lang_could_not_load_the_order_items', 'Could not load the order items'));
        });
    }

    function renderDone(data) {
        $('#po_intake_review').empty();
        lockCommittedGrid();
        var host = $('#po_intake_done').show().empty();
        var order = data.purchase_order || {};
        var box = $('<div class="alert alert-success mb-2"></div>');
        box.append('<div><strong>' + esc(t('lang_intake_done', 'Batch committed.')) + '</strong> '
            + esc(t('lang_intake_done_detail', 'Items and the purchase order were written together.')) + '</div>');
        box.append('<div class="mt-1"><a href="#/purchaseorders/' + esc(order.id) + '">' + esc(t('lang_intake_open_order', 'Open the purchase order')) + ' (' + esc(order.po_id || '') + ')</a></div>');
        box.append('<div class="mt-1"><small>' + esc(t('lang_intake_grid_locked', 'This grid is the committed batch and is now read-only. Start a new batch for the next invoice.')) + '</small></div>');
        host.append(box);
        var actions = $('<div class="d-flex" style="gap:8px;"></div>');
        actions.append('<button type="button" class="btn btn-sm btn-primary" id="po_intake_receive_btn" onclick="PosnicPro.purchaseIntake.receiveCommitted();"><i class="feather icon-download mr-1"></i>' + esc(t('lang_intake_receive_action', 'Receive stock')) + '</button>');
        actions.append('<button type="button" class="btn btn-sm btn-outline-primary" onclick="PosnicPro.purchaseIntake.printLabels();"><i class="feather icon-printer mr-1"></i>' + esc(t('lang_intake_print_labels', 'Print labels')) + '</button>');
        actions.append('<button type="button" class="btn btn-sm btn-outline-secondary" onclick="PosnicPro.purchaseIntake.clearRows();">' + esc(t('lang_intake_new_batch', 'Start a new batch')) + '</button>');
        host.append(actions);
        PosnicPro.alert('success', t('lang_intake_done', 'Batch committed.'));
        /* "Open receiving right after commit" means exactly that: the
           ordinary receiving overlay, where a person confirms the physical
           quantities. Stock is never written by intake itself. */
        if (data.receive_now) receiveCommitted();
    }

    /*
     * Labels use the shelf-label injected-entry contract:
     * PosnicShelfLabels.open(null, { entries, quantityBasis, source }).
     *
     * The wizard prices what it prints, so the entries carry AUTHORITATIVE
     * label pricing - label_price, currency digits and any pricing error -
     * loaded fresh from the items API in one batch query (the saleItems id
     * filter plus label_pricing), never reconstructed from grid text. Rows
     * without barcodes are excluded by the wizard with their names shown -
     * never silently skipped. Before receipt the honest basis is the
     * ORDERED quantity; fractional counts round up to whole labels, which
     * the operator can correct in the wizard before printing.
     */
    function printLabels() {
        if (!state.committed) return;
        var rows = (state.committed.rows || []).filter(function (row) { return row.item_id; });
        if (!rows.length) {
            PosnicPro.alert('error', t('lang_intake_no_label_rows', 'There is nothing to print labels for.'));
            return;
        }
        if (!window.PosnicShelfLabels || typeof window.PosnicShelfLabels.open !== 'function') {
            PosnicPro.alert('error', t('lang_intake_labels_unavailable', 'The label designer is not available on this installation yet.'));
            return;
        }
        var quantities = {};
        $('#po_intake_rows tr').each(function (index) {
            var key = $(this).attr('data-row-key') || 'r' + (index + 1);
            var qty = Number(rowInputs(this).quantity);
            if (Number.isFinite(qty) && qty > 0) quantities[key] = qty;
        });
        var ids = rows.map(function (row) { return String(row.item_id); });
        window.PosnicShelfLabels.loadLabelPricedItems(ids, function (list) {
            var byId = {};
            list.forEach(function (item) { byId[String(item._id)] = item; });
            var missing = ids.filter(function (id) { return !byId[id]; });
            if (missing.length) {
                PosnicPro.alert('error', t('lang_intake_labels_load_failed', 'Could not load the authoritative item prices for label printing.'));
                return;
            }
            rows = rows.slice().sort(function (a, b) {
                var ai = Number(String(a.row_key || '').replace(/^r/, '')) || 0;
                var bi = Number(String(b.row_key || '').replace(/^r/, '')) || 0;
                return ai - bi;
            });
            var entries = rows.map(function (row) {
                var item = byId[String(row.item_id)];
                var qty = quantities[row.row_key] || 1;
                return {
                    item: item,
                    copies: Math.max(1, Math.min(999, Math.ceil(qty))),
                    sourceRow: Number(String(row.row_key || '').replace(/^r/, '')) || null
                };
            });
            window.PosnicShelfLabels.open(null, {
                entries: entries,
                quantityBasis: 'ordered',
                source: { type: 'purchase-intake', batch_id: state.committed.batch_id }
            });
        }, function () {
            PosnicPro.alert('error', t('lang_intake_labels_load_failed', 'Could not load the authoritative item prices for label printing.'));
        });
    }

    /* Paste and scanner wiring is delegated once on the grid container so
       rows added later behave identically. */
    $(document).on('paste', '#po_intake_rows input', handlePaste);
    $(document).on('keydown', '#po_intake_rows input, #po_intake_rows select', handleKeydown);
    /* Any manual edit invalidates the review: committing a payload that
       differs from what was reviewed is exactly what the token prevents,
       so the UI forces a fresh review instead of failing later. */
    $(document).on('input', '#po_intake_rows input, #po_supplier_name, #po_expected_date', function () {
        /* A stored decision belongs to the exact reviewed row content. Never
           carry it across changed input, even though the row key itself is stable. */
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
    });

    $(document).on('click', '.po-intake-decide', function () {
        decide($(this).attr('data-row-key'), $(this).attr('data-resolution'), $(this).attr('data-item-id'));
    });

    /* Item-type selection and attribute edits: the type picker redraws the
       attribute inputs its variant fields ask for; every change is both a
       review invalidation (the row's identity inputs changed) and a live
       generation trigger, debounced so a typist is not outrun by the
       server. */
    $(document).on('change', '#po_intake_rows select[data-col="item_type"]', function () {
        var rowEl = $(this).closest('tr');
        renderAttributes(rowEl);
        refreshNameSuggestion(rowEl);
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
        scheduleGenerate(rowEl);
    });
    $(document).on('input', '#po_intake_rows .po-intake-attr', function () {
        var rowEl = $(this).closest('tr');
        refreshNameSuggestion(rowEl);
        scheduleGenerate(rowEl);
    });
    $(document).on('input', '#po_intake_rows input[data-col="quantity"], #po_intake_rows input[data-col="cost_price"]', function () {
        var rowEl = $(this).closest('tr');
        refreshNameSuggestion(rowEl);
        refreshSellingSuggestion(rowEl);
    });
    $(document).on('input', '#po_intake_rows input[data-col="name"], #po_intake_rows input[data-col="selling_price"]', function () {
        $(this).attr('data-generated', $.trim($(this).val() || '') ? '' : '1');
    });
    /* A hand-edited SKU becomes the operator's own: the generator never
       overwrites it again on this row. Clearing the field back to blank
       hands control back - blank fields are exactly what generation fills. */
    $(document).on('input', '#po_intake_rows input[data-col="sku"]', function () {
        $(this).attr('data-generated', $.trim($(this).val() || '') ? '' : '1');
    });
    /* Consent often arrives after the first physical rows have already been
       typed: ticking the box resolves every eligible row immediately. Unticking
       withdraws only SKUs this module generated and the operator never edited;
       a typed or hand-corrected SKU is the operator's own and is never cleared. */
    $(document).on('change', '#po_intake_gen_sku', function () {
        invalidateReview();
        if ($(this).is(':checked')) {
            $('#po_intake_rows tr').each(function () { scheduleGenerate($(this)); });
            return;
        }
        $('#po_intake_rows input[data-col="sku"][data-generated="1"]').val('').removeAttr('data-generated');
    });
    $(document).on('change', '#po_intake_gen_barcode', function () {
        invalidateReview();
    });

    return {
        toggle: toggle,
        addRow: addRow,
        removeRow: removeRow,
        clearRows: clearRows,
        review: review,
        commit: commit,
        decide: decide,
        printLabels: printLabels,
        receiveCommitted: receiveCommitted,
        applyGenerationSetting: applyGenerationSetting,
        generationChoice: generationChoice,
        refreshGeneration: refreshGeneration,
        parsePaste: parsePaste,
        loadItemTypes: loadItemTypes,
        setMode: setMode,
        toggleMode: toggleMode,
        attributeFields: attributeFields,
        renderAttributes: renderAttributes,
        rowAttributes: rowAttributes,
        maybeGenerate: maybeGenerate,
        rowWarning: rowWarning,
        collectRows: collectRows,
        payload: payload,
        _state: state
    };
})();
