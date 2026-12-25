'use strict';

/*
 * Reviewed catalogue intake batches.
 *
 * This service owns the batch contract used by purchase onboarding. It does
 * not invent a second item-write path: after batch validation it composes the
 * existing item repository write, inside the same barcode write lock, with
 * opening-stock logging explicitly suppressed. Stock belongs to receiving.
 */

const crypto = require('crypto');
const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');
const ItemRepository = require('../repositories/item.repository');
const itemBarcodes = require('../utils/item-barcodes');
const internalIdentifiers = require('./internal-identifiers');
const { verifySkuGeneration } = require('../utils/sku-generation-token');
const intakeReferences = require('./intake-references');

const MAX_ROWS = 500;
const BATCH_ID = /^[A-Za-z0-9_-]{8,100}$/;
const TAX_TYPES = new Set(['inclusive', 'exclusive']);

const asObjectId = (value) =>
  value instanceof ObjectId
    ? value
    : ObjectId.isValid(String(value))
      ? new ObjectId(String(value))
      : value;
const text = (value) => String(value ?? '').trim();
const err = (field, message) => ({ field, message });
const rowError = (rowKey, message) => ({
  row_key: rowKey,
  status: 'rejected',
  item_id: '',
  itemid: '',
  barcode_id: '',
  errors: Array.isArray(message) ? message : [message],
  warnings: [],
});

function scope(branchId, licenseId) {
  return {
    license: asObjectId(licenseId),
    $and: [itemBarcodes.branchScope(asObjectId(branchId))],
  };
}

/* Reference resolution is shared with purchase intake so the preview can
   never approve a reference this service then refuses. Suppliers follow the
   account sharing setting; other references stay branch-scoped. */
const resolveReference = intakeReferences.resolveReference;

function inputBrand(input) {
  if (input && input.brand !== undefined) return input.brand;
  const attrs = input && input.attributes;
  return attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? attrs.brand : '';
}

function stableValue(value) {
  if (value instanceof ObjectId) return String(value);
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, stableValue(value[key])])
    );
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return value == null ? null : value;
}

/* Fingerprint the reviewed input before server generation fills blanks: an
   exact retry matches, while editing an already written row cannot be
   silently discarded behind the batch/row idempotency key. */
function rowFingerprint(input, row) {
  const attributes =
    input && typeof input.attributes === 'object' && !Array.isArray(input.attributes)
      ? input.attributes
      : {};
  const inputSelling = cleanNumber(input && input.selling_price);
  const inputCost =
    !input || input.cost_price === undefined || input.cost_price === null || input.cost_price === ''
      ? 0
      : cleanNumber(input.cost_price);
  const inputMrp =
    !input || input.mrp_price === undefined || input.mrp_price === null || input.mrp_price === ''
      ? inputSelling
      : cleanNumber(input.mrp_price);
  const generateInput = input && typeof input.generate === 'object' ? input.generate : {};
  const snapshot = {
    name: row ? row.name : text(input && input.name),
    sku: row ? row.sku : text(input && (input.sku || input.itemid)),
    sku_generation_receipt: text(input && input.sku_generation_receipt),
    barcode: row
      ? row.barcode
      : itemBarcodes.normalize(input && (input.barcode || input.barcode_id)),
    alternate_barcodes: row ? row.alternateBarcodes : [],
    selling_price: row ? row.sellingPrice : inputSelling,
    cost_price: row ? row.costPrice : inputCost,
    mrp_price: row ? row.mrpPrice : inputMrp,
    tax_type: row ? row.taxType : text(input && input.tax_type).toLowerCase() || 'exclusive',
    item_type: text(input && input.item_type),
    attributes: stableValue(attributes),
    category: text(input && input.category),
    unit: text(input && input.unit),
    tax: text(input && input.tax),
    supplier: text(input && input.supplier),
    brand: text(inputBrand(input)),
    generate: {
      sku: !!(row ? row.wantsSku : generateInput.sku === true || generateInput.sku === 'true'),
      barcode: !!(row
        ? row.wantsBarcode
        : generateInput.barcode === true || generateInput.barcode === 'true'),
    },
  };
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(stableValue(snapshot)))
    .digest('hex');
}

