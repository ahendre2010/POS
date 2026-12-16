/*
 * The shop's internal identifier policy, read by the intake grids.
 *
 * The authoritative copy lives on the synchronized branch document and is
 * served by items/internalIdentifierSettings (readable with ordinary item
 * permission - the values are three non-sensitive booleans, and the people
 * who scan items into a grid are exactly the people who need to know whether
 * the generation boxes exist). The settings page is NOT the only reader, so
 * this helper fetches the API instead of trusting a cache that nothing was
 * writing.
 *
 * The policy is PER BRANCH, so the cache is keyed by branch: switching
 * branches in one browser must never show the previous branch's generation
 * boxes. Failure is safe in both directions regardless: an unreadable
 * setting means the boxes stay hidden, and even a stale "on" answer cannot
 * invent consent because the server re-checks the stored branch document
 * before generating a single value.
 */
(function (root) {
    'use strict';
    var memory = {};

    function branchKey() {
        try {
            return String(root.PosnicPro && root.PosnicPro.local
                ? root.PosnicPro.local.get('branch_id_set') || '' : '');
        } catch (e) { return ''; }
    }

    function normalize(value) {
        value = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        return {
            enabled: value.enabled === true,
            generate_barcode: value.generate_barcode === true,
            generate_sku: value.generate_sku === true
        };
    }

    function cached() {
        var branch = branchKey();
        if (memory[branch]) return memory[branch];
        try {
            var raw = root.PosnicPro && root.PosnicPro.local
                ? root.PosnicPro.local.get('inventory_internal_identifiers') : null;
            if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = null; } }
            /* The stored cache carries its branch with it; a cache written
               for another branch is not an answer for this one. */
            if (raw && typeof raw === 'object' && raw.branch === branch && raw.values) {
                memory[branch] = normalize(raw.values);
                return memory[branch];
            }
        } catch (e) { /* no cache */ }
        return null;
    }

    function refresh(done) {
        if (!root.PosnicPro || typeof root.PosnicPro.get !== 'function') {
            if (typeof done === 'function') done(cached());
            return;
        }
        root.PosnicPro.get({ url: 'items/internalIdentifierSettings' }, function (response) {
            if (response && response.type === 'success' && response.data && response.data.values) {
                var branch = branchKey();
                memory[branch] = normalize(response.data.values);
                try {
                    /* localStorage stores STRINGS - passing the object would
                       persist "[object Object]" and the cross-page cache
                       would never be readable again. */
                    root.PosnicPro.local.set('inventory_internal_identifiers', JSON.stringify({
                        branch: branch,
                        values: memory[branch]
                    }));
                } catch (e) { /* cache best-effort */ }
            }
            if (typeof done === 'function') done(cached());
        }, function () {
            /* Offline or permission-denied: the last known answer for THIS
               branch, if any. Generation itself is enforced server-side
               either way. */
            if (typeof done === 'function') done(cached());
        });
    }

    root.PosnicIdentifierSettings = { normalize: normalize, cached: cached, refresh: refresh };
    if (typeof module === 'object' && module.exports) module.exports = root.PosnicIdentifierSettings;
})(typeof window !== 'undefined' ? window : globalThis);
