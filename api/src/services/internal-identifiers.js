'use strict';

/*
 * Internal catalogue identifiers.
 *
 * Candidate formatting is deliberately stateless and testable without a
 * database: random, non-sequential values in Posnic's internal numeric ranges.
 * Uniqueness is checked in the branch before use. No counter is reserved, so
 * two independent offline tills cannot coordinate before sync; write-time
 * checks and the duplicate health scan are the reconciliation mechanism.
 */

const { randomInt } = require('node:crypto');
const { ObjectId } = require('mongodb');
const itemBarcodes = require('../utils/item-barcodes');

const MAX_REQUESTS = 100;
const MAX_COLLISIONS = 25;
const KINDS = new Set(['barcode', 'sku']);

const objectId = (value) =>
  value instanceof ObjectId
    ? value
    : ObjectId.isValid(String(value))
      ? new ObjectId(String(value))
      : value;

function candidate(kind) {
  // Seven random digits after the fixed internal-use prefix. randomInt is
  // uniform; padding keeps every value exactly eight digits.
  const suffix = String(randomInt(0, 10000000)).padStart(7, '0');
  return `${kind === 'barcode' ? '2' : '9'}${suffix}`;
}

function normalizeSetting(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    enabled: input.enabled === true,
    generate_barcode: input.generate_barcode === true,
    generate_sku: input.generate_sku === true,
  };
}

async function skuConflict(collection, value, { branchId, licenseId } = {}) {
  return collection.findOne(
    {
      license: objectId(licenseId),
      itemid: value,
      del_status: { $nin: [1, '1', true] },
      $and: [itemBarcodes.branchScope(objectId(branchId))],
    },
    { projection: { _id: 1, name: 1, itemid: 1 } }
  );
}

async function generateValues({ collection, branchId, licenseId, requests, exclude } = {}) {
  if (!collection) throw new Error('The items collection is required');
  if (!branchId || !licenseId) throw new Error('Branch and license context required');
  if (!Array.isArray(requests) || requests.length > MAX_REQUESTS) {
    throw new Error(`Provide 0 to ${MAX_REQUESTS} identifier requests`);
  }

  const values = {};
  const errors = {};
  /* Values a caller already assigned in an earlier chunked call of the same
     batch. They are not in the database yet, so the collision query cannot
     see them; without this two chunks of one batch could hand out the same
     random value. Barcode and sku ranges never overlap (2/9 prefixes), so a
     bare-value exclusion set is safe across kinds. */
  const used = new Set();
  if (exclude) {
    for (const value of exclude) {
      used.add(`barcode:${String(value)}`);
      used.add(`sku:${String(value)}`);
    }
  }
  const rowKeyCounts = new Map();
  for (const request of requests) {
    const rowKey = String(request?.rowKey || request?.row_key || '').trim();
    if (rowKey) rowKeyCounts.set(rowKey, (rowKeyCounts.get(rowKey) || 0) + 1);
  }

  for (const [index, request] of requests.entries()) {
    const rowKey = String(request?.rowKey || request?.row_key || '').trim();
    const kind = String(request?.kind || '').trim();
    const key = rowKey || `row_${index + 1}`;
    if (!rowKey || !KINDS.has(kind)) {
      errors[key] = {
        code: 'invalid-request',
        message: 'Each identifier request needs a row key and kind barcode or sku.',
      };
      continue;
    }
    if (rowKeyCounts.get(rowKey) > 1) {
      // The documented result is keyed by rowKey and holds one kind. Generate
      // SKU and barcode in separate calls rather than letting one overwrite
      // the other here.
      errors[rowKey] = {
        code: 'invalid-request',
        message: 'A row key can appear only once in one identifier generation call.',
      };
      continue;
    }

    let found = null;
    let lastConflict = null;
    for (let attempt = 0; attempt < MAX_COLLISIONS && !found; attempt += 1) {
      const value = candidate(kind);
      if (used.has(`${kind}:${value}`)) continue;

      if (kind === 'barcode') {
        const clash = await itemBarcodes.findConflict(collection, [value], {
          branchId: objectId(branchId),
          licenseId: objectId(licenseId),
        });
        if (!clash) found = value;
        else lastConflict = clash;
      } else {
        const clash = await skuConflict(collection, value, {
          branchId: objectId(branchId),
          licenseId: objectId(licenseId),
        });
        if (!clash) found = value;
        else lastConflict = clash;
      }
    }

    if (!found) {
      errors[rowKey] = {
        code: 'collision-exhausted',
        message: `Could not find an unused internal ${kind} after ${MAX_COLLISIONS} attempts.`,
        conflict: lastConflict ? String(lastConflict.item?._id || lastConflict._id || '') : '',
      };
      continue;
    }

    used.add(`${kind}:${found}`);
    values[rowKey] = {
      kind,
      value: found,
      symbology: kind === 'barcode' ? 'CODE128' : null,
      generated: true,
      scope: 'branch',
    };
  }

  return { values, errors };
}

module.exports = {
  MAX_REQUESTS,
  MAX_COLLISIONS,
  candidate,
  normalizeSetting,
  skuConflict,
  generateValues,
};
