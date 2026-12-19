/*
 * Purchase intake (fork-docs/research/inventory-onboarding-design.md): a
 * supplier invoice or packing list is pasted or scanned into a grid,
 * reviewed server-side WITHOUT writing anything, and committed as one
 * idempotent batch of catalog items plus exactly one purchase order -
 * offline-first and review-before-write, because a till cannot ask a cloud
 * whether a barcode is already taken. A keyboard-wedge scanner needs no
 * special handling: it types the code and presses Enter. Item creation,
 * generation and barcode validation live server-side; this module never
 * constructs items itself.
 */
PosnicPro.purchaseIntake = (function () {
    /* item_type stays LAST: paste fills columns positionally, so a column
       inserted anywhere else would silently shift every spreadsheet a shop
       already has. It is not a pasted column - the type is chosen per row. */
    var COLUMNS = ['barcode', 'sku', 'name', 'quantity', 'cost_price', 'selling_price', 'mrp_price', 'category', 'unit', 'tax', 'item_type'];
    /* Mirrors the server commit limit so a too-large paste is named at
       paste time rather than after the operator has reviewed the grid. */
    var MAX_ROWS = 500;
    var state = {
        batchId: null,
        reviewToken: null,
        review: null,
        decisions: {},      // row_key -> { resolution, existing_item_id }
        committed: null,
        busy: false,
        itemTypes: null,     // seeded types, cached by the shared intake type engine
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

    function setBatchWarning(message) {
        var host = $('#po_intake_batch_warning');
        if (!host.length) return;
        host.text(message || '');
        host.toggle(!!message);
    }

    function decisionButton(rowKey, resolution, itemId, label, extraClass) {
        return $('<button type="button" class="btn btn-sm po-intake-decide"></button>')
            .addClass(extraClass || 'btn-outline-info')
            .attr('data-row-key', rowKey)
            .attr('data-resolution', resolution)
            .attr('data-item-id', itemId || '')
            .css({ whiteSpace: 'normal', overflowWrap: 'anywhere' })
            .text(label);
    }

    function newBatchId() {
        if (window.crypto && window.crypto.randomUUID) return 'pi-' + window.crypto.randomUUID();
        return 'pi-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    }

    /*
     * The intake batch IS this form's order: while it holds uncommitted rows
     * the form's own save buttons would write an empty or duplicate order
     * beside the real one, so they are gated - in place, with the reason -
     * until the batch is cleared or the panel closed.
     */
    function updateFormGate() {
        var buttons = $('#po_save_draft,#po_save_ordered');
        if (!buttons.length) return;
        var note = $('#po_intake_save_gate_note');
        /* Rows are the gate, not the panel: a typed-then-hidden batch is
           still a batch. */
        var hasRows = false;
        $('#po_intake_rows tr').each(function () {
            if (rowHasSupplierContent(this)) { hasRows = true; return false; }
        });
        /* Editing an existing order is a different promise the intake never joins. */
        var editing = !!$.trim($('#po_form_id').val() || '');
        var gated = !editing && (hasRows || !!state.committed);
        buttons.prop('disabled', gated);
        if (!gated) {
            note.remove();
            return;
        }
        var message = state.committed
            ? t('lang_intake_gate_committed', 'This batch already wrote its purchase order - open it from the batch panel above, or start a new batch.')
            : t('lang_intake_gate_rows', 'The intake rows are this order. Review and commit them below - the order is written there, not duplicated here.');
        if (!note.length) {
            note = $('<small id="po_intake_save_gate_note" class="text-muted d-block text-right mt-1"></small>');
            buttons.last().closest('.card-footer').append(note);
        }
        note.text(message);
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
        /* Generation consent resets per batch: a new batch clears the
           operator's manual unticks, so the boxes fall back to the
           policy default - ticked whenever the setting is on. */
        $('#po_intake_gen_barcode,#po_intake_gen_sku').removeData('genManual');
        applyGenerationSetting(window.PosnicIdentifierSettings ? window.PosnicIdentifierSettings.cached() : null);
        $('#po_intake_commit_btn').prop('disabled', true);
        $('#po_intake_review').empty();
        $('#po_intake_done').hide().empty();
        setBatchWarning('');
    }

    /*
     * Identifier generation is a shop setting plus a per-batch opt-out. The
     * authoritative answer comes from the API, never a cache another page
     * may or may not have written. With the setting on the boxes start
     * TICKED - the policy is the consent - until the operator unticks one
     * for this batch. Only blank codes are ever filled: a scanned
     * manufacturer barcode is never handed back as a generated one.
     */
    function applyGenerationSetting(setting) {
        var on = !!(setting && setting.enabled);
        $('#po_intake_generate_box').toggle(on);
        $('#po_intake_gen_barcode_wrap').toggle(on && !!setting.generate_barcode);
        $('#po_intake_gen_sku_wrap').toggle(on && !!setting.generate_sku);
        if (!on) {
            $('#po_intake_gen_barcode,#po_intake_gen_sku').prop('checked', false);
        } else {
            $('#po_intake_gen_barcode,#po_intake_gen_sku').each(function () {
                if (!$(this).data('genManual')) $(this).prop('checked', true);
            });
        }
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
        /* The row number is the piece number: the physical pieces in the
           box are hand-numbered to match the screen, so the digit must be
           readable at arm's length while standing, not a table ornament. */
        style.textContent = '#po_intake_grid.po-intake-quick-mode th[data-quick-optional],'
            + '#po_intake_grid.po-intake-quick-mode td[data-quick-optional]{display:none}'
            + '#po_intake_grid .po-intake-row-no{width:52px;text-align:center;font-weight:700;color:#30448f;background:#eef2fb;vertical-align:middle}'
            + '#po_intake_grid .po-intake-row-no .po-intake-row-number{font-size:22px;line-height:1.1}';
        document.head.appendChild(style);
    }

    function arrangeColumns(onlyRow) {
        /* Paste must keep the spreadsheet column order forever - existing
           TSV muscle memory is a contract. Typed mode instead moves the type
           beside the row number to match reading order. Arranging only the
           new row keeps a 500-line paste from going quadratic. */
        var quick = state.mode === 'quick';
        var head = $('#po_intake_grid thead tr');
        var typeHead = head.find('th[data-column="item_type"]');
        if (quick) typeHead.insertAfter(head.find('th').first());
        else typeHead.insertBefore(head.find('th').last());
        var rows = onlyRow ? $(onlyRow) : $('#po_intake_rows tr');
        rows.each(function () {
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
        /* The rapid path asks for the commercial minimum first; SKU and
           barcode stay out of the way while the system generates them. */
        var fields = [];
        var type = $(rowEl).find('select[data-col="item_type"]');
        if (type.length) fields.push(type[0]);
        $(rowEl).find('.po-intake-attr').each(function () { fields.push(this); });
        ['name', 'quantity', 'cost_price', 'selling_price', 'mrp_price'].forEach(function (col) {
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
        if (!fields.length) return;
        /* A row whose type the stickiness already answered does not make the
           operator Enter through a correct select: the first question the row
           still asks is the leading attribute input. */
        var target = fields[0];
        if (state.mode === 'quick') {
            var type = $(rowEl).find('select[data-col="item_type"]');
            if (target === type[0] && $.trim(type.val() || '') && fields.length > 1) target = fields[1];
        }
        $(target).trigger('focus');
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
        updateFormGate();
    }

    function rowInputs(rowEl) {
        var out = {};
        $(rowEl).find('input[data-col],select[data-col]').each(function () {
            out[$(this).data('col')] = $(this).val();
        });
        return out;
    }

    /* ------------------------------------------------ item types + SKU schemes
     * Types and masters come from the SHARED intake type engine
     * (intake_type_engine.js); this module keeps only what is genuinely its
     * own: the grid, the review, the batch. Generation failure is a row
     * warning, never a block; a typed SKU is never overwritten.
     */
    function engine() { return PosnicPro.intakeTypeEngine; }

    function loadItemTypes(done) {
        if (!engine()) { state.itemTypes = []; if (done) done(); return; }
        engine().load(function () {
            state.itemTypes = engine().types();
            rebuildTypeSelects();
            /* Attach only the missing datalists in place - never redraw the
               row under the typing finger. */
            $('#po_intake_rows tr').each(function () {
                attachMissingAttributeSuggestions($(this));
            });
            if (done) done();
        });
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
        return engine().schemeAttributeFields(template);
    }

    /* The questions come from the SELECTED TYPE'S SCHEME, not only the two
       controlled variant masters; the client derives the union itself so
       older servers cannot hide the input. */
    function attributeFields(type) {
        return engine().attributeFields(type);
    }

    function attributeSuggestions(type, field) {
        return engine().suggestions(type, field);
    }

    function attachMissingAttributeSuggestions(rowEl) {
        var type = itemTypeById($(rowEl).find('select[data-col="item_type"]').val());
        if (!type) return;
        var rowKey = $(rowEl).attr('data-row-key') || 'r' + ($(rowEl).index() + 1);
        engine().attachMissingSuggestions($(rowEl).find('.po-intake-attrs'), rowKey, type, 'po-intake-attr');
    }

    /* Attributes typeahead from seeded masters where one exists but remain
       free text; rendering is the shared engine's, so both intake surfaces
       ask the same questions the same way. */
    function renderAttributes(rowEl, options) {
        var host = $(rowEl).find('.po-intake-attrs');
        var type = itemTypeById($(rowEl).find('select[data-col="item_type"]').val());
        var rowKey = $(rowEl).attr('data-row-key') || 'r' + ($(rowEl).index() + 1);
        engine().renderInputs(host, rowKey, type, 'po-intake-attr', options);
        refreshNameSuggestion(rowEl);
    }

    function rowAttributes(rowEl) {
        return engine().readInputs(rowEl, 'po-intake-attr');
    }

    function typeNameAndAttributes(rowEl) {
        var type = itemTypeById($(rowEl).find('select[data-col="item_type"]').val());
        return engine().suggestedName(type, rowAttributes(rowEl));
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
        /* A bare type choice is exploration, not a supplier line: the
           suggestion waits for one real row signal - an attribute, a quantity
           or a cost. */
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

    function rowWarning(rowEl, message) {
        var host = $(rowEl).find('.po-intake-row-warning');
        if (!host.length) {
            host = $('<small class="text-warning d-block po-intake-row-warning"></small>');
            $(rowEl).find('select[data-col="item_type"]').closest('td').append(host);
        }
        host.text(message || '');
        host.toggle(!!message);
    }

    /* Server-named row failures land on the numbered row they belong to, in
       red, without clearing anything the operator typed. */
    function rowError(rowEl, message) {
        var host = $(rowEl).find('.po-intake-row-error');
        if (!host.length) {
            host = $('<small class="text-danger d-block po-intake-row-error font-weight-bold"></small>');
            $(rowEl).find('select[data-col="item_type"]').closest('td').append(host);
        }
        host.text(message || '');
        host.toggle(!!message);
    }

    function clearRowErrors() {
        $('#po_intake_rows .po-intake-row-error').each(function () {
            $(this).text('').hide();
        });
    }

    /* The commit/preview error contract carries per-row rejections as
       data.rows[].errors[].message keyed by the grid's stable row_key;
       anything unattributable is returned for the batch toast. */
    function applyServerRowErrors(rows) {
        var batchMessages = [];
        (rows || []).forEach(function (row) {
            var messages = (row.errors || []).map(function (e) { return e && e.message ? e.message : String(e); }).filter(Boolean);
            if (!messages.length) return;
            var rowEl = row.row_key ? $('#po_intake_rows tr[data-row-key="' + row.row_key + '"]') : $();
            if (rowEl.length) {
                rowError(rowEl, messages.join(' '));
            } else {
                batchMessages.push.apply(batchMessages, messages);
            }
        });
        return batchMessages;
    }

    /* A failed unsafe request carries the operator-facing message in its
       JSON body; the generic fallback is for network failures and non-JSON
       answers only. */
    function failureBody(xhr) {
        var body = xhr && xhr.responseJSON;
        if (!body && xhr && xhr.responseText) {
            try { body = JSON.parse(xhr.responseText); } catch (e) { body = null; }
        }
        return body && typeof body === 'object' ? body : null;
    }

    /* The generation contract, client side: consent is the batch's SKU box;
       the target is a BLANK sku field or one this module itself filled and
       the operator has not since edited. Anything else is left alone. */
    function skuFieldEditable(rowEl) {
        var sku = $(rowEl).find('input[data-col="sku"]');
        return !$.trim(sku.val() || '') || sku.attr('data-generated') === '1';
    }

    function maybeGenerate(rowEl, generationRevision) {
        if (!generationChoice().sku) return;
        var typeId = $(rowEl).find('select[data-col="item_type"]').val();
        var type = itemTypeById(typeId);
        /* A typeless row uses the branch's default scheme, but a row with no
           supplier content at all is not a row and must not burn a sequence
           number. */
        if (!type && !rowHasSupplierContent(rowEl)) return;
        var attributes = type ? rowAttributes(rowEl) : {};
        /* Attributes do not gate a scheme that does not use them: generate
           as soon as the template's own fields are known. */
        var required = type ? schemeAttributeFields(type.sku_scheme) : [];
        var missing = required.filter(function (field) { return !attributes[field]; });
        if (missing.length) return;
        if (!skuFieldEditable(rowEl)) return;
        engine().suggestSku(typeId, attributes, function (data) {
            if (!generationChoice().sku) return;
            if (String($(rowEl).attr('data-generation-revision') || '') !== String(generationRevision))
                return;
            if (!skuFieldEditable(rowEl)) return; // the operator typed while the server thought
            var sku = $(rowEl).find('input[data-col="sku"]');
            sku.val(data.sku)
                .attr('data-generated', '1')
                .attr('data-sku-receipt', data.receipt || '');
            invalidateReview(); // a programmatic fill still changes the reviewed payload
            rowWarning(rowEl, (data.warnings || []).join(' '));
        }, function (message) {
            rowWarning(rowEl, message || t('lang_intake_sku_generation_failed', 'SKU generation failed - type one instead.'));
        });
    }

    function scheduleGenerate(rowEl) {
        var key = $(rowEl).attr('data-row-key') || $(rowEl).index();
        var revision = (parseInt($(rowEl).attr('data-generation-revision'), 10) || 0) + 1;
        $(rowEl).attr('data-generation-revision', revision);
        clearTimeout(state.generateTimers[key]);
        state.generateTimers[key] = setTimeout(function () { maybeGenerate(rowEl, revision); }, 400);
    }

    function renumberRows() {
        /* Physical row numbers are identities, not positions: deleting a
           mistaken line must not turn physical piece 3 into label row 2.
           Numbers are assigned once in addRow and survive removal. */
    }

    function rowUntouched(rowEl) {
        /* "Nothing typed or chosen at all". A row carrying only generated
           suggestions is not untouched - suggestions are row content already. */
        var dirty = false;
        $(rowEl).find('input[data-col],select[data-col]').each(function () {
            if ($.trim($(this).val() || '')) dirty = true;
        });
        if (!dirty && Object.keys(rowAttributes(rowEl)).length) dirty = true;
        return !dirty;
    }

    function applyTypeToRow(rowEl, typeId) {
        var select = $(rowEl).find('select[data-col="item_type"]');
        if (!select.length) return;
        select.val(typeId);
        renderAttributes(rowEl);
    }

    /* Receipts are overwhelmingly one type, so the type last chosen sticks:
       rows sprouted afterwards open with it, and it is offered to the
       still-untouched rows below. Clearing one row to "no type" is a
       row-level decision and does not re-point the stickiness. */
    function stickType(typeId, sourceRow) {
        if (!typeId) return;
        state.stickyTypeId = typeId;
        $('#po_intake_rows tr').each(function () {
            if (sourceRow && this === sourceRow[0]) return;
            var select = $(this).find('select[data-col="item_type"]');
            if ($.trim(select.val() || '')) return; // a chosen type is the operator's own
            if (!rowUntouched(this)) return;
            applyTypeToRow($(this), typeId);
        });
    }

    function rowHtml(rowNumber) {
        /* PI-018: MRP is a commercial price - typed mode shows it beside cost
           and selling so the PI-015 carry-forward is reachable. */
        var optional = ['barcode', 'sku', 'category', 'unit', 'tax'];
        var ordered = state.mode === 'quick'
            ? ['item_type'].concat(COLUMNS.filter(function (col) { return col !== 'item_type'; }))
            : COLUMNS;
        return '<tr data-row-key="r' + rowNumber + '"><td class="po-intake-row-no"><span class="po-intake-row-number">' + rowNumber + '</span></td>' + ordered.map(function (col) {
            if (col === 'item_type') {
                return '<td data-column="item_type">' + typeSelectHtml() + '<span class="po-intake-attrs"></span></td>';
            }
            var numeric = ['quantity', 'cost_price', 'selling_price', 'mrp_price'].includes(col);
            return '<td' + (optional.indexOf(col) !== -1 ? ' data-quick-optional="1"' : '') + '><input type="text" class="form-control form-control-sm po-intake-cell" data-col="' + col + '"'
                + (numeric ? ' inputmode="decimal"' : '')
                + ' aria-label="' + esc(col.replace(/_/g, ' ')) + '" autocomplete="off"></td>';
        }).join('') + '<td><button type="button" class="btn btn-sm btn-link text-danger px-1" onclick="PosnicPro.purchaseIntake.removeRow(this);" aria-label="Remove row" data-t-aria-label="lang_intake_remove_row">&times;</button></td></tr>';
    }


    /* Round 7 price carry-forward (PI-015): only the three commercial prices
       copy, explicitly marked as prefill - alone it does not make a supplier
       line, paste overwrites it, and the first manual keystroke claims the cell. */
    function rowHasOperatorContent(rowEl) {
        var dirty = false;
        $(rowEl).find('input[data-col],select[data-col]').each(function () {
            if (dirty) return;
            var input = $(this);
            var col = input.data('col');
            var value = $.trim(input.val() || '');
            if (!value) return;
            if (input.attr('data-carried') === '1') return;
            if (['name', 'sku', 'selling_price'].indexOf(col) !== -1 && input.attr('data-generated') === '1') return;
            dirty = true;
        });
        if (!dirty && Object.keys(rowAttributes(rowEl)).length) dirty = true;
        return dirty;
    }

    function applyPriceCarryForward(rowEl) {
        rowEl = $(rowEl);
        if (!rowEl.length || rowEl.data('priceCarryApplied')) return;
        var priceCols = ['cost_price', 'selling_price', 'mrp_price'];
        /* Copying one missing price into a row that already has another typed
           price is still a prefill, not an overwrite. */
        var targetsEmpty = priceCols.some(function (col) {
            return !$.trim(rowEl.find('input[data-col="' + col + '"]').val() || '');
        });
        if (!targetsEmpty) return;
        var previous = rowEl.prev('tr');
        if (!previous.length || !rowHasOperatorContent(previous)) return;
        var copied = false;
        priceCols.forEach(function (col) {
            var target = rowEl.find('input[data-col="' + col + '"]');
            if ($.trim(target.val() || '')) return;
            var value = $.trim(previous.find('input[data-col="' + col + '"]').val() || '');
            if (!value) return;
            target.val(value).attr('data-carried', '1');
            copied = true;
        });
        if (copied) rowEl.data('priceCarryApplied', true);
    }

    function prepareAddedRow(rowEl, values, suppressCarry) {
        renumberRows();
        if (values) {
            COLUMNS.forEach(function (col, index) {
                if (col === 'item_type') return;
                if (values[index] != null) rowEl.find('input[data-col="' + col + '"]').val(values[index]);
            });
        }
        /* The sticky type lands on rows sprouted after the choice. */
        if (!values && state.stickyTypeId && itemTypeById(state.stickyTypeId)) {
            applyTypeToRow(rowEl, state.stickyTypeId);
        }
        if (!values && !suppressCarry) applyPriceCarryForward(rowEl);
    }

    function addRow(values) {
        var rowNumber = state.nextRow;
        state.nextRow += 1;
        var rowEl = $(rowHtml(rowNumber));
        $('#po_intake_rows').append(rowEl);
        arrangeColumns(rowEl);
        prepareAddedRow(rowEl, values);
        return rowEl;
    }

    function addRows(count) {
        if (count <= 0) return $();
        var first = state.nextRow;
        var html = '';
        for (var i = 0; i < count; i++) html += rowHtml(first + i);
        state.nextRow += count;
        var rows = $(html);
        $('#po_intake_rows').append(rows);
        /* Arranging one new row still arranges the shared header, without
           walking every row of a large paste again. */
        arrangeColumns(rows.first());
        rows.each(function () { prepareAddedRow($(this), null, true); });
        return rows;
    }

    function removeRow(btn) {
        $(btn).closest('tr').remove();
        renumberRows();
        /* A removed line still changes the batch the server reviewed; choices
           never survive a changed grid. */
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
        updateFormGate();
    }

    function clearRows() {
        $('#po_intake_committed_banner').remove();
        $('#po_intake_grid_wrap').show();
        $('#po_intake_rows').empty();
        state.nextRow = 1;
        for (var i = 0; i < 5; i++) addRow();
        resetBatch();
        updateFormGate();
    }


    /* ------------------------------------------------ PI-016 multi-colour entry
     * A compact inline drawer with no write path of its own - expanding it
     * fills ordinary grid rows, which then travel the same
     * preview/token/commit route as typed rows.
     */
    function mcError(message) {
        $('#po_mc_error').text(message || '');
    }

    function multiColourTypeOptions() {
        var html = '<option value="">' + esc(t('lang_intake_type_none', '—')) + '</option>';
        (state.itemTypes || []).forEach(function (type) {
            html += '<option value="' + esc(type._id) + '">' + esc(type.name) + '</option>';
        });
        return html;
    }

    function refreshMultiColourTypes() {
        var select = $('#po_mc_type');
        var chosen = select.val();
        select.html(multiColourTypeOptions());
        if (chosen) select.val(chosen);
    }

    function renderMultiColourBase() {
        var type = itemTypeById($('#po_mc_type').val());
        engine().renderInputs($('#po_mc_attrs'), 'mc_base', type, 'po-mc-attr', { exclude: ['colour'] });
        refreshMultiColourDatalist();
    }

    function refreshMultiColourDatalist() {
        var list = $('#po_mc_colour_list');
        if (!list.length) {
            list = $('<datalist id="po_mc_colour_list"></datalist>');
            $('#po_intake_multicolour').append(list);
        }
        list.empty();
        var type = itemTypeById($('#po_mc_type').val());
        (engine().suggestions(type, 'colour') || []).forEach(function (value) {
            list.append($('<option></option>').attr('value', value));
        });
    }

    function updateMultiColourTotal() {
        var total = 0;
        $('#po_mc_rows input[data-mc="quantity"]').each(function () {
            var value = Number($.trim($(this).val() || ''));
            if (Number.isFinite(value) && value > 0) total += value;
        });
        $('#po_mc_total').text(fill(t('lang_intake_multicolour_total', 'Total: {count}'), { count: total }));
    }

    function multiColourLineHtml() {
        return '<tr>'
            + '<td><input type="text" class="form-control form-control-sm" data-mc="colour" list="po_mc_colour_list" autocomplete="off" aria-label="' + esc(t('lang_intake_attr_colour', 'Colour')) + '"></td>'
            + '<td><input type="text" inputmode="decimal" class="form-control form-control-sm text-right" data-mc="quantity" autocomplete="off" aria-label="' + esc(t('lang_intake_qty', 'Qty')) + '"></td>'
            + '<td><button type="button" class="btn btn-sm btn-link text-danger px-1" data-mc-remove="1" aria-label="Remove row" data-t-aria-label="lang_intake_remove_row">&times;</button></td>'
            + '</tr>';
    }

    function addMultiColourLine() {
        $('#po_mc_rows').append(multiColourLineHtml());
        updateMultiColourTotal();
    }

    function resetMultiColourLines(count) {
        $('#po_mc_rows').empty();
        for (var i = 0; i < (count || 3); i++) addMultiColourLine();
    }

    function toggleMultiColour(show) {
        var panel = $('#po_intake_multicolour');
        var visible = show === undefined ? !panel.is(':visible') : !!show;
        if (!visible) { panel.hide(); return; }
        panel.show();
        mcError('');
        loadItemTypes(function () {
            refreshMultiColourTypes();
            renderMultiColourBase();
        });
        if (!$('#po_mc_rows tr').length) resetMultiColourLines(3);
        updateMultiColourTotal();
        $('#po_mc_rows input[data-mc="colour"]').first().trigger('focus');
    }

    function mcNumber(id, label, errors, required) {
        var raw = $.trim($(id).val() || '');
        if (!raw) {
            if (required) errors.push(fill(t('lang_intake_mc_required', '{field} is required.'), { field: label }));
            return null;
        }
        var value = Number(raw);
        if (!Number.isFinite(value) || value < 0) {
            errors.push(fill(t('lang_intake_mc_invalid_number', '{field} must be a number of zero or more.'), { field: label }));
            return null;
        }
        return raw;
    }

    /* Rows deliberately reuse the blank rows the grid already opened with.
       A reused blank is reset first; a committed/typed row is never touched. */
    function expandableBlankRow() {
        var candidate = null;
        $('#po_intake_rows tr').each(function () {
            if (candidate) return;
            if (rowHasSupplierContent(this)) return;
            candidate = $(this);
        });
        return candidate || addRow();
    }

    function readMultiColourLines() {
        var lines = [];
        var errors = [];
        var seen = {};
        $('#po_mc_rows tr').each(function (index) {
            var colour = $.trim($(this).find('input[data-mc="colour"]').val() || '');
            var qtyText = $.trim($(this).find('input[data-mc="quantity"]').val() || '');
            if (!colour && !qtyText) return;
            var rowNo = index + 1;
            if (!colour) {
                errors.push(fill(t('lang_intake_mc_colour_required', 'Colour row {row} needs a colour.'), { row: rowNo }));
                return;
            }
            var qty = Number(qtyText);
            if (!qtyText || !Number.isFinite(qty) || qty <= 0) {
                errors.push(fill(t('lang_intake_mc_qty_positive', 'Colour row {row} needs a quantity above zero.'), { row: rowNo }));
                return;
            }
            if (qty > 10000000) {
                errors.push(fill(t('lang_intake_mc_qty_unrealistic', 'Colour row {row} has an unrealistic quantity.'), { row: rowNo }));
                return;
            }
            var folded = colour.toLowerCase();
            if (seen[folded]) {
                errors.push(fill(t('lang_intake_mc_duplicate_colour', 'Colour "{colour}" is entered twice.'), { colour: colour }));
                return;
            }
            seen[folded] = true;
            lines.push({ colour: colour, quantity: qtyText });
        });
        if (!lines.length && !errors.length) {
            errors.push(t('lang_intake_mc_no_lines', 'Enter at least one colour and quantity.'));
        }
        return { lines: lines, errors: errors };
    }

    function expandMultiColour() {
        mcError('');
        var errors = [];
        var typeId = $.trim($('#po_mc_type').val() || '');
        if (!typeId) errors.push(fill(t('lang_intake_mc_required', '{field} is required.'), { field: t('lang_intake_item_type', 'Item type') }));
        var type = itemTypeById(typeId);
        if (!type) errors.push(t('lang_intake_mc_type_unknown', 'Choose an item type first.'));
        var cost = mcNumber('#po_mc_cost', t('lang_intake_cost', 'Cost'), errors, false);
        var selling = mcNumber('#po_mc_selling', t('lang_intake_selling', 'Selling'), errors, true);
        var mrp = mcNumber('#po_mc_mrp', t('lang_intake_mrp', 'MRP'), errors, false);
        var linesAnswer = readMultiColourLines();
        errors.push.apply(errors, linesAnswer.errors);
        if (errors.length) {
            mcError(errors.join(' '));
            return;
        }

        var sharedAttributes = engine().readInputs($('#po_mc_attrs'), 'po-mc-attr');
        var shared = {
            cost_price: cost,
            selling_price: selling,
            mrp_price: mrp,
            category: $.trim($('#po_mc_category').val() || ''),
            unit: $.trim($('#po_mc_unit').val() || ''),
            tax: $.trim($('#po_mc_tax').val() || '')
        };
        linesAnswer.lines.forEach(function (line) {
            var rowEl = expandableBlankRow();
            /* A reusable blank can still hold generated suggestions or a
               sticky type; reset it before it becomes this colour row. */
            rowEl.find('input[data-col]').val('').removeAttr('data-generated').removeAttr('data-carried');
            rowEl.find('select[data-col="item_type"]').val(typeId);
            renderAttributes(rowEl, { include: ['colour'] });
            Object.keys(sharedAttributes).forEach(function (field) {
                rowEl.find('.po-intake-attr[data-attr="' + field + '"]').val(sharedAttributes[field]);
            });
            rowEl.find('.po-intake-attr[data-attr="colour"]').val(line.colour);
            ['category', 'unit', 'tax'].forEach(function (col) {
                rowEl.find('input[data-col="' + col + '"]').val(shared[col]);
            });
            ['cost_price', 'selling_price', 'mrp_price'].forEach(function (col) {
                rowEl.find('input[data-col="' + col + '"]').val(shared[col] == null ? '' : shared[col]);
            });
            rowEl.find('input[data-col="quantity"]').val(line.quantity);
            refreshNameSuggestion(rowEl);
            scheduleGenerate(rowEl);
        });
        resetMultiColourLines(3);
        toggleMultiColour(false);
        invalidateReview();
        updateFormGate();
        PosnicPro.alert('success', fill(t('lang_intake_mc_rows_added', '{count} colour rows added. Review them below before committing.'), { count: linesAnswer.lines.length }));
    }

    $(document).on('change', '#po_mc_type', renderMultiColourBase);
    $(document).on('input', '#po_mc_rows input[data-mc="quantity"]', updateMultiColourTotal);
    $(document).on('click', '#po_mc_rows [data-mc-remove]', function () {
        $(this).closest('tr').remove();
        if (!$('#po_mc_rows tr').length) addMultiColourLine();
        updateMultiColourTotal();
    });
    $(document).on('keydown', '#po_mc_rows input', function (event) {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        var rowEl = $(this).closest('tr');
        if ($(this).data('mc') === 'colour') {
            rowEl.find('input[data-mc="quantity"]').trigger('focus');
            return;
        }
        var next = rowEl.next('tr');
        if (!next.length) {
            addMultiColourLine();
            next = rowEl.next('tr');
        }
        next.find('input[data-mc="colour"]').trigger('focus');
    });

    /*
     * Spreadsheet paste is tab-separated columns and newline-separated rows.
     * Commas are NOT a delimiter because product names carry them.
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
        var startIndex = startRow.index();
        var existingRows = $('#po_intake_rows tr');
        var contentBefore = existingRows.filter(function () { return rowHasSupplierContent(this); }).length;
        var targetHadContent = rows.map(function (_cells, offset) {
            var target = existingRows.eq(startIndex + offset);
            return !!(target.length && rowHasSupplierContent(target));
        });
        /* Overwriting an existing supplier line does not consume a new slot;
           filling a blank row does. Rows beyond the cap are refused immediately,
           with the count named, while the invoice can still be split. */
        var additions = 0;
        var accepted = [];
        var dropped = 0;
        rows.forEach(function (cells, offset) {
            var lineHasContent = cells.some(function (cell) { return $.trim(cell || '') !== ''; });
            var consumesSlot = lineHasContent && !targetHadContent[offset];
            if (consumesSlot && contentBefore + additions >= MAX_ROWS) {
                dropped += 1;
                return;
            }
            if (consumesSlot) additions += 1;
            accepted.push({ cells: cells, offset: offset });
        });
        var highestOffset = accepted.length ? accepted[accepted.length - 1].offset : -1;
        var rowsNeeded = highestOffset >= 0 ? startIndex + highestOffset + 1 - $('#po_intake_rows tr').length : 0;
        addRows(rowsNeeded);
        var rowNodes = $('#po_intake_rows tr').toArray();
        accepted.forEach(function (pasteRow) {
            var target = $(rowNodes[startIndex + pasteRow.offset]);
            if (!target.length) return;
            /* A completely empty target row is filled; a row with content is
               overwritten column by column, exactly like a spreadsheet. */
            COLUMNS.forEach(function (col, colIndex) {
                if (col === 'item_type') return; // chosen per row, never pasted
                if (colIndex < pasteRow.cells.length) {
                    target.find('input[data-col="' + col + '"]').val($.trim(pasteRow.cells[colIndex]))
                        .removeAttr('data-carried').removeAttr('data-generated').removeAttr('data-sku-receipt');
                }
            });
        });
        if (dropped) {
            var warning = fill(t(
                'lang_intake_rows_over_limit',
                '{pasted} rows pasted. One batch holds at most {max} supplier rows. Rows over the limit: {dropped}; they were not added. Split the invoice and paste the rest as the next batch.'
            ), { pasted: rows.length, max: MAX_ROWS, dropped: dropped });
            setBatchWarning(warning);
            PosnicPro.alert('warning', warning);
        } else {
            /* A complete paste is the recovery the warning asks for. */
            setBatchWarning('');
        }
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
        updateFormGate();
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
        /* Scanner mode: Enter in a barcode cell jumps to the next row's
           barcode. Typed mode walks field to field and sprouts the next row. */
        if (input.data('col') === 'barcode') {
            var scanNext = rowEl.next('tr');
            if (!scanNext.length) scanNext = addRow();
            applyPriceCarryForward(scanNext);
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
        applyPriceCarryForward(next);
        focusFirstField(next);
    }

    function rowHasSupplierContent(rowEl) {
        var values = rowInputs(rowEl);
        /* A row carrying only a chosen type is not a supplier line: the
           emptiness test reads the pasted columns, not the picker. */
        var empty = COLUMNS.filter(function (col) { return col !== 'item_type'; })
            .every(function (col) {
                var value = $.trim(values[col] || '');
                if (!value) return true;
                /* System suggestions are not evidence that a physical piece
                   exists; a fallback scheme can fill SKU the moment a type is
                   chosen. */
                var cell = $(rowEl).find('input[data-col="' + col + '"]');
                if (cell.attr('data-carried') === '1') return true;
                if (['name', 'sku', 'selling_price'].indexOf(col) !== -1
                    && cell.attr('data-generated') === '1') {
                    return true;
                }
                return false;
            });
        return !(empty && !Object.keys(rowAttributes(rowEl)).length);
    }

    function collectRows() {
        var rows = [];
        $('#po_intake_rows tr').each(function (index) {
            var values = rowInputs(this);
            if (!rowHasSupplierContent(this)) return;
            var number = function (v) {
                var trimmed = $.trim(v || '');
                return trimmed === '' ? null : Number(trimmed);
            };
            var key = $(this).attr('data-row-key') || 'r' + (index + 1);
            var decision = state.decisions[key] || {};
            var generation = generationChoice();
            var skuCell = $(this).find('input[data-col="sku"]');
            rows.push({
                row_key: key,
                name: $.trim(values.name || ''),
                sku: $.trim(values.sku || ''),
                sku_generation_receipt: skuCell.attr('data-generated') === '1'
                    ? (skuCell.attr('data-sku-receipt') || '')
                    : '',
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
        clearRowErrors();
        $('#po_intake_review_btn').prop('disabled', true);
        PosnicPro.post({ url: 'purchaseOrders/intake/preview', data: JSON.stringify(body), quietStatuses: [400, 409] }, function (response) {
            state.busy = false;
            $('#po_intake_review_btn').prop('disabled', false);
            if (!response || response.type !== 'success') {
                PosnicPro.alert('error', (response && response.message) || t('lang_intake_review_failed', 'The review failed - nothing was written.'));
                return;
            }
            state.review = response.data;
            state.reviewToken = response.data.review_token;
            renderReview(response.data);
        }, function (xhr) {
            state.busy = false;
            $('#po_intake_review_btn').prop('disabled', false);
            var body2 = failureBody(xhr);
            var message = (body2 && body2.message) || t('lang_intake_review_failed', 'The review failed - nothing was written.');
            PosnicPro.alert('error', message);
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

        var table = $('<table class="table table-sm table-bordered"></table>').css({ tableLayout: 'fixed', width: '100%' });
        table.append('<colgroup><col style="width:30%"><col style="width:12%"><col><col style="width:24%"></colgroup>');
        table.append('<thead><tr><th>' + esc(t('lang_item_title', 'Item')) + '</th><th>' + esc(t('lang_userstatus', 'Status')) + '</th><th>' + esc(t('lang_intake_detail', 'Detail')) + '</th><th></th></tr></thead>');
        var tbody = $('<tbody></tbody>');
        (data.rows || []).forEach(function (row) {
            var normalized = row.normalized || {};
            var name = normalized.name || normalized.barcode || row.row_key;
            var tr = $('<tr></tr>');
            if (row.status === 'error') tr.addClass('table-danger');
            if (row.status === 'needs-review') tr.addClass('table-warning');
            var nameCell = $('<td></td>').css('overflowWrap', 'anywhere')
                .html(esc(name) + (normalized.quantity != null ? ' <span class="text-muted">&times; ' + esc(normalized.quantity) + '</span>' : ''));
            tr.append(nameCell);
            tr.append('<td><span class="badge badge-' + (row.status === 'error' ? 'danger' : row.status === 'needs-review' ? 'warning' : row.status === 'create-item' ? 'success' : 'info') + '">' + esc(statusLabel(row.status)) + '</span></td>');
            var detail = $('<td></td>').css('overflowWrap', 'anywhere');
            (row.errors || []).forEach(function (e) {
                detail.append('<div class="text-danger"><small>' + esc(e.message) + '</small></div>');
            });
            (row.warnings || []).forEach(function (w) {
                detail.append('<div class="text-warning"><small>' + esc(w.message) + '</small></div>');
            });
            if (row.match && row.match.item_name && row.status !== 'create-item' && row.status !== 'error') {
                detail.append('<div><small class="text-muted">' + esc(row.match.item_name) + '</small></div>');
            }
            tr.append(detail);
            var actions = $('<td></td>').css('overflowWrap', 'anywhere');
            /* A decision row flips between "use the matched item" and "create
               new"; when the row carries a barcode the item lacks, confirming
               is a REVIEWED ATTACHMENT - the scanned code joins the item as an
               alternate and the primary barcode is never overwritten. */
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
        /* A missing supplier is blocking: a purchase order cannot exist without one. */
        var supplierMissing = !!(data.supplier && data.supplier.status !== 'existing');
        $('#po_intake_commit_btn').prop('disabled', unresolved || supplierMissing || !state.reviewToken);
        if (unresolved) {
            host.append('<small class="text-muted">' + esc(t('lang_intake_resolve_first', 'Resolve the flagged rows, then review again. Nothing has been written.')) + '</small>');
        } else if (supplierMissing) {
            host.append('<small class="text-danger">' + esc(t('lang_intake_supplier_blocking', 'Choose a supplier for this batch before committing - a purchase order cannot be saved without one.')) + '</small>');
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
        clearRowErrors();
        $('#po_intake_commit_btn').prop('disabled', true);
        PosnicPro.post({ url: 'purchaseOrders/intake/commit', data: JSON.stringify(body), quietStatuses: [400, 409] }, function (response) {
            state.busy = false;
            if (!response || response.type !== 'success') {
                handleCommitFailure(response, null);
                return;
            }
            state.committed = response.data;
            /* PI-017: committed attribute values may join the session
               suggestions; transient input is never harvested. */
            $('#po_intake_rows tr').each(function () {
                var attrs = rowAttributes(this) || {};
                if (attrs.brand && engine() && engine().registerSuggestion) engine().registerSuggestion('brand', attrs.brand);
                if (attrs.size && engine() && engine().registerSuggestion) engine().registerSuggestion('size', attrs.size);
            });
            renderDone(response.data);
        }, function (xhr) {
            state.busy = false;
            handleCommitFailure(null, xhr);
        });
    }

    function lockCompletedRows(rowKeys) {
        var keys = {};
        (rowKeys || []).forEach(function (key) { keys[String(key)] = true; });
        $('#po_intake_rows tr').each(function () {
            var rowEl = $(this);
            if (!keys[String(rowEl.attr('data-row-key'))]) return;
            rowEl.addClass('po-intake-write-complete');
            rowEl.find('input').prop('readonly', true).css('background', '#f4f5f7');
            rowEl.find('select,button').prop('disabled', true);
        });
    }

    /* A refused commit never costs the operator their typed rows: the grid is
       untouched and every row-keyed rejection is pinned onto its numbered row. */
    function handleCommitFailure(response, xhr) {
        var body = response || failureBody(xhr) || {};
        var data = body.data && typeof body.data === 'object' ? body.data : {};
        var message = body.message || t('lang_intake_commit_failed', 'The batch could not be committed.');
        if (data.code === 'partial-failure' && data.completed_row_keys && data.completed_row_keys.length) {
            lockCompletedRows(data.completed_row_keys);
            message += ' ' + t('lang_intake_partial_detail', 'Some rows were written before the failure; committing again reuses them.');
            message += ' ' + t('lang_intake_written_rows_locked', 'Written rows are locked because editing them cannot change the catalog row already created.');
        }
        if (data.code === 'written-row-changed' && data.completed_row_keys && data.completed_row_keys.length) {
            lockCompletedRows(data.completed_row_keys);
        }
        if (data.code === 'review-mismatch') {
            message = t('lang_intake_review_again', 'The rows changed since the review - review again before committing.');
        }
        var unplaced = applyServerRowErrors(data.rows);
        if (unplaced.length) message += ' ' + unplaced.join(' ');
        PosnicPro.alert('error', message);
        /* The token survives refusal only when the failure was infrastructural;
           validation answers mean re-review, which the input listeners force. */
        $('#po_intake_commit_btn').prop('disabled', !state.reviewToken);
    }

    /* After commit the grid is read-only evidence: the batch id is the
       idempotency key and the server reuses what it wrote, so the rows lock
       until "Start a new batch" rotates everything. */
    function lockCommittedGrid() {
        $('#po_intake_rows input').prop('readonly', true).css('background', '#f4f5f7');
        $('#po_intake_rows select').prop('disabled', true);
        $('#po_intake_rows button').prop('disabled', true);
    }

    /*
     * The honest receive action routes to the ordinary purchase-order receive
     * overlay, where a person confirms quantities; intake itself never writes
     * stock, so this is a ROUTE, not a write.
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

    /* PI-019: a committed batch must be unmistakable - the rows collapse
       behind a read-only banner instead of a grid that merely LOOKS editable. */
    function collapseCommittedGrid() {
        var wrap = $('#po_intake_grid_wrap');
        if (!wrap.length) return;
        wrap.hide();
        $('#po_intake_committed_banner').remove();
        var banner = $('<div id="po_intake_committed_banner" class="mt-2" role="status"></div>').css({
            border: '2px solid #30448f', borderRadius: '6px', background: '#eef2fb',
            color: '#17233f', padding: '10px 14px'
        });
        var row = $('<div class="d-flex align-items-center flex-wrap" style="gap:10px;"></div>');
        row.append('<i class="feather icon-lock mr-1"></i><strong>' + esc(t('lang_intake_committed_banner', 'Completed batch - read-only')) + '</strong>');
        row.append('<span>' + esc(t('lang_intake_committed_banner_detail', 'These rows already wrote their purchase order and cannot be edited.')) + '</span>');
        var toggle = $('<button type="button" class="btn btn-sm btn-outline-primary ml-auto"></button>')
            .text(t('lang_intake_show_committed_rows', 'Review committed rows'));
        toggle.on('click', function () {
            var show = wrap.css('display') === 'none';
            wrap.toggle(show);
            toggle.text(show
                ? t('lang_intake_hide_committed_rows', 'Hide committed rows')
                : t('lang_intake_show_committed_rows', 'Review committed rows'));
        });
        row.append(toggle);
        banner.append(row);
        wrap.before(banner);
    }

    function renderDone(data) {
        $('#po_intake_review').empty();
        lockCommittedGrid();
        collapseCommittedGrid();
        updateFormGate();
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
     * Labels use the shelf-label injected-entry contract
     * (PosnicShelfLabels.open(null, { entries, quantityBasis, source })).
     * Entries carry AUTHORITATIVE label pricing loaded fresh from the items
     * API, never reconstructed from grid text; rows without barcodes are
     * excluded with their names shown, never silently skipped. Before receipt
     * the honest basis is the ORDERED quantity, rounded up to whole labels.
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

    $(document).on('paste', '#po_intake_rows input', handlePaste);
    $(document).on('keydown', '#po_intake_rows input, #po_intake_rows select', handleKeydown);
    /* Any manual edit invalidates the review: committing a payload that
       differs from what was reviewed is exactly what the token prevents. */
    $(document).on('input', '#po_intake_rows input, #po_supplier_name, #po_expected_date', function () {
        /* A stored decision belongs to the exact reviewed row content. */
        state.decisions = {};
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
        updateFormGate();
    });

    $(document).on('click', '.po-intake-decide', function () {
        decide($(this).attr('data-row-key'), $(this).attr('data-resolution'), $(this).attr('data-item-id'));
    });

    /* Type and attribute edits invalidate the review and trigger debounced
       live generation. */
    $(document).on('change', '#po_intake_rows select[data-col="item_type"]', function () {
        var rowEl = $(this).closest('tr');
        renderAttributes(rowEl);
        refreshNameSuggestion(rowEl);
        stickType($.trim($(this).val() || ''), rowEl);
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
    $(document).on('input', '#po_intake_rows input[data-col="cost_price"], #po_intake_rows input[data-col="selling_price"], #po_intake_rows input[data-col="mrp_price"]', function () {
        $(this).removeAttr('data-carried');
    });
    $(document).on('input', '#po_intake_rows input[data-col="quantity"], #po_intake_rows input[data-col="cost_price"]', function () {
        var rowEl = $(this).closest('tr');
        refreshNameSuggestion(rowEl);
        /* Typed quantities are not scheme inputs, but a typeless row's first
           real content is its only generation trigger. */
        var sku = rowEl.find('input[data-col="sku"]');
        if (!$.trim(sku.val() || '')) scheduleGenerate(rowEl);
    });
    $(document).on('input', '#po_intake_rows input[data-col="name"], #po_intake_rows input[data-col="selling_price"]', function () {
        $(this).attr('data-generated', $.trim($(this).val() || '') ? '' : '1');
    });
    /* A hand-edited SKU is never overwritten again on this row; clearing it
       back to blank hands control back to generation. */
    $(document).on('input', '#po_intake_rows input[data-col="sku"]', function () {
        $(this).attr('data-generated', $.trim($(this).val() || '') ? '' : '1');
        $(this).removeAttr('data-sku-receipt');
    });
    /* Ticking the box resolves every eligible row immediately; unticking
       withdraws only SKUs this module generated and the operator never edited. */
    $(document).on('change', '#po_intake_gen_sku', function () {
        $(this).data('genManual', true);
        invalidateReview();
        if ($(this).is(':checked')) {
            $('#po_intake_rows tr').each(function () { scheduleGenerate($(this)); });
            return;
        }
        $('#po_intake_rows input[data-col="sku"][data-generated="1"]').val('').removeAttr('data-generated').removeAttr('data-sku-receipt');
    });
    $(document).on('change', '#po_intake_gen_barcode', function () {
        $(this).data('genManual', true);
        invalidateReview();
    });

    /*
     * Rows keyed in from a physical supplier sheet are work: the browser's
     * own leave confirmation never lets an unreviewed batch go silently. A
     * committed batch is evidence, not a draft, and no longer warns.
     */
    if (!window.__poIntakeUnloadArmed) {
        window.__poIntakeUnloadArmed = true;
        window.addEventListener('beforeunload', function (event) {
            if (state.committed) return;
            var dirty = false;
            $('#po_intake_rows tr').each(function () {
                if (dirty) return;
                $(this).find('input[data-col], .po-intake-attr').each(function () {
                    if ($.trim($(this).val() || '')) { dirty = true; return false; }
                });
            });
            if (!dirty) return;
            event.preventDefault();
            event.returnValue = '';
        });
    }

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
        updateFormGate: updateFormGate,
        applyPriceCarryForward: applyPriceCarryForward,
        toggleMultiColour: toggleMultiColour,
        addMultiColourLine: addMultiColourLine,
        expandMultiColour: expandMultiColour,
        _expandableBlankRow: expandableBlankRow,
        _state: state
    };
})();
