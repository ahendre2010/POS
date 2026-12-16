'use strict';

/*
 * Repair generation for items that already exist.
 *
 * Item creation now generates identifiers at write time, but two populations never got
 * them: items written before generation existed (legacy integer fallback
 * SKUs, blank barcodes) and items whose operator simply never asked. This
 * service is the operator-invoked repair path for both - never automatic,
 * because rewriting a SKU already printed on a shelf tag is a decision a
 * person owns. It composes the same generation primitives item creation uses, in
 * the same write lock, with the same branch-scoped uniqueness proofs.
 */

const { ObjectId } = require('mongodb');
const itemBarcodes = require('../utils/item-barcodes');
const internalIdentifiers = require('./internal-identifiers');

const MAX_ITEMS = 200;

const objectId = (value) =>
  value instanceof ObjectId
    ? value
    : ObjectId.isValid(String(value))
      ? new ObjectId(String(value))
      : null;

/* A legacy fallback SKU is a short bare integer: the repository's historic
   branch-unique numeric itemid, a plain unpadded counter value like "3" or
   "27". Scheme-rendered SKUs carry letters and dashes, and even the
   degenerate typeless render is zero-PADDED ("001") where the fallback
   never is - so padding is the tell that keeps a second relabel run from
   churning values the first one minted. Internal generated numerics are
   exactly 8 digits with a 9 prefix. A long or lettered operator-typed code
   is never touched. */
function isLegacyIntegerSku(value) {
  const text = String(value == null ? '' : value).trim();
  if (!/^[0-9]{1,7}$/.test(text)) return false;
  if (/^0[0-9]{2,}$/.test(text)) return false; // zero-padded: a sequence render, not the fallback
  return true;
}

async function loadItems(db, context, ids) {
  const license = objectId(context.licenseId || context.license);
  const branch = objectId(context.branchId);
  return db
    .collection('items')
    .find({
      _id: { $in: ids },
      license,
      del_status: { $nin: [1, '1', true] },
      $and: [itemBarcodes.branchScope(branch)],
    })
    .toArray();
}

function normalizeIds(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map(objectId).filter(Boolean).map(String))]
    .slice(0, MAX_ITEMS + 1)
    .map((id) => new ObjectId(id));
}

/*
 * Generate barcodes for existing items that have none. Items already
 * carrying a barcode are reported unchanged, never rewritten. The caller
 * supplies the exact item list; nothing scans or repairs automatically.
 */
async function generateMissingBarcodes(db, context, rawIds) {
  const ids = normalizeIds(rawIds);
  if (!ids.length) return { error: 'Choose the items to generate barcodes for.', code: 'no-items' };
  if (ids.length > MAX_ITEMS) {
    return { error: `At most ${MAX_ITEMS} items can be repaired in one go.`, code: 'too-many' };
  }
  const collection = db.collection('items');
  const items = await loadItems(db, context, ids);
  const results = [];
  await itemBarcodes.withWriteLock(context, async () => {
    for (const item of items) {
      if (itemBarcodes.codes(item).length) {
        results.push({
          item_id: String(item._id),
          barcode: item.barcode_id || itemBarcodes.codes(item)[0],
          status: 'unchanged',
        });
        continue;
      }
      const part = await internalIdentifiers.generateValues({
        collection,
        branchId: objectId(context.branchId),
        licenseId: objectId(context.licenseId || context.license),
        requests: [{ rowKey: String(item._id), kind: 'barcode' }],
        exclude: results.filter((r) => r.status === 'generated').map((r) => r.barcode),
      });
      const value = part.values[String(item._id)] && part.values[String(item._id)].value;
      if (!value) {
        results.push({
          item_id: String(item._id),
          barcode: '',
          status: 'failed',
          message:
            (part.errors[String(item._id)] && part.errors[String(item._id)].message) ||
            'Generation failed.',
        });
        continue;
      }
      await collection.updateOne(
        { _id: item._id },
        { $set: { barcode_id: value, updated_date: new Date() } }
      );
      results.push({ item_id: String(item._id), barcode: value, status: 'generated' });
    }
  });
  const found = new Set(items.map((item) => String(item._id)));
  for (const id of ids) {
    if (!found.has(String(id)))
      results.push({
        item_id: String(id),
        barcode: '',
        status: 'failed',
        message: 'That item was not found in this branch.',
      });
  }
  return { results };
}

/*
 * Operator opt-in relabeling of legacy integer fallback SKUs. Only items
 * whose SKU is unambiguously the historic numeric fallback qualify, and
 * only when the caller explicitly confirms: a printed shelf tag does not
 * rewrite itself, so the person choosing this sees exactly what will
 * change first (dry-run) and then confirms. Barcodes are filled where
 * missing in the same pass - an item being relabeled is an item being
 * prepared for labels anyway.
 */
