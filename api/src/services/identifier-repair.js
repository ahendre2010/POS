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
   exactly 8 digits with a 2 prefix. A long or lettered operator-typed code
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

function isGeneratedTypelessNumericSku(item) {
  const text = String(item && item.itemid == null ? '' : item.itemid).trim();
  const provenance = item && item.identifier_provenance;
  return /^0[0-9]{2,}$/.test(text) && provenance && provenance.sku === 'generated-internal';
}

function isReviewableNumericSku(item) {
  return isLegacyIntegerSku(item.itemid) || isGeneratedTypelessNumericSku(item);
}

function defaultRepairDecision() {
  return { relabel_sku: true, fill_barcode: true, sku_mode: 'generated', sku: '' };
}

function normalizeRepairDecisions(input) {
  if (input === undefined) return { usingDefaults: true, map: new Map() };
  if (!Array.isArray(input)) fail('Repair decisions must be an array.', 400);
  if (input.length > MAX_ITEMS) fail(`At most ${MAX_ITEMS} items can be repaired in one go.`, 400);
  const map = new Map();
  for (const row of input) {
    const id = objectId(row && row.item_id);
    if (!id) continue;
    const key = String(id);
    if (map.has(key)) continue;
    const sku = String(row.sku == null ? '' : row.sku).trim();
    if (sku.length > 120) fail('A replacement SKU must be 120 characters or fewer.', 400);
    map.set(key, {
      relabel_sku: row.relabel_sku !== false,
      fill_barcode: row.fill_barcode !== false,
      sku_mode: row.sku_mode === 'manual' ? 'manual' : 'generated',
      sku,
    });
  }
  return { usingDefaults: false, map };
}

/*
 * A read-only preview renderer. It shares scheme resolution, validation and
 * collision rules with generation but never seeds a scheme, never increments
 * a lane and never writes an item. Batch-local reserved values keep twenty
 * preview rows from all showing the same next sequence; confirmation still
 * allocates live values because another write may have landed meanwhile.
 */
async function createSkuPreviewer(db, context) {
  const skuSchemes = require('./sku-schemes');
  const license = objectId(context.licenseId || context.license);
  const branch = objectId(context.branchId);
  const wall = { license, branch_id: branch };
  const schemes = await db
    .collection(skuSchemes.COLLECTION)
    .find({ ...wall, del_status: { $nin: [1, '1', true] } })
    .toArray();
  const lanes = schemes.length
    ? await db
        .collection(skuSchemes.COUNTERS_COLLECTION)
        .find({ ...wall, scheme_id: { $in: schemes.map((scheme) => scheme._id) } })
        .toArray()
    : [];
  const laneNext = new Map(
    lanes.map((lane) => [String(lane.scheme_id), Number(lane.next_seq) || 1])
  );
  const nextByScheme = new Map();
  const batchSkus = new Set();
  const activeScheme = (scheme) => scheme && scheme.active !== false;
  const isDefaultScheme = (scheme) => !scheme.item_type && !scheme.subcategory_id;

  async function preview({ itemType, attributes } = {}) {
    const key = String(itemType || '');
    const resolved = await skuSchemes.resolveScheme(db, context, key, schemes);
    let scheme = resolved.scheme;
    if (!scheme) {
      const error = new Error('No active SKU scheme exists for this item type or branch.');
      error.code = 'no-scheme';
      throw error;
    }
    if (!skuSchemes.validateTemplate(scheme.template).ok) {
      const fallback = schemes.find(
        (row) =>
          isDefaultScheme(row) && activeScheme(row) && skuSchemes.validateTemplate(row.template).ok
      );
      if (fallback && String(fallback._id) !== String(scheme._id)) scheme = fallback;
      else {
        const error = new Error('The SKU scheme template for this item type is not usable.');
        error.code = 'scheme-invalid';
        throw error;
      }
    }
    const typeDoc = resolved.typeDoc;
    const typeCode =
      (typeDoc && typeDoc.code) || (scheme.item_type === key ? scheme.item_type_code : '') || '';
    const schemeKey = String(scheme._id);
    if (!nextByScheme.has(schemeKey)) {
      nextByScheme.set(schemeKey, laneNext.get(schemeKey) || Number(scheme.next_seq) || 1);
    }
    const collection = db.collection('items');
    for (let attempt = 0; attempt < MAX_ATTEMPT_PREVIEW; attempt += 1) {
      const seq = nextByScheme.get(schemeKey);
      const sku = skuSchemes.render(scheme.template, { typeCode, attributes, seq });
      /* A typeless row whose render is only another number is not a
         replacement. Refuse it before the batch-local lane moves, or every
         discarded typeless preview would inflate the expected value shown
         for a later typed row. */
      if (!typeCode && /^\d+$/.test(sku || '')) {
        const error = new Error(
          'No item type could be inferred. Enter a replacement SKU or leave this SKU unchanged.'
        );
        error.code = 'typeless-generated';
        throw error;
      }
      nextByScheme.set(schemeKey, seq + 1);
      if (!sku || batchSkus.has(sku)) continue;
      const clash = await internalIdentifiers.skuConflict(collection, sku, {
        branchId: branch,
        licenseId: license,
      });
      if (!clash) {
        batchSkus.add(sku);
        return { sku, scheme_id: schemeKey, template: scheme.template, sequence: seq };
      }
    }
    const error = new Error('Could not preview an unused SKU for this scheme.');
    error.code = 'collision-exhausted';
    throw error;
  }

  return { preview };
}

