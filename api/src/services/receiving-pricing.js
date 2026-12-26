'use strict';

/*
 * Validation runs before the receiving write; apply runs after it through the
 * item write path. Rows absent from price_updates are never written.
 */
const { ObjectId } = require('mongodb');
const marginPricing = require('../helpers/margin-pricing');
const { itemBranchScope } = require('../helpers/item-branch-scope');

const MAX_ROWS = 500;
const NOT_DELETED = Object.freeze({ del_status: { $nin: [1, '1', true] } });

function blank(value) {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  );
}

function cleanRows(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return null;
  return input.map((row) => ({
    item_id: String((row && row.item_id) || ''),
    selling_price: row && row.selling_price,
    mrp_price: row && row.mrp_price,
  }));
}

async function validate(input, { itemsCollection, license, branchId, receiptItemIds } = {}) {
  if (Array.isArray(input) && input.length > MAX_ROWS) {
    return { error: true, message: `price_updates cannot exceed ${MAX_ROWS} rows.` };
  }
  const rows = cleanRows(input);
  if (rows === null) {
    return { error: true, message: 'price_updates must be a list of reviewed rows.' };
  }
  if (!rows.length) return { rows: [] };
  if (!itemsCollection) return { error: true, message: 'Pricing context unavailable.' };
  const scope = itemBranchScope(branchId);
  if (!scope) return { error: true, message: 'Branch not found.' };
  if (!license || !ObjectId.isValid(String(license))) {
    return { error: true, message: 'License context is required' };
  }
  const licenseId = new ObjectId(String(license));

  let receivedIds = null;
  const receivedVariantGroups = new Set();
  if (Array.isArray(receiptItemIds)) {
    const ids = receiptItemIds
      .filter((id) => ObjectId.isValid(String(id)))
      .map((id) => new ObjectId(String(id)));
    receivedIds = new Set(ids.map(String));
    if (ids.length) {
      const receivedItems = await itemsCollection
        .find(
          { _id: { $in: ids }, ...NOT_DELETED, ...scope, license: licenseId },
          { projection: { variant_group_id: 1 } }
        )
        .toArray();
      receivedItems.forEach((item) => {
        if (item.variant_group_id) receivedVariantGroups.add(String(item.variant_group_id));
      });
    }
  }

  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!ObjectId.isValid(row.item_id)) {
      return { error: true, message: 'A pricing row does not name a valid item.' };
    }
    const itemKey = String(new ObjectId(row.item_id));
    if (seen.has(itemKey)) {
      return { error: true, message: 'A pricing row names the same item more than once.' };
    }
    seen.add(itemKey);

    const filter = { _id: new ObjectId(row.item_id), ...NOT_DELETED, ...scope, license: licenseId };
    const item = await itemsCollection.findOne(filter);
    if (!item) {
      return { error: true, message: 'A pricing row names an item that is not in this shop.' };
    }

    // Variant families price together; unrelated catalogue rows cannot ride on a receipt.
    if (receivedIds && !receivedIds.has(itemKey)) {
      const group = item.variant_group_id ? String(item.variant_group_id) : '';
      if (!group || !receivedVariantGroups.has(group)) {
        return {
          error: true,
          message: 'Price updates can only be saved for items on this receiving.',
        };
      }
    }

    if (blank(row.selling_price) && blank(row.mrp_price)) {
      return { error: true, message: 'Each pricing row must decide a selling price or MRP' };
    }

    const update = {};
    for (const field of ['selling_price', 'mrp_price']) {
      if (blank(row[field])) continue;
      if (typeof row[field] !== 'number' && typeof row[field] !== 'string') {
        return {
          error: true,
          message: `A pricing row carries an invalid ${field === 'mrp_price' ? 'MRP' : 'selling price'}.`,
        };
      }
      const v = Number(row[field]);
      if (!Number.isFinite(v) || v < 0) {
        return {
          error: true,
          message: `${item.name || 'Item'}: enter a valid non-negative ${field === 'mrp_price' ? 'MRP' : 'selling price'}.`,
        };
      }
      update[field] = Math.round(v * 100) / 100;
    }
    if (!Object.keys(update).length) continue;

    const violation = marginPricing.priceRuleViolation({ ...item, ...update });
    if (violation && violation.rule === 'exceeds_mrp') {
      return {
        error: true,
        rule: 'exceeds_mrp',
        message: `${item.name || 'Item'}: selling price ${violation.selling} is above the MRP ${violation.limit}. Lower the price or raise the MRP first.`,
      };
    }
    out.push({ item_id: itemKey, update, item_name: item.name || '' });
  }
  return { rows: out };
}

async function apply(rows, context = {}) {
  const ItemRepository = require('../repositories/item.repository');
  const repository = new ItemRepository();
  const results = [];
  for (const row of rows || []) {
    const r = await repository.applyReceivingPrice(row.item_id, row.update, context);
    results.push({
      item_id: row.item_id,
      item_name: row.item_name,
      status: r.status === true,
      changed: r.changed === true,
      applied: r.status === true && r.changed === true,
      held: r.held === true,
      message: r.message || '',
    });
  }
  return results;
}

module.exports = { validate, apply, cleanRows, MAX_ROWS };
