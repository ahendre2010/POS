/*
 * Receiving price decisions (retail-onboarding design §4).
 *
 * The receiving screen's pricing panel sends `price_updates` alongside the
 * receiving save: the rows the operator explicitly reviewed - variant-
 * expanded where the item carries a family, one row otherwise. Two phases,
 * deliberately separate:
 *
 *   validate() runs BEFORE anything is written. Every row is re-checked
 *   server-side against the live catalog: the item must exist in this
 *   license/branch, the numbers must be non-negative, and the merged result
 *   must not put the selling price above the MRP. Any violation is a
 *   BLOCKING error for the whole save - the receiving is not written either,
 *   so a price decision and its goods receipt never disagree about which
 *   of them happened.
 *
 *   apply() runs AFTER the receiving write. Each row goes through
 *   item.repository.applyReceivingPrice - the same write mechanics as the
 *   single-item edit path (MRP cap, selling-price hold, price_history with
 *   process 'Receiving'), never a parallel price API. Rows are re-validated
 *   inside that method too, so a price that races the validation is still
 *   refused at the write.
 *
 * Silence is not consent: rows the operator never touched are simply absent
 * from price_updates, and absent rows are never written.
 */
const { ObjectId } = require('mongodb');
const marginPricing = require('../helpers/margin-pricing');

const MAX_ROWS = 500;

function cleanRows(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return null; // malformed - caller decides
  return input.slice(0, MAX_ROWS).map((row) => ({
    item_id: String((row && row.item_id) || ''),
    selling_price: row && row.selling_price,
    mrp_price: row && row.mrp_price,
  }));
}

/*
 * Check every row against the live catalog. Returns { error, message } for
 * the first blocking problem, or { rows: [...] } with the loaded item docs
 * attached for apply().
 */
async function validate(input, { itemsCollection, license, branchId } = {}) {
  const rows = cleanRows(input);
  if (rows === null) {
    return { error: true, message: 'price_updates must be a list of reviewed rows.' };
  }
  if (!rows.length) return { rows: [] };
  if (!itemsCollection) return { error: true, message: 'Pricing context unavailable.' };

  const out = [];
  for (const row of rows) {
    if (!ObjectId.isValid(row.item_id)) {
      return { error: true, message: 'A pricing row does not name a valid item.' };
    }
    const filter = { _id: new ObjectId(row.item_id) };
    if (license) filter.license = new ObjectId(license);
    const item = await itemsCollection.findOne(filter);
    if (!item) {
      return { error: true, message: 'A pricing row names an item that is not in this shop.' };
    }
    if (
      branchId &&
      Array.isArray(item.branch_access) &&
      item.branch_access.length &&
      !item.branch_access.some((b) => String(b.branch_id) === String(branchId)) &&
      String(item.branch_id || '') !== String(branchId)
    ) {
      return {
        error: true,
        message: `${item.name || 'An item'} is not available in this branch.`,
      };
    }

    const update = {};
    for (const field of ['selling_price', 'mrp_price']) {
      if (row[field] === undefined || row[field] === null || row[field] === '') continue;
      const v = Number(row[field]);
      if (!Number.isFinite(v) || v < 0) {
        return {
          error: true,
          message: `${item.name || 'Item'}: enter a valid non-negative ${field === 'mrp_price' ? 'MRP' : 'selling price'}.`,
        };
      }
      update[field] = Math.round(v * 100) / 100;
    }
    if (!Object.keys(update).length) continue; // a row with nothing decided writes nothing

    const violation = marginPricing.priceRuleViolation({ ...item, ...update });
    if (violation && violation.rule === 'exceeds_mrp') {
      return {
        error: true,
        rule: 'exceeds_mrp',
        message: `${item.name || 'Item'}: selling price ${violation.selling} is above the MRP ${violation.limit}. Lower the price or raise the MRP first.`,
      };
    }
    out.push({ item_id: row.item_id, update, item_name: item.name || '' });
  }
  return { rows: out };
}

/*
 * Write the validated rows through the item update path. Best effort per row
 * after validation has passed: individual refusals (a selling-price hold
 * landing between validate and write) are collected and reported, never
 * silently dropped.
 */
async function apply(rows, context = {}) {
  const ItemRepository = require('../repositories/item.repository');
  const repository = new ItemRepository();
  const results = [];
  for (const row of rows || []) {
    const r = await repository.applyReceivingPrice(row.item_id, row.update, context);
    results.push({
      item_id: row.item_id,
      item_name: row.item_name,
      applied: r.status === true && r.changed === true,
      held: r.held === true,
      message: r.message || '',
    });
  }
  return results;
}

module.exports = { validate, apply, cleanRows };
