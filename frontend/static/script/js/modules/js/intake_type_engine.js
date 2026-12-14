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
        colourMaster: []      // best-effort typeahead values, free entry regardless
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
        if (field === 'size') return (type && type.sizes) || [];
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
    function renderInputs(host, rowKey, type, inputClass) {
        host = $(host);
        host.empty();
        if (!type) return;
        attributeFields(type).forEach(function (field) {
            var listId = 'ite_dl_' + rowKey + '_' + field;
            var label = fieldLabel(field);
            var input = $('<input type="text" class="form-control form-control-sm mt-1" autocomplete="off">')
                .addClass(inputClass)
                .attr('data-attr', field)
                .attr('placeholder', label)
                .attr('aria-label', label);
            var values = suggestions(type, field);
            if (values.length) {
                input.attr('list', listId);
                var datalist = $('<datalist></datalist>').attr('id', listId);
                values.forEach(function (value) { datalist.append($('<option></option>').attr('value', value)); });
                host.append(datalist);
            }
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
        attributeFields(type).forEach(function (field) {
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
        suggestSku: suggestSku
    };
})();
