'use strict';

/* Operator-invoked repair for existing item identifiers; never automatic. */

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

/* Legacy fallback SKUs are unpadded integers; padded generated numerics are handled separately by provenance. */
function isLegacyIntegerSku(value) {
  const text = String(value == null ? '' : value).trim();
  if (!/^[0-9]{1,7}$/.test(text)) return false;
  if (/^0[0-9]{2,}$/.test(text)) return false; // zero-padded: a sequence render, not the fallback
  return true;
}

function blankBarcodePredicate() {
  return {
    $and: [
      { $or: [{ barcode_id: { $exists: false } }, { barcode_id: null }, { barcode_id: '' }] },
      { $or: [{ barcodes: { $exists: false } }, { barcodes: null }, { barcodes: { $size: 0 } }] },
    ],
  };
}

function normalizeIds(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map(objectId).filter(Boolean).map(String))]
    .slice(0, MAX_ITEMS + 1)
    .map((id) => new ObjectId(id));
}

/* Explicit operator-invoked barcode repair for items that have none. */
async function generateMissingBarcodes(db, context, rawIds) {
  const ids = normalizeIds(rawIds);
  if (!ids.length) return { error: 'Choose the items to generate barcodes for.', code: 'no-items' };
  if (ids.length > MAX_ITEMS) {
    return { error: `At most ${MAX_ITEMS} items can be repaired in one go.`, code: 'too-many' };
  }
  const license = objectId(context.licenseId || context.license);
  const branch = objectId(context.branchId);
  const branchRow = await db
    .collection('branches')
    .findOne({ _id: branch, license }, { projection: { inventory_internal_identifiers: 1 } });
  const setting = internalIdentifiers.normalizeSetting(
    branchRow && branchRow.inventory_internal_identifiers
  );
  if (!setting.enabled || !setting.generate_barcode) {
    return {
      error: 'Internal barcode generation is not enabled for this branch.',
      code: 'generation-disabled',
    };
  }
  const collection = db.collection('items');
  const items = await collection
    .find({
      _id: { $in: ids },
      license,
      del_status: { $nin: [1, '1', true] },
      $and: [itemBarcodes.branchScope(branch)],
    })
    .toArray();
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
        branchId: branch,
        licenseId: license,
        requests: [{ rowKey: String(item._id), kind: 'barcode' }],
        exclude: results.filter((r) => r.barcode).map((r) => r.barcode),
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
          del_status: { $nin: [1, '1', true] },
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
      results.push({
        item_id: String(item._id),
        barcode: written.matchedCount ? value : '',
        status: written.matchedCount ? 'generated' : 'unchanged',
      });
    }
  });
  const found = new Set(items.map((item) => String(item._id)));
  for (const id of ids) {
    if (!found.has(String(id))) {
      results.push({
        item_id: String(id),
        barcode: '',
        status: 'failed',
        message: 'That item was not found in this branch.',
      });
    }
  }
  return { results };
}

/*
 * Reviewed repair may infer only a leading item-type token. Ordinary creation
 * never uses this heuristic; unmatched rows stay typeless.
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

/* Preview shares rendering rules without seeding schemes, consuming lanes, or writing items. */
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
      // Refuse typeless generation before the batch-local preview lane moves.
      if (!typeCode) {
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
  const normalized = normalizeRepairDecisions(decisions);
  const candidates = await collection
    .find(
      {
        license,
        del_status: { $nin: [1, '1', true] },
        $and: [itemBarcodes.branchScope(branch)],
        $or: [
          { itemid: { $regex: '^([1-9][0-9]{0,6}|0[0-9]?)$' } },
          {
            itemid: { $regex: '^0[0-9]{2,7}$' },
            'identifier_provenance.sku': 'generated-internal',
          },
        ],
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
    .sort({ _id: 1 })
    .limit(MAX_ITEMS + 1)
    .toArray();
  const typeRows = await db
    .collection('item_types')
    .find({ license, branch_id: branch, del_status: { $nin: [1, '1', true] } })
    .toArray();
  const infer = (item) => inferTypeFromName(item.name, typeRows);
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
  const results = [];
  await itemBarcodes.withWriteLock(context, async () => {
    /* Conditional writes let a concurrent operator or synchronized value win. */
    const reviewIds = new Set(eligible.slice(0, MAX_ITEMS).map((item) => String(item._id)));
    for (const key of normalized.map.keys()) reviewIds.add(key);
    const current = await collection
      .find(
        {
          _id: { $in: [...reviewIds].map((id) => new ObjectId(id)) },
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
    const lockedEligible = current;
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
      if (!isReviewableNumericSku(item)) {
        results.push({
          ...base,
          status: 'unchanged',
          sku_action: 'skipped',
          barcode_status: 'skipped',
          message: 'The item changed before repair; the newer value was kept.',
        });
        continue;
      }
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
              del_status: { $nin: [1, '1', true] },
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
                del_status: { $nin: [1, '1', true] },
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
