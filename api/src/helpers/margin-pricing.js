/* global window */
/*
 * Margin pricing arithmetic - ONE implementation, shared by the server and
 * the receiving screen.
 *
 * The receiving pricing panel suggests a retail price from the cost and a
 * margin/markup percentage. The server already had this arithmetic inside
 * item.repository.js (_marginCompute, _validMargin, _priceRuleViolation) for
 * the bulk margin tool; the receiving panel needs the SAME numbers client-
 * side, so the suggestion the operator sees is the price the server would
 * compute. Two copies of one formula disagree after the first edit, so both
 * sides load this file: the repository delegates to it, and the frontend
 * bundle ships it verbatim (pages_css_js_map.json).
 *
 *   margin mode  selling = cost / (1 - margin/100)   (margin is % OF selling)
 *   markup mode  selling = cost * (1 + margin/100)   (margin is % ON cost)
 *
 * A cost of zero or less has no basis for a margin and returns null - the
 * caller leaves that row alone rather than pricing it at zero.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PosnicMarginPricing = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  function suggest(mode, marginPct, cost) {
    const m = Number(marginPct);
    const c = Number(cost) || 0;
    if (c <= 0) return null; // no cost -> no basis for a margin
    if (!Number.isFinite(m)) return null;
    const val = mode === 'markup' ? c * (1 + m / 100) : c / (1 - m / 100);
    return Math.round(val * 100) / 100;
  }

  function validateMargin(marginPct, mode) {
    const m = Number(marginPct);
    if (!Number.isFinite(m) || m < 0) return 'Enter a valid margin percentage';
    if (mode !== 'markup' && m >= 100) return 'A margin of 100% or more is not possible';
    return null;
  }

  /*
   * The price rules a price write must not quietly break.
   *
   * After a proposed change sets `field` to `newV`, the selling price must not
   * end up ABOVE the MRP (an increase gone too far) nor BELOW the company/cost
   * price (a decrease that sells at a loss). Each is only judged when the
   * reference price is actually set - an item with no MRP or no cost recorded
   * is not a violation, just unconfigured. Returns the broken rule, or null.
   *
   * `field`/`newV` are optional: omit them to judge the item as it stands.
   */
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