function cleanNumber(value) {
  if (value === '' || value === null || value === undefined) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function response(batchId, status, rows) {
  return { batch_id: batchId, status, rows };
}

function browserGeneratedSku(input, sku, context) {
  return verifySkuGeneration(input && input.sku_generation_receipt, {
    licenseId: context.licenseId,
    branchId: context.branchId,
    sku,
  });
}

async function loadSetting(db, context) {
  // The branch document is the synchronized authority for this policy. The
  // grouped branch_preferences rows are installation-local during the settings
  // migration and must not shadow it on one till.
  const branch = await db.collection('branches').findOne(
    {
      _id: asObjectId(context.branchId),
      license: asObjectId(context.licenseId),
    },
    { projection: { inventory_internal_identifiers: 1 } }
  );
  if (!branch) return { error: 'Could not read inventory identifier settings.' };
  return {
    setting: internalIdentifiers.normalizeSetting(branch.inventory_internal_identifiers),
  };
}

async function createBatch(rows, context = {}, options = {}) {
  const batchId = text(options.batchId || options.batch_id);
  if (!BATCH_ID.test(batchId)) {
    return response(batchId, 'rejected', [
      rowError('', [err('batch_id', 'Batch id must be 8-100 URL-safe characters.')]),
    ]);
  }
  if (!Array.isArray(rows) || !rows.length) {
    return response(batchId, 'rejected', [
      rowError('', [err('rows', 'Add at least one item row.')]),
    ]);
  }
  if (rows.length > MAX_ROWS) {
    return response(batchId, 'rejected', [
      rowError('', [err('rows', `At most ${MAX_ROWS} rows can be committed in one batch.`)]),
    ]);
  }
  if (!context.branchId || !context.licenseId) {
    return response(batchId, 'rejected', [
      rowError('', [err('branch', 'Branch and license context required.')]),
    ]);
  }

  try {
    const db = await BaseModel.getDb();
    const collection = db.collection('items');
    const scoped = scope(context.branchId, context.licenseId);
    const { setting, error: settingError } = await loadSetting(db, context);
    if (settingError) {
      return response(batchId, 'rejected', [rowError('', [err('settings', settingError)])]);
    }

    const normalized = [];
    const rowKeys = new Set();
    for (const [index, raw] of rows.entries()) {
      const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const rowKey = text(input.row_key || input.rowKey);
      const errors = [];
      if (!rowKey || rowKey.length > 80) {
        errors.push(err('row_key', 'Row key must be 1-80 characters.'));
      } else if (rowKeys.has(rowKey)) {
        errors.push(
          err('row_key', `Row key "${itemBarcodes.display(rowKey)}" is repeated in this batch.`)
        );
      }
      rowKeys.add(rowKey);

      const name = text(input.name);
      if (input.name !== undefined && input.name !== null && typeof input.name !== 'string') {
        errors.push(err('name', 'Product name must be text.'));
      } else if (!name) errors.push(err('name', 'Enter a product name.'));
      else if (name.length > 200) errors.push(err('name', 'Product name is too long.'));

      const sellingPrice = cleanNumber(input.selling_price);
      if (!Number.isFinite(sellingPrice) || sellingPrice < 0) {
        errors.push(err('selling_price', 'Enter a selling price of zero or more.'));
      }
      /* Blank (including JSON null) means absent; reading null through
         Number() produced NaN and rejected rows the review had approved. */
      const costPrice =
        input.cost_price === undefined || input.cost_price === null || input.cost_price === ''
          ? 0
          : cleanNumber(input.cost_price);
      if (!Number.isFinite(costPrice) || costPrice < 0) {
        errors.push(err('cost_price', 'Enter a cost price of zero or more.'));
      }
      const mrpPrice =
        input.mrp_price === undefined || input.mrp_price === null || input.mrp_price === ''
          ? sellingPrice
          : cleanNumber(input.mrp_price);
      if (!Number.isFinite(mrpPrice) || mrpPrice < 0) {
        errors.push(err('mrp_price', 'MRP must be zero or more.'));
      }

      const sku = text(input.sku || input.itemid);
      const barcode = itemBarcodes.normalize(input.barcode || input.barcode_id);
      const alternateInput =
        input.alternate_barcodes !== undefined ? input.alternate_barcodes : input.barcodes;
      if (alternateInput !== undefined && !Array.isArray(alternateInput)) {
        errors.push(err('alternate_barcodes', 'Alternate barcodes must be a list.'));
      }
      const alternates = Array.isArray(alternateInput) ? alternateInput : [];
      const alternateBarcodes = [
        ...new Set(
          alternates.map(itemBarcodes.normalize).filter((code) => code && code !== barcode)
        ),
      ];
      for (const code of [barcode, ...alternateBarcodes].filter(Boolean)) {
        if (code.length > 64) errors.push(err('barcode', 'A barcode cannot exceed 64 characters.'));
      }

      if (
        input.generate !== undefined &&
        (!input.generate || typeof input.generate !== 'object' || Array.isArray(input.generate))
      ) {
        errors.push(err('generate', 'Generation choices must be an object.'));
      }
      const generate =
        input.generate && typeof input.generate === 'object' && !Array.isArray(input.generate)
          ? input.generate
          : {};
      const wantsSku = !sku && (generate.sku === true || generate.sku === 'true');
      const wantsBarcode = !barcode && (generate.barcode === true || generate.barcode === 'true');
      const generationAllowed = options.allowGeneration !== false;
      if (wantsSku && (!generationAllowed || !setting.enabled || !setting.generate_sku)) {
        errors.push(err('generate.sku', 'Internal SKU generation is not enabled for this shop.'));
      }
      if (wantsBarcode && (!generationAllowed || !setting.enabled || !setting.generate_barcode)) {
        errors.push(
          err('generate.barcode', 'Internal barcode generation is not enabled for this shop.')
        );
      }
      /* Blank SKU stays valid for item-form compatibility; the repository
         assigns its branch-unique numeric itemid unless generation applies. */

      const taxType = text(input.tax_type).toLowerCase() || 'exclusive';
      if (!TAX_TYPES.has(taxType)) {
        errors.push(err('tax_type', 'Use inclusive or exclusive tax pricing.'));
      }

      normalized.push({
        index,
        rowKey,
        input,
        name,
        sku,
        barcode,
        alternateBarcodes,
        sellingPrice,
        costPrice,
        mrpPrice,
        taxType,
        wantsSku,
        wantsBarcode,
        browserGeneratedSku: browserGeneratedSku(input, sku, context),
        errors,
        warnings: [],
      });
      normalized[normalized.length - 1].fingerprint = rowFingerprint(
        input,
        normalized[normalized.length - 1]
      );
    }

    return await itemBarcodes.withWriteLock(context, async () => {
      // Idempotency rows are read inside the lock: a retry can never race the
      // first commit and create a second copy of the same reviewed row.
      const keys = normalized.map((row) => row.rowKey).filter(Boolean);
      const existingRows = keys.length
        ? await collection
            .find(
              {
                ...scoped,
                intake_batch_id: batchId,
                intake_row_key: { $in: keys },
                del_status: { $nin: [1, '1', true] },
              },
              {
                projection: {
                  _id: 1,
                  itemid: 1,
                  barcode_id: 1,
                  barcodes: 1,
                  intake_row_key: 1,
                  intake_row_fingerprint: 1,
                },
              }
            )
            .toArray()
        : [];
      const existingByKey = new Map(
        existingRows.map((item) => [String(item.intake_row_key), item])
      );

      // Resolve references inside the write section. A reference that cannot
      // be resolved is ordinary invalid input and writes nothing. Existing
      // idempotency rows are not written again, so a later reference edit or
      // deletion cannot make their safe retry fail.
      const collections = {
        category: db.collection('categories'),
        unit: db.collection('unit'),
        tax: db.collection('grouptax'),
        supplier: db.collection('suppliers'),
      };
      for (const row of normalized) {
        if (row.errors.length || existingByKey.has(row.rowKey)) continue;
        const specs = ['category', 'unit', 'tax', 'supplier'].map((field) => [
          field,
          row.input[field],
          intakeReferences.REFERENCE_SPECS[field].nameFields,
        ]);
        row.references = {};
        for (const [field, value, names] of specs) {
          // Blank references are valid; only a supplied value that cannot
          // be resolved blocks the batch.
          if (!text(value)) continue;
          const resolved = await resolveReference(collections[field], value, {
            branchId: context.branchId,
            licenseId: context.licenseId,
            nameFields: names,
            entity: field === 'supplier' ? 'suppliers' : field,
          });
          if (resolved?.ambiguous) {
            row.errors.push(
              err(
                field,
                `More than one active ${field} is named "${itemBarcodes.display(text(value))}".`
              )
            );
          } else if (!resolved?.document) {
            row.errors.push(
              err(
                field,
                `No active ${field} named "${itemBarcodes.display(text(value))}" exists in this branch.`
              )
            );
          } else {
            row.references[field] = resolved.document;
          }
        }
      }

      const generationRequests = { sku: [], barcode: [] };
      for (const row of normalized) {
        if (row.errors.length || existingByKey.has(row.rowKey)) continue;
        if (row.wantsSku) generationRequests.sku.push({ rowKey: row.rowKey, kind: 'sku' });
        if (row.wantsBarcode)
          generationRequests.barcode.push({ rowKey: row.rowKey, kind: 'barcode' });
      }
      // Values are keyed by rowKey, so SKU and barcode generate in separate
      // calls - one row can need both without overwriting.
      const generated = { sku: { values: {}, errors: {} }, barcode: { values: {}, errors: {} } };

      /* SKUs are scheme-rendered first - the branch's configured template is
         what printed tags use. The write lock is re-entrant so per-row
         allocation composes safely; batch-duplicate rejection below covers
         collisions within this batch. Rows fall back to the stateless
         numeric range only when no scheme can render. */
      const skuRows = generationRequests.sku;
      generationRequests.sku = [];
      if (skuRows.length) {
        const skuSchemes = require('./sku-schemes');
        for (const request of skuRows) {
          const row = normalized.find((candidate) => candidate.rowKey === request.rowKey);
          try {
            const rendered = await skuSchemes.generateSku(db, context, {
              itemType: row && row.input ? row.input.item_type : '',
              attributes: row && row.input ? row.input.attributes : {},
            });
            generated.sku.values[request.rowKey] = {
              kind: 'sku',
              value: rendered.sku,
              symbology: null,
              generated: true,
              scope: 'branch',
              scheme: rendered.scheme_id,
            };
            for (const warning of rendered.warnings || []) {
              if (row && !row.warnings.includes(warning)) row.warnings.push(warning);
            }
          } catch (schemeError) {
            generationRequests.sku.push(request);
          }
        }
      }

      for (const kind of ['sku', 'barcode']) {
        if (!generationRequests[kind].length) continue;
        /* generateValues caps at 100 requests per call while a batch allows
           500 rows; values already handed out are carried as exclusions so
           two chunks cannot mint the same value. */
        const assigned = [];
        for (let start = 0; start < generationRequests[kind].length; start += 100) {
          const chunk = generationRequests[kind].slice(start, start + 100);
          const part = await internalIdentifiers.generateValues({
            collection,
            branchId: asObjectId(context.branchId),
            licenseId: asObjectId(context.licenseId),
            requests: chunk,
            exclude: assigned,
          });
          Object.assign(generated[kind].values, part.values);
          Object.assign(generated[kind].errors, part.errors);
          for (const key of Object.keys(part.values)) assigned.push(part.values[key].value);
        }
      }

      for (const row of normalized) {
        for (const kind of ['sku', 'barcode']) {
          if (generated[kind].errors[row.rowKey]) {
            row.errors.push(err(`generate.${kind}`, generated[kind].errors[row.rowKey].message));
          }
          if (generated[kind].values[row.rowKey]?.value) {
            if (kind === 'sku') row.sku = generated[kind].values[row.rowKey].value;
            else row.barcode = generated[kind].values[row.rowKey].value;
          }
        }
      }

      const barcodeOwners = new Map();
      const skuOwners = new Map();
      const exactOwners = new Map();
      for (const row of normalized) {
        if (row.errors.length) continue;
        const existing = existingByKey.get(row.rowKey) || null;
        const allCodes = itemBarcodes.codes({
          barcode_id: row.barcode,
          barcodes: row.alternateBarcodes,
        });
        for (const code of allCodes) {
          if (barcodeOwners.has(code)) {
            row.errors.push(
              err('barcode', `Barcode "${itemBarcodes.display(code)}" is repeated in this batch.`)
            );
          } else {
            barcodeOwners.set(code, row.rowKey);
          }
        }
        if (row.sku) {
          const key = row.sku;
          if (skuOwners.has(key))
            row.errors.push(
              err('sku', `SKU "${itemBarcodes.display(key)}" is repeated in this batch.`)
            );
          else skuOwners.set(key, row.rowKey);
        }

        // The repository refuses an exact catalog duplicate; detect it during
        // validation too so it cannot surface mid-write as a partial failure.
        const exactKey = JSON.stringify([
          row.name,
          row.barcode,
          row.mrpPrice,
          row.costPrice,
          row.sellingPrice,
        ]);
        if (exactOwners.has(exactKey)) {
          row.errors.push(err('name', 'This item details already exist in this batch.'));
        } else {
          exactOwners.set(exactKey, row.rowKey);
        }
        if (
          existing &&
          existing.intake_row_fingerprint &&
          existing.intake_row_fingerprint !== row.fingerprint
        ) {
          row.errors.push(
            err(
              'write',
              'This row was already written with different reviewed content. Completed intake rows cannot be edited in place.'
            )
          );
        }
        if (row.errors.length) continue;

        // Existing idempotency rows are not written again, so later catalog
        // corruption cannot fail their safe retry; conflict checks are for
        // rows that still need a write.
        if (!existing && allCodes.length) {
          const clash = await itemBarcodes.findConflict(collection, allCodes, {
            branchId: asObjectId(context.branchId),
            licenseId: asObjectId(context.licenseId),
            selfId: null,
          });
          if (clash) row.errors.push(err('barcode', clash.message));
        }
        if (!existing && row.sku) {
          const skuClash = await collection.findOne(
            {
              license: asObjectId(context.licenseId),
              itemid: row.sku,
              del_status: { $nin: [1, '1', true] },
              $and: [itemBarcodes.branchScope(asObjectId(context.branchId))],
            },
            { projection: { _id: 1, name: 1 } }
          );
          if (skuClash) {
            row.errors.push(
              err(
                'sku',
                `SKU "${itemBarcodes.display(row.sku)}" is already used by item "${itemBarcodes.display(skuClash.name || skuClash._id)}".`
              )
            );
          }
        }
        if (row.errors.length) continue;

        if (!existing) {
          const exactClash = await collection.findOne(
            {
              ...scoped,
              name: row.name,
              barcode_id: row.barcode,
              mrp_price: row.mrpPrice,
              company_price: row.costPrice,
              selling_price: row.sellingPrice,
              del_status: { $nin: [1, '1', true] },
            },
            { projection: { _id: 1, name: 1 } }
          );
          if (exactClash) {
            row.errors.push(err('name', 'This item details already exist in our system'));
          }
        }
      }

      const rejectedRows = normalized.filter((row) => row.errors.length);
      if (rejectedRows.length) {
        return response(
          batchId,
          'rejected',
          normalized.map((row) => {
            if (row.errors.length) return rowError(row.rowKey, row.errors);
            return {
              row_key: row.rowKey,
              status: 'rejected',
              item_id: '',
              itemid: row.sku,
              barcode_id: row.barcode,
              errors: [],
              warnings: row.warnings,
            };
          })
        );
      }

      if (options.validateOnly === true) {
        return response(
          batchId,
          'validated',
          normalized.map((row) => {
            const existing = existingByKey.get(row.rowKey);
            return {
              row_key: row.rowKey,
              status: existing ? 'existing' : 'created',
              item_id: existing ? String(existing._id) : '',
              itemid: row.sku,
              barcode_id: row.barcode,
              errors: [],
              warnings: row.warnings,
            };
          })
        );
      }

      const repository = new ItemRepository();
      const outRows = [];
      let writeFailure = null;
      for (const row of normalized) {
        if (writeFailure) {
          outRows.push(
            rowError(row.rowKey, [err('write', 'Not attempted after an earlier write failure.')])
          );
          continue;
        }
        const existing = existingByKey.get(row.rowKey);
        if (existing) {
          outRows.push({
            row_key: row.rowKey,
            status: 'existing',
            item_id: String(existing._id),
            itemid: existing.itemid || row.sku,
            barcode_id: existing.barcode_id || row.barcode,
            errors: [],
            warnings: row.warnings,
          });
          continue;
        }

        const refs = row.references || {};
        const provenance = {
          // A blank SKU is completed by the repository's legacy numeric
          // fallback; that is still system-assigned rather than operator text.
          sku: row.sku
            ? row.wantsSku || row.browserGeneratedSku
              ? 'generated-internal'
              : 'operator'
            : 'generated-internal',
          barcode: row.barcode ? (row.wantsBarcode ? 'generated-internal' : 'operator') : null,
        };
        const payload = {
          name: row.name,
          sku_id: row.sku,
          barcode_id: row.barcode,
          barcodes: row.alternateBarcodes,
          selling_price: row.sellingPrice,
          company_price: row.costPrice,
          mrp_price: row.mrpPrice,
          available_quantity: 0,
          /* Tracking must default on like the item form: receiving an
             untracked item writes no stock, and the counted pieces would
             never appear in inventory. item_stock_default still wins for
             branches that chose always-available stock. */
          inventory: true,
          category_id: refs.category?._id,
          category_name:
            refs.category?.name || refs.category?.category_name || text(row.input.category),
          unit: refs.unit?.value || refs.unit?.name || refs.unit?.unit_name || text(row.input.unit),
          unit_id: refs.unit?._id ? String(refs.unit._id) : '',
          tax_id: refs.tax?._id,
          tax_name: refs.tax?.name || refs.tax?.tax_name || text(row.input.tax),
          tax: Number(refs.tax?.rate ?? refs.tax?.tax_value ?? 0),
          tax_type: row.taxType,
          supplier_id: refs.supplier?._id,
          supplier_name:
            refs.supplier?.name || refs.supplier?.supplier_name || text(row.input.supplier),
          /* Brand has an honest home in the catalog; size/colour stay
             generation inputs until the variant model can represent them. */
          brand: text(inputBrand(row.input)),
          identifier_provenance: provenance,
        };
        const result = await repository.upsertItem(payload, '', {
          ...context,
          /* The batch is its own generation authority - the rows' generate
             flags already decided, so create-time policy must not
             second-guess an opted-out row. */
          suppressCreateIdentifierPolicy: true,
          loggedUserId: context.userId || context.user?._id || null,
          loggedUserName:
            context.userName ||
            context.user?.username ||
            context.user?.email ||
            context.user?.name ||
            'System',
          suppressItemCreationStockLog: true,
          intakeBatchId: batchId,
          intakeRowKey: row.rowKey,
          intakeRowFingerprint: row.fingerprint,
        });
        if (result.status === true && result.data?.id) {
          outRows.push({
            row_key: row.rowKey,
            status: 'created',
            item_id: String(result.data.id),
            itemid: result.data.itemid || row.sku,
            barcode_id: result.data.barcode_id || row.barcode,
            errors: [],
            warnings: row.warnings,
          });
        } else {
          writeFailure = result.message || 'Item creation failed.';
          /* The repository reports post-insert failures through the same
             generic false result as a failed insert. The batch key is the
             truth test: if the row is present, report it as written so the
             client does not edit and replay a row that already exists. */
          const recovered = await collection.findOne({
            intake_batch_id: batchId,
            intake_row_key: row.rowKey,
            ...scoped,
          });
          if (recovered) {
            outRows.push({
              row_key: row.rowKey,
              status: 'existing',
              item_id: String(recovered._id),
              itemid: recovered.itemid || row.sku,
              barcode_id: recovered.barcode_id || row.barcode,
              errors: [],
              warnings: row.warnings,
            });
          } else {
            outRows.push(rowError(row.rowKey, [err('write', writeFailure)]));
          }
        }
      }

      if (writeFailure) return response(batchId, 'partial-failure', outRows);
      // A retried batch whose rows already exist is still a completed create
      // operation. 'validated' is reserved for explicit validate-only use.
      return response(batchId, 'created', outRows);
    });
  } catch (error) {
    console.error('Error in item intake batch:', error);
    const rows = [];
    try {
      const db = await BaseModel.getDb();
      const written = await db
        .collection('items')
        .find(
          {
            intake_batch_id: batchId,
            ...scope(context.branchId, context.licenseId),
          },
          { projection: { intake_row_key: 1, itemid: 1, barcode_id: 1 } }
        )
        .toArray();
      for (const item of written) {
        rows.push({
          row_key: String(item.intake_row_key || ''),
          status: 'existing',
          item_id: String(item._id),
          itemid: item.itemid || '',
          barcode_id: item.barcode_id || '',
          errors: [],
          warnings: [],
        });
      }
    } catch (_) {
      /* The original write failure remains authoritative when recovery state is unreadable. */
    }
    rows.push(rowError('', [err('write', error.message || 'Item intake batch failed.')]));
    return response(batchId, 'partial-failure', rows);
  }
}

module.exports = {
  MAX_ROWS,
  createBatch,
  rowFingerprint,
};
