/* global window */
/* Shared browser/server margin arithmetic. Margin is a fraction of selling;
   markup is a fraction of cost. Nonpositive cost has no basis, so it returns
   null rather than suggesting zero. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PosnicMarginPricing = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  function rawPrice(mode, marginPct, cost) {
    const m = Number(marginPct);
    const c = Number(cost) || 0;
    if (c <= 0 || !Number.isFinite(m) || m < 0) return null;
    if (mode !== 'markup' && m >= 100) return null;
    return mode === 'markup' ? c * (1 + m / 100) : c / (1 - m / 100);
  }

  function suggest(mode, marginPct, cost) {
    const val = rawPrice(mode, marginPct, cost);
    return val === null ? null : Math.round(val * 100) / 100;
  }

  function currencyCode(value) {
    if (Array.isArray(value)) return currencyCode(value[0]);
    const text =
      value && typeof value === 'object'
        ? [
            value.currencyCode,
            value.currency_code,
            value.currency_text,
            value.currency_type,
            value.currency,
          ]
            .filter(Boolean)
            .join(' ')
        : String(value || '');
    // Posnic currency labels put the ISO code after the slash; names can contain acronyms such as CFA/CFP.
    const labeled = text.match(/\/\s*([A-Z]{3})\b/);
    if (labeled) return labeled[1];
    const direct = text.match(/\b[A-Z]{3}\b/);
    if (direct) return direct[0];
    if (text.includes('₹')) return 'INR';
    return '';
  }

  function currencyDigits(code) {
    if (!code) return 2;
    try {
      return new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions()
        .maximumFractionDigits;
    } catch (e) {
      return 2;
    }
  }

  /* Blank keeps the currency default: INR retail prices use ₹5 steps and
     other currencies use their minor unit, but never below the POS catalog's
     cent precision. Currency alone cannot represent country-specific
     cash-rounding law, so this deliberately avoids pretending EUR/USD have
     one physical rule. A configured step is a shop choice, in major currency
     units, and must be representable at the catalog's cent precision. */
  function normalizeCashStep(value) {
    if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') {
      if (
        value === undefined ||
        value === null ||
        (typeof value === 'string' && value.trim() === '')
      )
        return '';
      return null;
    }
    const step = Number(value);
    if (!Number.isFinite(step) || step < 0.01 || step > 999999.99) return null;
    const scaled = step * 100;
    const cents = Math.round(scaled);
    if (Math.abs(scaled - cents) > 1e-7) return null;
    return cents / 100;
  }

  function cashIncrement(value, customStep) {
    const custom = normalizeCashStep(customStep);
    if (typeof custom === 'number') return custom;
    const code = currencyCode(value);
    if (code === 'INR') return 5;
    return Math.max(10 ** -currencyDigits(code), 0.01);
  }

  function cashDigits(value, customStep) {
    return incrementDigits(cashIncrement(value, customStep));
  }

  function incrementDigits(step) {
    const text = String(step);
    if (!text.includes('e') && !text.includes('E')) {
      const dot = text.indexOf('.');
      return dot === -1 ? 0 : text.length - dot - 1;
    }
    const [base, exponentText] = text.toLowerCase().split('e');
    const exponent = Number(exponentText) || 0;
    const decimals = base.includes('.') ? base.length - base.indexOf('.') - 1 : 0;
    return Math.max(0, decimals - exponent);
  }

  function roundUpToIncrement(amount, increment) {
    const value = Number(amount);
    const step = Number(increment);
    if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return null;
    const factor = 10 ** incrementDigits(step);
    const stepUnits = Math.round(step * factor);
    if (!stepUnits) return null;
    const scaled = value * factor;
    const tolerance = Number.EPSILON * 8 * Math.max(1, Math.abs(scaled));
    const units = Math.ceil((scaled - tolerance) / stepUnits);
    return (units * stepUnits) / factor;
  }

  function roundUpForCash(amount, currency, customStep) {
    return roundUpToIncrement(amount, cashIncrement(currency, customStep));
  }

  function suggestRetail(mode, marginPct, cost, currency, customStep) {
    const exact = rawPrice(mode, marginPct, cost);
    if (exact === null) return null;
    return roundUpForCash(exact, currency, customStep);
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

  return {
    suggest,
    suggestRetail,
    validateMargin,
    priceRuleViolation,
    cashIncrement,
    normalizeCashStep,
    roundUpForCash,
    roundUpToIncrement,
    currencyCode,
    cashDigits,
  };
});
