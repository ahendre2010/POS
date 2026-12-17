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
const { fail } = require('../utils/branch-access');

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

function blankBarcodePredicate() {
  return {
    $and: [
      { $or: [{ barcode_id: { $exists: false } }, { barcode_id: null }, { barcode_id: '' }] },
      { $or: [{ barcodes: { $exists: false } }, { barcodes: null }, { barcodes: { $size: 0 } }] },
    ],
  };
}

/*
 * Generate barcodes for existing items that have none. Items already
 * carrying a barcode are reported unchanged, never rewritten. The caller
 * supplies the exact item list; nothing scans or repairs automatically.
 */
async function generateMissingBarcodes(db, context, rawIds) {
  const ids = normalizeIds(rawIds);
  if (!ids.length) fail('Choose the items to generate barcodes for.', 400);
  if (ids.length > MAX_ITEMS) fail(`At most ${MAX_ITEMS} items can be repaired in one go.`, 400);
  const license = objectId(context.licenseId || context.license);
  const branch = objectId(context.branchId);
  const collection = db.collection('items');
  const results = [];
  let items = [];
  await itemBarcodes.withWriteLock(context, async () => {
    /* Read inside the same write ordering ordinary item saves use. The dry
       candidate list outside the lock is only a hint; the locked re-read is
       the row being decided on. */
    items = await loadItems(db, context, ids);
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
      const written = await collection.updateOne(
        {
          _id: item._id,
          license,
          $and: [itemBarcodes.branchScope(branch), blankBarcodePredicate()],
        },
        {
          $set: {
            barcode_id: value,
            'identifier_provenance.barcode': 'generated-internal',
            updated_date: new Date(),
            updated_by: context.userName || '',
          },
        }
      );
      if (!written.matchedCount) {
        const current = await collection.findOne(
          { _id: item._id },
          { projection: { barcode_id: 1, barcodes: 1 } }
        );
        results.push({
          item_id: String(item._id),
          barcode: current ? itemBarcodes.codes(current)[0] || '' : '',
          status: 'unchanged',
        });
        continue;
      }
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
    /* The dry-run/candidate scan happened before the lock. Re-read inside it
       and make the eventual write conditional on the same legacy SKU, so a
       concurrent operator edit or synchronized write always wins over repair. */
    const current = await collection
      .find(
        {
          _id: { $in: eligible.map((item) => item._id) },
          license,
          del_status: { $nin: [1, '1', true] },
          $and: [itemBarcodes.branchScope(branch)],
        },
        {
          projection: {
            name: 1,
            itemid: 1,
            barcode_id: 1,
            barcodes: 1,
            brand: 1,
          },
        }
      )
      .toArray();
    const lockedEligible = current.filter((item) => {
      if (isLegacyIntegerSku(item.itemid)) return true;
      return /^0[0-9]{2,}$/.test(String(item.itemid || '').trim()) && !!infer(item);
    });
    for (const item of lockedEligible.slice(0, MAX_ITEMS)) {
      let rendered;
      try {
        /* Legacy repair may use the leading type token because the operator
           reviews the inference before confirming. Ordinary creation does not
           use this heuristic. */
        const inferred = infer(item);
        rendered = await skuSchemes.generateSku(db, context, {
          itemType: inferred ? String(inferred._id) : '',
          attributes: { brand: item.brand || '' },
        });
      } catch (error) {
        results.push({
          item_id: String(item._id),
          name: item.name || '',
          status: 'failed',
          message: error.message,
        });
        continue;
      }
      const skuWrite = await collection.updateOne(
        {
          _id: item._id,
          license,
          itemid: item.itemid,
          $and: [itemBarcodes.branchScope(branch)],
        },
        {
          $set: {
            itemid: rendered.sku,
            'identifier_provenance.sku': 'generated-internal',
            updated_date: new Date(),
            updated_by: context.userName || '',
          },
        }
      );
      if (!skuWrite.matchedCount) {
        results.push({
          item_id: String(item._id),
          name: item.name || '',
          status: 'unchanged',
          sku: item.itemid,
          previous_sku: item.itemid,
        });
        continue;
      }
      let generatedBarcode = '';
      if (!itemBarcodes.codes(item).length) {
        const part = await internalIdentifiers.generateValues({
          collection,
          branchId: branch,
          licenseId: license,
          requests: [{ rowKey: String(item._id), kind: 'barcode' }],
          exclude: results.filter((r) => r.barcode).map((r) => r.barcode),
        });
        const value = part.values[String(item._id)] && part.values[String(item._id)].value;
        if (value) {
          const barcodeWrite = await collection.updateOne(
            {
              _id: item._id,
              license,
              $and: [itemBarcodes.branchScope(branch), blankBarcodePredicate()],
            },
            {
              $set: {
                barcode_id: value,
                'identifier_provenance.barcode': 'generated-internal',
                updated_date: new Date(),
                updated_by: context.userName || '',
              },
            }
          );
          if (barcodeWrite.matchedCount) generatedBarcode = value;
        }
      }
      results.push({
        item_id: String(item._id),
        name: item.name || '',
        status: 'relabeled',
        sku: rendered.sku,
        barcode: generatedBarcode,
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
