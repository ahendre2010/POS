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
    var COLUMNS = ['barcode', 'sku', 'name', 'quantity', 'cost_price', 'selling_price', 'mrp_price', 'category', 'unit', 'tax'];
    var state = {
        batchId: null,
        reviewToken: null,
        review: null,
        decisions: {},      // row_key -> { resolution, existing_item_id }
        committed: null,
        busy: false
    };

    function t(key, english) {
        return PosnicPro.i18n && PosnicPro.i18n.t ? PosnicPro.i18n.t(key, english) : english;
    }

    function esc(value) {
        return $('<span>').text(value == null ? '' : value).html();
    }

    function newBatchId() {
        if (window.crypto && window.crypto.randomUUID) return 'pi-' + window.crypto.randomUUID();
        return 'pi-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    }

    function resetBatch() {
        state.batchId = null;
        state.reviewToken = null;
        state.review = null;
        state.decisions = {};
        state.committed = null;
        $('#po_intake_commit_btn').prop('disabled', true);
        $('#po_intake_review').empty();
        $('#po_intake_done').hide().empty();
    }

    function toggle() {
        var panel = $('#po_intake_panel');
        if (panel.is(':visible')) { panel.hide(); return; }
        panel.show();
        if (!$('#po_intake_rows tr').length) { for (var i = 0; i < 5; i++) addRow(); }
        $('#po_intake_rows input').first().trigger('focus');
    }

    function rowInputs(rowEl) {
        var out = {};
        $(rowEl).find('input[data-col]').each(function () {
            out[$(this).data('col')] = $(this).val();
        });
        return out;
    }

    function addRow(values) {
        var html = '<tr>' + COLUMNS.map(function (col) {
            var numeric = ['quantity', 'cost_price', 'selling_price', 'mrp_price'].includes(col);
            return '<td><input type="text" class="form-control form-control-sm po-intake-cell" data-col="' + col + '"'
                + (numeric ? ' inputmode="decimal"' : '')
                + ' aria-label="' + esc(col.replace(/_/g, ' ')) + '" autocomplete="off"></td>';
        }).join('') + '<td><button type="button" class="btn btn-sm btn-link text-danger px-1" onclick="PosnicPro.purchaseIntake.removeRow(this);" aria-label="Remove row" data-t-aria-label="lang_intake_remove_row">&times;</button></td></tr>';
        var rowEl = $(html);
        $('#po_intake_rows').append(rowEl);
        if (values) {
            COLUMNS.forEach(function (col, index) {
                if (values[index] != null) rowEl.find('input[data-col="' + col + '"]').val(values[index]);
            });
        }
        return rowEl;
    }

    function removeRow(btn) {
        $(btn).closest('tr').remove();
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
    }

    function clearRows() {
        $('#po_intake_rows').empty();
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
                if (colIndex < cells.length) {
                    target.find('input[data-col="' + col + '"]').val($.trim(cells[colIndex]));
                }
            });
        });
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
    }

    /* Scanner flow: Enter in the barcode column jumps to the next row's
       barcode cell, growing the grid so scanning a whole crate never
       touches the mouse. */
    function handleKeydown(event) {
        if (event.key !== 'Enter') return;
        var input = $(event.target);
        if (input.data('col') !== 'barcode') return;
        event.preventDefault();
        var rowEl = input.closest('tr');
        var next = rowEl.next('tr');
        if (!next.length) next = addRow();
        next.find('input[data-col="barcode"]').trigger('focus');
    }

    function collectRows() {
        var rows = [];
        $('#po_intake_rows tr').each(function (index) {
            var values = rowInputs(this);
            var empty = COLUMNS.every(function (col) { return !$.trim(values[col] || ''); });
            if (empty) return;
            var number = function (v) {
                var trimmed = $.trim(v || '');
                return trimmed === '' ? null : Number(trimmed);
            };
            var key = 'r' + (index + 1);
            var decision = state.decisions[key] || {};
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
                resolution: decision.resolution || 'auto',
                existing_item_id: decision.existing_item_id || '',
                generate: { sku: false, barcode: false }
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

    var STATUS_LABELS = {
        'create-item': 'lang_intake_status_create',
        'use-existing': 'lang_intake_status_existing',
        'attach-existing': 'lang_intake_status_attach',
        'needs-review': 'lang_intake_status_review',
        error: 'lang_intake_status_error'
    };
    var STATUS_TEXT = {
        'create-item': 'New item',
        'use-existing': 'Existing item',
        'attach-existing': 'Attach barcode',
        'needs-review': 'Needs a decision',
        error: 'Error'
    };

    function renderReview(data) {
        var host = $('#po_intake_review').empty();
        var counts = data.counts || {};
        var summary = $('<div class="mb-2"></div>');
        summary.append('<span class="badge badge-success mr-1">' + counts.create + ' ' + esc(t('lang_intake_new_items', 'new')) + '</span>');
        summary.append('<span class="badge badge-info mr-1">' + counts.existing + ' ' + esc(t('lang_intake_existing_items', 'existing')) + '</span>');
        if (counts.errors) summary.append('<span class="badge badge-danger mr-1">' + counts.errors + ' ' + esc(t('lang_intake_errors', 'errors')) + '</span>');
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
            var key = STATUS_LABELS[row.status] || 'lang_intake_status_error';
            tr.append('<td><span class="badge badge-' + (row.status === 'error' ? 'danger' : row.status === 'needs-review' ? 'warning' : row.status === 'create-item' ? 'success' : 'info') + '">' + esc(t(key, STATUS_TEXT[row.status] || row.status)) + '</span></td>');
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
               choice feeds the next review, never a silent merge. */
            if (row.status === 'needs-review' && row.match && row.match.item_id) {
                actions.append('<button type="button" class="btn btn-sm btn-outline-info mr-1" onclick="PosnicPro.purchaseIntake.decide(\'' + esc(row.row_key) + '\',\'use-existing\',\'' + esc(row.match.item_id) + '\');">' + esc(t('lang_intake_use_existing', 'Use existing')) + '</button>');
                actions.append('<button type="button" class="btn btn-sm btn-outline-success" onclick="PosnicPro.purchaseIntake.decide(\'' + esc(row.row_key) + '\',\'create-item\',\'\');">' + esc(t('lang_intake_create_new', 'Create new')) + '</button>');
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

    function renderDone(data) {
        $('#po_intake_review').empty();
        var host = $('#po_intake_done').show().empty();
        var order = data.purchase_order || {};
        var box = $('<div class="alert alert-success mb-2"></div>');
        box.append('<div><strong>' + esc(t('lang_intake_done', 'Batch committed.')) + '</strong> '
            + esc(t('lang_intake_done_detail', 'Items and the purchase order were written together.')) + '</div>');
        box.append('<div class="mt-1"><a href="#/purchaseorders/' + esc(order.id) + '">' + esc(t('lang_intake_open_order', 'Open the purchase order')) + ' (' + esc(order.po_id || '') + ')</a></div>');
        if (data.receive_now) {
            /* receive_now is honest about its limit: stock moves only through
               the normal receiving flow, never through intake itself. */
            box.append('<div class="mt-1"><small>' + esc(t('lang_intake_receive_manual', 'Confirm the physical quantities in the normal receiving flow - intake never writes stock on its own.')) + '</small></div>');
        }
        host.append(box);
        var actions = $('<div class="d-flex" style="gap:8px;"></div>');
        actions.append('<button type="button" class="btn btn-sm btn-outline-primary" onclick="PosnicPro.purchaseIntake.printLabels();"><i class="feather icon-printer mr-1"></i>' + esc(t('lang_intake_print_labels', 'Print labels')) + '</button>');
        actions.append('<button type="button" class="btn btn-sm btn-outline-secondary" onclick="PosnicPro.purchaseIntake.clearRows();">' + esc(t('lang_intake_new_batch', 'Start a new batch')) + '</button>');
        host.append(actions);
        PosnicPro.alert('success', t('lang_intake_done', 'Batch committed.'));
    }

    /*
     * Labels use the shelf-label injected-entry contract:
     * PosnicShelfLabels.open(null, { entries, quantityBasis, source }). Before
     * receipt the honest basis is the ORDERED quantity. Rows without barcodes
     * are excluded by the label wizard with their names shown - never
     * silently skipped.
     */
    function printLabels() {
        if (!state.committed) return;
        var quantities = {};
        collectRows().forEach(function (row) { quantities[row.row_key] = row.quantity; });
        var entries = (state.committed.rows || [])
            .filter(function (row) { return row.item_id; })
            .map(function (row) {
                var gridRow = null;
                $('#po_intake_rows tr').each(function (index) {
                    if ('r' + (index + 1) === row.row_key) gridRow = rowInputs(this);
                });
                return {
                    item: {
                        _id: row.item_id,
                        id: row.item_id,
                        item_name: (gridRow && gridRow.name) || '',
                        name: (gridRow && gridRow.name) || '',
                        barcode_id: row.barcode_id || (gridRow && gridRow.barcode) || ''
                    },
                    copies: Number((gridRow && gridRow.quantity) || quantities[row.row_key]) || 1
                };
            });
        if (!entries.length) {
            PosnicPro.alert('error', t('lang_intake_no_label_rows', 'There is nothing to print labels for.'));
            return;
        }
        if (!window.PosnicShelfLabels || typeof window.PosnicShelfLabels.open !== 'function') {
            PosnicPro.alert('error', t('lang_intake_labels_unavailable', 'The label designer is not available on this installation yet.'));
            return;
        }
        window.PosnicShelfLabels.open(null, {
            entries: entries,
            quantityBasis: 'ordered',
            source: { type: 'purchase-intake', batch_id: state.committed.batch_id }
        });
    }

    /* Paste and scanner wiring is delegated once on the grid container so
       rows added later behave identically. */
    $(document).on('paste', '#po_intake_rows input', handlePaste);
    $(document).on('keydown', '#po_intake_rows input', handleKeydown);
    /* Any manual edit invalidates the review: committing a payload that
       differs from what was reviewed is exactly what the token prevents,
       so the UI forces a fresh review instead of failing later. */
    $(document).on('input', '#po_intake_rows input, #po_supplier_name, #po_expected_date', function () {
        state.reviewToken = null;
        $('#po_intake_commit_btn').prop('disabled', true);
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
        parsePaste: parsePaste,
        collectRows: collectRows,
        payload: payload,
        _state: state
    };
})();