const MAX_ATTEMPT_PREVIEW = 25;

async function relabelLegacySkus(db, context, { confirm, decisions } = {}) {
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
      {
        projection: {
          name: 1,
          itemid: 1,
          barcode_id: 1,
          barcodes: 1,
          brand: 1,
          identifier_provenance: 1,
        },
      }
    )
    .limit(MAX_ITEMS + 1)
    .toArray();
  const typeRows = await db
    .collection('item_types')
    .find({ license, branch_id: branch, del_status: { $nin: [1, '1', true] } })
    .toArray();
  const infer = (item) => inferTypeFromName(item.name, typeRows);
  /* Bare unpadded integers are the legacy fallback. Zero-padded numerics are
     included only when provenance proves this software generated them; an
     operator-typed padded code remains outside repair exactly as a valid
     manufacturer-style code does. */
  const eligible = candidates.filter(isReviewableNumericSku).slice(0, MAX_ITEMS + 1);
  if (!confirm) {
    const previewer = await createSkuPreviewer(db, context);
    const preview = [];
    for (const item of eligible.slice(0, MAX_ITEMS)) {
      const inferred = infer(item);
      let expected = null;
      let previewError = '';
      try {
        expected = await previewer.preview({
          itemType: inferred ? String(inferred._id) : '',
          attributes: { brand: item.brand || '' },
        });
      } catch (error) {
        previewError = error.message;
      }
      preview.push({
        item_id: String(item._id),
        name: item.name || '',
        sku: item.itemid,
        inferred_type: (inferred || {}).name || '',
        typeless: !inferred,
        system_generated: isGeneratedTypelessNumericSku(item),
        has_barcode: itemBarcodes.codes(item).length > 0,
        expected_sku: expected ? expected.sku : '',
        preview_error: previewError,
      });
    }
    return {
      confirmed: false,
      eligible: eligible.length,
      truncated: eligible.length > MAX_ITEMS,
      preview,
    };
  }

  const skuSchemes = require('./sku-schemes');
  const normalized = normalizeRepairDecisions(decisions);
  const results = [];
  await itemBarcodes.withWriteLock(context, async () => {
    /* The dry-run/candidate scan happened before the lock. Re-read inside it
       and make the eventual write conditional on the same numeric SKU, so a
       concurrent operator edit or synchronized write always wins over repair. */
    const current = await collection
      .find(
        {
          _id: { $in: eligible.slice(0, MAX_ITEMS).map((item) => item._id) },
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
            identifier_provenance: 1,
          },
        }
      )
      .toArray();
    const lockedEligible = current.filter(isReviewableNumericSku);
    const batchSkuKeys = new Set();
    for (const item of lockedEligible.slice(0, MAX_ITEMS)) {
      const itemKey = String(item._id);
      const decision = normalized.usingDefaults
        ? defaultRepairDecision()
        : normalized.map.get(itemKey) || {
            relabel_sku: false,
            fill_barcode: false,
            sku_mode: 'generated',
            sku: '',
          };
      const base = {
        item_id: itemKey,
        name: item.name || '',
        previous_sku: item.itemid,
        sku: item.itemid,
        barcode: '',
      };
      if (!decision.relabel_sku && !decision.fill_barcode) {
        results.push({
          ...base,
          status: 'skipped',
          sku_action: 'skipped',
          barcode_status: 'skipped',
        });
        continue;
      }

      let skuChanged = false;
      const skuAction = decision.relabel_sku ? decision.sku_mode : 'skipped';
      let finalSku = item.itemid;
      let skuProvenance;
      if (decision.relabel_sku) {
        let replacement;
        if (decision.sku_mode === 'manual') {
          replacement = decision.sku;
          if (!replacement) {
            results.push({
              ...base,
              status: 'failed',
              sku_action: 'manual',
              barcode_status: 'skipped',
              message: 'Enter a replacement SKU or uncheck SKU relabeling.',
            });
            continue;
          }
          const batchKey = replacement.toLowerCase();
          if (batchSkuKeys.has(batchKey)) {
            results.push({
              ...base,
              status: 'failed',
              sku_action: 'manual',
              barcode_status: 'skipped',
              message: 'That replacement SKU is used twice in this repair batch.',
            });
            continue;
          }
          if (replacement !== item.itemid) {
            const clash = await internalIdentifiers.skuConflict(collection, replacement, {
              branchId: branch,
              licenseId: license,
            });
            if (clash) {
              results.push({
                ...base,
                status: 'failed',
                sku_action: 'manual',
                barcode_status: 'skipped',
                message: `That replacement SKU is already used by ${clash.name || 'another item'}.`,
              });
              continue;
            }
          }
          skuProvenance = 'operator';
        } else {
          try {
            /* Legacy repair may use the leading type token because the operator
               reviews the inference before confirming. Ordinary creation does not
               use this heuristic. */
            const inferred = infer(item);
            if (!inferred) {
              throw new Error(
                'No item type could be inferred. Enter a replacement SKU or leave this SKU unchanged.'
              );
            }
            const rendered = await skuSchemes.generateSku(db, context, {
              itemType: inferred ? String(inferred._id) : '',
              attributes: { brand: item.brand || '' },
            });
            replacement = rendered.sku;
            skuProvenance = 'generated-internal';
          } catch (error) {
            results.push({
              ...base,
              status: 'failed',
              sku_action: 'generated',
              barcode_status: 'skipped',
              message: error.message,
            });
            continue;
          }
        }

        if (replacement !== item.itemid) {
          const skuWrite = await collection.updateOne(
            {
              _id: item._id,
              license,
              itemid: item.itemid,
              $and: [itemBarcodes.branchScope(branch)],
            },
            {
              $set: {
                itemid: replacement,
                'identifier_provenance.sku': skuProvenance,
                updated_date: new Date(),
                updated_by: context.userName || '',
              },
            }
          );
          if (!skuWrite.matchedCount) {
            results.push({
              ...base,
              status: 'unchanged',
              sku_action: skuAction,
              barcode_status: 'skipped',
              message: 'The item changed before repair; the newer value was kept.',
            });
            continue;
          }
          skuChanged = true;
          finalSku = replacement;
          batchSkuKeys.add(replacement.toLowerCase());
        }
      }

      let generatedBarcode = '';
      let barcodeStatus = 'skipped';
      if (decision.fill_barcode) {
        if (itemBarcodes.codes(item).length) {
          barcodeStatus = 'unchanged';
        } else {
          const part = await internalIdentifiers.generateValues({
            collection,
            branchId: branch,
            licenseId: license,
            requests: [{ rowKey: itemKey, kind: 'barcode' }],
            exclude: results.filter((r) => r.barcode).map((r) => r.barcode),
          });
          const value = part.values[itemKey] && part.values[itemKey].value;
          if (!value) {
            barcodeStatus = 'failed';
          } else {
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
            if (barcodeWrite.matchedCount) {
              generatedBarcode = value;
              barcodeStatus = 'generated';
            } else {
              barcodeStatus = 'unchanged';
            }
          }
        }
      }

      const status = skuChanged
        ? 'relabeled'
        : generatedBarcode
          ? 'repaired'
          : barcodeStatus === 'failed'
            ? 'failed'
            : decision.relabel_sku || decision.fill_barcode
              ? 'unchanged'
              : 'skipped';
      results.push({
        ...base,
        status,
        sku: finalSku,
        sku_action: skuAction,
        barcode: generatedBarcode,
        barcode_status: barcodeStatus,
        ...(barcodeStatus === 'failed' ? { message: 'Barcode generation failed.' } : {}),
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
