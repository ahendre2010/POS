/* global window */
/* Shared browser/server margin arithmetic. Margin is a fraction of selling;
   markup is a fraction of cost. Nonpositive cost has no basis, so it returns
   null rather than suggesting zero. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PosnicMarginPricing = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  function suggest(mode, marginPct, cost) {
    const m = Number(marginPct);
    const c = Number(cost) || 0;
    if (c <= 0 || !Number.isFinite(m) || m < 0) return null;
    if (mode !== 'markup' && m >= 100) return null;
    const val = mode === 'markup' ? c * (1 + m / 100) : c / (1 - m / 100);
    return Math.round(val * 100) / 100;
  }

  function validateMargin(marginPct, mode) {
    const m = Number(marginPct);
    if (!Number.isFinite(m) || m < 0) return 'Enter a valid margin percentage';
    if (mode !== 'markup' && m >= 100) return 'A margin of 100% or more is not possible';
    return null;
  }

  /* Judge the merged price state; unset MRP/cost is unconfigured, not a
     violation. `field`/`newV` optionally model one proposed change. */
  function priceRuleViolation(item, field, newV) {
    let sell = Number(item && item.selling_price) || 0;
    let mrp = Number(item && item.mrp_price) || 0;
    let cost = Number(item && item.company_price) || 0;
    if (field === 'selling_price') sell = Number(newV) || 0;
    else if (field === 'mrp_price') mrp = Number(newV) || 0;
    else if (field === 'company_price') cost = Number(newV) || 0;
    if (mrp > 0 && sell > mrp) return { rule: 'exceeds_mrp', selling: sell, limit: mrp };
    if (cost > 0 && sell < cost) return { rule: 'below_cost', selling: sell, limit: cost };
    return null;
  }

  return { suggest, validateMargin, priceRuleViolation };
});
