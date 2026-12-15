/*
 * The scheme-driven item-type engine, shared by every bulk-entry surface.
 *
 * One engine, two doors: purchase intake (supplier stock rows) and the
 * upstream bulk item add grid both ask the same questions - which type is
 * this piece, which attributes does its SKU scheme encode, what should the
 * SKU be. Before this module existed each surface grew its own copy of that
 * logic, which is exactly the parallel universe the upstream direction is
 * meant to avoid. Everything here is transport- and markup-only: the engine
 * never writes an item, never decides consent, and never owns a grid row.
 * Consent (the per-batch generation boxes) stays with the host surface;
 * this module only answers questions.
 *
 * Load once per page: the types and variant masters are one fetch shared by
 * every consumer, because a till entering a catalogue has no reason to ask
 * the server the same question twice.
 */
PosnicPro.intakeTypeEngine = (function () {
    var state = {
        loading: false,
        listeners: [],
        itemTypes: null,      // seeded types from GET setup/item-types
        variantMasters: {},   // lowercase master name -> values
        colourMaster: [],     // best-effort typeahead values, free entry regardless
        catalogSuggestions: { brand: [], size: [] }, // distinct values already used on branch items
        catalogLoading: false,
        catalogLoaded: false
    };

    function t(key, english) {
        return PosnicPro.i18n && PosnicPro.i18n.t ? PosnicPro.i18n.t(key, english) : english;
    }

    function esc(value) {
        return $('<span>').text(value == null ? '' : value).html();
    }

    function ready() {
        state.loading = false;
        var listeners = state.listeners;
        state.listeners = [];
        listeners.forEach(function (fn) {
            try { fn(); } catch (e) { /* one surface's failure is not another's */ }
        });
    }

    /* Fetch the types and the variant masters once. Every listener runs when
       the answer lands; a failure answers empty rather than hanging the page,
       because free typing must always work without the masters. */
    function load(done) {
        if (state.itemTypes) { if (done) done(); return; }
        if (done) state.listeners.push(done);
        if (state.loading) return;
        state.loading = true;
        PosnicPro.get({ url: 'setup/item-types', data: '' }, function (response) {
            state.itemTypes = (response && response.type === 'success' && Array.isArray(response.data)) ? response.data : [];
            ready();
        }, function () {
            state.itemTypes = [];
            ready();
        });
        loadCatalogSuggestions();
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
        }, function () {});
    }

    function appendUnique(list, value) {
        var text = $.trim(value == null ? '' : String(value));
        if (!text) return false;
        var folded = text.toLowerCase();
        for (var i = 0; i < list.length; i++) {
            if (String(list[i]).toLowerCase() === folded) return false;
        }
        list.push(text);
        return true;
    }

    function addCatalogValue(field, value) {
        if (field !== 'brand' && field !== 'size') return false;
        return appendUnique(state.catalogSuggestions[field], value);
    }

    /* Items carry brand as a first-class catalog fact. Size is older and
       messier: seeded intake rows use it as a scheme attribute, while variant
       families persist it as the variant axis/value. Read every honest shape
       rather than inventing another item schema for the typeahead. */
    function harvestItem(item) {
        if (!item || typeof item !== 'object') return;
        addCatalogValue('brand', item.brand);
        addCatalogValue('size', item.size);
        if (/^size$/i.test(String(item.variant_axis || ''))) addCatalogValue('size', item.variant_value);
        var attrs = item.attributes;
        if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
            Object.keys(attrs).forEach(function (key) {
                if (/^size$/i.test(key)) addCatalogValue('size', attrs[key]);
                if (/^brand$/i.test(key)) addCatalogValue('brand', attrs[key]);
            });
        }
    }

    function rowsFromItemsResponse(response) {
        var payload = response && response.data;
        if (Array.isArray(payload)) return { rows: payload, pages: 1 };
        if (payload && Array.isArray(payload.list)) {
            return { rows: payload.list, pages: Number(payload.total_pages) || 1 };
        }
        if (response && Array.isArray(response.list)) {
            return { rows: response.list, pages: Number(response.total_pages) || 1 };
        }
        return { rows: [], pages: 1 };
    }

    /* The item list API deliberately caps a page at 100 rows, so the walk is
       sequential rather than one unbounded catalogue export. It happens once
       per sitting and uses the ordinary branch-scoped items read: license and
       branch isolation are enforced by the API exactly as they are for the
       item list itself. */
    function loadCatalogSuggestions() {
        if (state.catalogLoaded || state.catalogLoading) return;
        state.catalogLoading = true;
        var fetchPage = function (page) {
            PosnicPro.get({ url: 'items', data: { limit: 100, page: page, sort: 'recent' } }, function (response) {
                var result = rowsFromItemsResponse(response);
                result.rows.forEach(harvestItem);
                var pages = result.pages || 1;
                if (page < pages && result.rows.length) {
                    fetchPage(page + 1);
                    return;
                }
                state.catalogLoaded = true;
                state.catalogLoading = false;
                /* Existing datalist options are live DOM, not a rerender:
                   refresh them in place when the catalogue answer arrives. */
                refreshOpenSuggestionLists();
            }, function () {
                state.catalogLoaded = true;
                state.catalogLoading = false;
            });
        };
        fetchPage(1);
    }

    function merged() {
        var values = Array.prototype.slice.call(arguments);
        var out = [];
        values.forEach(function (list) {
            (list || []).forEach(function (value) { appendUnique(out, value); });
        });
        return out;
    }

    function refreshOpenSuggestionLists() {
        $('input[data-attr][list]').each(function () {
            var input = $(this);
            var listId = input.attr('list');
            var list = document.getElementById(listId);
            if (!list) return;
            var host = input.closest('span,div,td,tr');
            var typeId = input.attr('data-type-id') || host.find('select[data-col="item_type"],select.bulk-type').first().val();
            refreshDatalistOptions(input, list, typeId);
        });
    }

    function refreshDatalistOptions(input, list, typeId) {
        var field = input.attr('data-attr');
        var type = typeById(typeId);
        var values = suggestions(type, field);
        if (!values.length) return;
        list = $(list);
        list.empty();
        values.forEach(function (value) { list.append($('<option></option>').attr('value', value)); });
    }

    function rememberTypedValue(input) {
        var field = input.attr('data-attr');
        if (field !== 'brand' && field !== 'size') return;
        if (!addCatalogValue(field, input.val())) return;
        var listId = input.attr('list');
        var list = listId && document.getElementById(listId);
        if (list) {
            var host = input.closest('span,div,td,tr');
            var typeId = input.attr('data-type-id') || host.find('select[data-col="item_type"],select.bulk-type').first().val();
            refreshDatalistOptions(input, list, typeId);
        }
    }

    function typeById(id) {
        return (state.itemTypes || []).filter(function (type) { return String(type._id) === String(id); })[0] || null;
    }

    function schemeAttributeFields(template) {
        var fields = [];
        String(template || '').replace(/\{([a-z]+)(?::\d+)?\}/g, function (match, name) {
            if (name !== 'type' && name !== 'seq' && fields.indexOf(name) === -1) fields.push(name);
            return match;
        });
        return fields;
    }

    /* The questions come from the SELECTED TYPE'S SCHEME, not only from the
       controlled variant masters. A scheme that says {brand} must ask for
       brand even when brand is deliberately free text rather than a master;
       controlled size/colour fields then join any scheme-only fields. */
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

    function suggestions(type, field) {
        if (field === 'size') {
            return merged((type && type.sizes) || [], state.variantMasters.size || [], state.catalogSuggestions.size || []);
        }
        if (field === 'brand') {
            return merged(state.variantMasters.brand || [], state.catalogSuggestions.brand || []);
        }
        if (field === 'colour') return state.colourMaster;
        return state.variantMasters[field.toLowerCase()] || [];
    }

    function fieldLabel(field) {
        /* Literal translation keys: the coverage scanner cannot read a
           composed key, and an untranslated placeholder is what a shop types
           into. Unknown fields fall back to their own name. */
        return field === 'size' ? t('lang_intake_attr_size', 'Size')
            : field === 'colour' ? t('lang_intake_attr_colour', 'Colour')
            : field === 'brand' ? t('lang_intake_attr_brand', 'Brand')
            : field.charAt(0).toUpperCase() + field.slice(1);
    }

    /*
     * Render the attribute inputs a type needs into the host element.
     * Colour/size/brand are free-text inputs with datalist typeahead from
     * the seeded masters when one exists - never forced selects, because a
     * supplier's shade card does not ask permission before inventing a colour.
     * `inputClass` names the inputs so the host surface can find them; the
     * change callback lets the host re-derive names and SKUs.
     */
    function renderInputs(host, rowKey, type, inputClass, options) {
        host = $(host);
        host.empty();
        if (!type) return;
        var exclude = options && Array.isArray(options.exclude) ? options.exclude : [];
        var fields = attributeFields(type);
        (options && Array.isArray(options.include) ? options.include : []).forEach(function (field) {
            if (fields.indexOf(field) === -1) fields.push(field);
        });
        fields.forEach(function (field) {
            if (exclude.indexOf(field) !== -1) return;
            var listId = 'ite_dl_' + rowKey + '_' + field;
            var label = fieldLabel(field);
            var input = $('<input type="text" class="form-control form-control-sm mt-1" autocomplete="off">')
                .addClass(inputClass)
                .attr('data-attr', field)
                .attr('data-type-id', type && type._id ? type._id : '')
                .attr('placeholder', label)
                .attr('aria-label', label);
            var values = suggestions(type, field);
            /* Brand/size suggestions can arrive a beat after the row because
               they are harvested from the branch catalogue. Attach an empty
               datalist up front for those two fields and fill it in place;
               other free-text attributes still get a list only when a master
               has answers. */
            if (values.length || field === 'brand' || field === 'size') {
                input.attr('list', listId);
                var datalist = $('<datalist></datalist>').attr('id', listId);
                values.forEach(function (value) { datalist.append($('<option></option>').attr('value', value)); });
                host.append(datalist);
            }
            input.on('change.iteSuggestions', function () { rememberTypedValue($(this)); });
            host.append(input);
        });
    }

    /* Masters sometimes answer after the operator started typing: attach only
       the missing datalists in place - never redraw under the typing finger. */
    function attachMissingSuggestions(host, rowKey, type, inputClass) {
        if (!type) return;
        host = $(host);
        host.find('.' + inputClass).each(function () {
            var input = $(this);
            if (input.attr('list')) return;
            var field = input.attr('data-attr');
            var values = suggestions(type, field);
            if (!values.length) return;
            var listId = 'ite_dl_' + rowKey + '_' + field;
            input.attr('list', listId);
            var datalist = $('<datalist></datalist>').attr('id', listId);
            values.forEach(function (value) { datalist.append($('<option></option>').attr('value', value)); });
            host.append(datalist);
        });
    }

    function readInputs(host, inputClass) {
        var out = {};
        $(host).find('.' + inputClass).each(function () {
            var value = $.trim($(this).val() || '');
            if (value) out[$(this).attr('data-attr')] = value;
        });
        return out;
    }

    /* Names are suggested, never imposed: type plus the attributes already
       typed is enough for a rapid row, and the operator can still replace it
       when the supplier's wording is better. */
    function suggestedName(type, attributes) {
        if (!type) return '';
        var parts = [type.name];
        var fields = attributeFields(type).slice();
        /* Multi-colour expansion always carries a colour even when a type's
           older metadata omitted it; the name still has to say which physical
           row this is. Scheme-declared attributes keep their normal order. */
        if (attributes && attributes.colour && fields.indexOf('colour') === -1) fields.push('colour');
        fields.forEach(function (field) {
            if (attributes[field]) parts.push(attributes[field]);
        });
        return parts.join(' ');
    }

    /*
     * Ask the scheme-driven generator for a SKU. This only ever SUGGESTS:
     * the server renders the scheme and allocates its sequence, and the host
     * surface decides which blank field the answer may fill. Whether the
     * question may be asked at all - the per-batch generation consent - is
     * the host's decision, made before calling this.
     */
    function suggestSku(typeId, attributes, ok, fail) {
        PosnicPro.post({
            url: 'items/generate-sku',
            data: JSON.stringify({ item_type: typeId, attributes: attributes })
        }, function (response) {
            if (!response || response.type !== 'success' || !response.data || !response.data.sku) {
                if (fail) fail((response && response.message) || '');
                return;
            }
            ok(response.data);
        }, function (xhr) {
            var message = '';
            try { message = (JSON.parse(xhr.responseText) || {}).message || ''; } catch (e) { /* no detail */ }
            if (fail) fail(message);
        });
    }

    /* The catalog is not static within a sitting: seeding another vertical
       in Settings adds types the loaded answer does not have. The seed hands
       the engine a forget, and the next load asks the server again - the
       alternative was a full page reload as the only way to meet types the
       shop had JUST created. */
    function invalidate() {
        state.itemTypes = null;
        state.loading = false;
        state.listeners = [];
    }

    return {
        load: load,
        invalidate: invalidate,
        typeById: typeById,
        types: function () { return state.itemTypes || []; },
        schemeAttributeFields: schemeAttributeFields,
        attributeFields: attributeFields,
        suggestions: suggestions,
        renderInputs: renderInputs,
        attachMissingSuggestions: attachMissingSuggestions,
        readInputs: readInputs,
        suggestedName: suggestedName,
        suggestSku: suggestSku,
        catalogSuggestions: function () { return state.catalogSuggestions; },
        registerSuggestion: addCatalogValue,
        reloadSuggestions: function () {
            state.catalogLoaded = false;
            state.catalogLoading = false;
            loadCatalogSuggestions();
        }
    };
})();