/*
 * Legacy rows carry no structured item type - but their names almost
 * always start with it, because the operator typed "Bra White 32-C" off a
 * physical piece. Prefix-matching against the branch's seeded item types
 * recovers exactly that leading token: longest match wins, a word
 * boundary must follow so "Brassiere" never matches "Bra", and anything
 * unmatched simply renders without a type fragment as before. This is
 * inference shown in the review, never silent restructuring: colour and
 * size stay untouchable because their tokens are not reliably separable.
 */
function inferTypeFromName(name, typeRows) {
  const text = String(name || '')
    .trim()
    .toLowerCase();
  if (!text) return null;
  let best = null;
  for (const type of typeRows || []) {
    const typeName = String((type && type.name) || '')
      .trim()
      .toLowerCase();
    if (!typeName) continue;
    const boundary = text.charAt(typeName.length);
    if (
      (text === typeName || (text.startsWith(typeName) && /[\s\-/]/.test(boundary))) &&
      (!best || typeName.length > String(best.name).trim().length)
    ) {
      best = type;
    }
  }
  return best;
}

async function relabelLegacySkus(db, context, { confirm } = {}) {
  const license = objectId(context.licenseId || context.license);
  const branch = objectId(context.branchId);
  const collection = db.collection('items');
  const candidates = await collection
    .find(
      {
        license,
        del_status: { $nin: [1, '1', true] },
        $and: [itemBarcodes.branchScope(branch)],
        itemid: { $regex: '^[0-9]{1,7}$' },
      },
      { projection: { name: 1, itemid: 1, barcode_id: 1, barcodes: 1, brand: 1 } }
    )
    .limit(MAX_ITEMS + 1)
    .toArray();
  const typeRows = await db.collection('item_types').find({ license, branch_id: branch }).toArray();
  const infer = (item) => inferTypeFromName(item.name, typeRows);
  /* Zero-padded pure numerics ("004") are normally the tell of a sequence
     render already repaired, and re-running must never churn them. One
     exception: a first pass ran before type inference existed and minted a
     digits-only SKU on an item whose name plainly carries its type - that
     render carries no information the operator can read, and the inferred
     render differs in kind ("BRA-007"), so exactly those qualify again. */
  const eligible = candidates.filter((item) => {
    if (isLegacyIntegerSku(item.itemid)) return true;
    return /^0[0-9]{2,}$/.test(String(item.itemid || '').trim()) && !!infer(item);
  });
  if (!confirm) {
    return {
      confirmed: false,
      eligible: eligible.length,
      truncated: eligible.length > MAX_ITEMS,
      preview: eligible.slice(0, 25).map((item) => ({
        item_id: String(item._id),
        name: item.name || '',
        sku: item.itemid,
        inferred_type: (infer(item) || {}).name || '',
      })),
    };
  }
  const skuSchemes = require('./sku-schemes');
  const results = [];
  await itemBarcodes.withWriteLock(context, async () => {
    for (const item of eligible.slice(0, MAX_ITEMS)) {
      const update = { updated_date: new Date() };
      try {
        /* The type inference above recovers what the operator always knew
           from the item's own name; brand survives on item rows
           and feeds the {brand} fragment. Whatever cannot be recovered
           simply does not render - the padded sequence still guarantees
           the uniqueness the fallback integer never honestly had. */
        const inferred = infer(item);
        const rendered = await skuSchemes.generateSku(db, context, {
          itemType: inferred ? String(inferred._id) : '',
          attributes: { brand: item.brand || '' },
        });
        update.itemid = rendered.sku;
      } catch (error) {
        results.push({
          item_id: String(item._id),
          name: item.name || '',
          status: 'failed',
          message: error.message,
        });
        continue;
      }
      if (!itemBarcodes.codes(item).length) {
        const part = await internalIdentifiers.generateValues({
          collection,
          branchId: branch,
          licenseId: license,
          requests: [{ rowKey: String(item._id), kind: 'barcode' }],
          exclude: results.filter((r) => r.barcode).map((r) => r.barcode),
        });
        const value = part.values[String(item._id)] && part.values[String(item._id)].value;
        if (value) update.barcode_id = value;
      }
      await collection.updateOne({ _id: item._id }, { $set: update });
      results.push({
        item_id: String(item._id),
        name: item.name || '',
        status: 'relabeled',
        sku: update.itemid,
        barcode: update.barcode_id || '',
        previous_sku: item.itemid,
      });
    }
  });
  return { confirmed: true, eligible: eligible.length, results };
}

module.exports = {
  generateMissingBarcodes,
  relabelLegacySkus,
  isLegacyIntegerSku,
  inferTypeFromName,
  MAX_ITEMS,
};
