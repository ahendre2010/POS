'use strict';

/*
 * Reviewed catalogue intake batches.
 *
 * This service owns the batch contract used by purchase onboarding. It does
 * not invent a second item-write path: after batch validation it composes the
 * existing item repository write, inside the same barcode write lock, with
 * opening-stock logging explicitly suppressed. Stock belongs to receiving.
 */

const { ObjectId } = require('mongodb');
const BaseModel = require('../models/base.model');
const ItemRepository = require('../repositories/item.repository');
const itemBarcodes = require('../utils/item-barcodes');
const internalIdentifiers = require('./internal-identifiers');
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

/* Reference resolution is shared with purchase intake (intake-references)
   so the preview can never approve a reference this service then refuses.
   Suppliers follow the account sharing setting; other references stay
   branch-scoped. */
const resolveReference = intakeReferences.resolveReference;

function inputBrand(input) {
  if (input && input.brand !== undefined) return input.brand;
  const attrs = input && input.attributes;
  return attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? attrs.brand : '';
}

function cleanNumber(value) {
  if (value === '' || value === null || value === undefined) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function response(batchId, status, rows) {
  return { batch_id: batchId, status, rows };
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
      /* Blank means ABSENT in every transport shape: the JSON null the
         intake grid sends for an untouched numeric cell exactly as much as
         a missing key or an empty string. Reading null through Number()
         produced NaN here and rejected rows the review had just approved -
         the review verdict must be the commit verdict. */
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
      /* Blank SKU remains valid for compatibility with the ordinary item
         form. The repository assigns its existing branch-unique numeric
         itemid unless the row opted into the new 9-prefix generation. */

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
        errors,
        warnings: [],
      });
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
        /* The shared spec map: purchase preview resolves with exactly these
           collections and field names, so its verdict is this commit's
           verdict. */
        const specs = ['category', 'unit', 'tax', 'supplier'].map((field) => [
          field,
          row.input[field],
          intakeReferences.REFERENCE_SPECS[field].nameFields,
        ]);
        row.references = {};
        for (const [field, value, names] of specs) {
          // Blank references are valid, exactly as on the ordinary item form.
          // Only a supplied value that cannot be resolved blocks the batch.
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
      // The service contract keys values by rowKey. SKU and barcode are
      // therefore generated in separate calls; one row can need both without
      // the second value overwriting the first in that map.
      const generated = { sku: { values: {}, errors: {} }, barcode: { values: {}, errors: {} } };

      /* SKUs are scheme-rendered first, never bare random numerics: the
         branch's configured template ({type}-{brand}-{colour}-{size}-{seq:3}
         or the operator's own) is what a printed tag and a shelf talk in.
         The write lock this batch already holds is re-entrant, so the
         per-row allocation inside generateSku composes safely; its own
         burn-and-retry uniqueness check covers collisions with the rows
         written earlier in this same batch because each SKU is checked
         against the collection AND the batch duplicate pass below rejects
         repeats before anything writes. Only when no scheme can render at
         all does the row fall back to the stateless numeric range. */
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
            /* No usable scheme (never seeded, or every template invalid):
               the numeric fallback still beats the legacy integer itemid. */
            generationRequests.sku.push(request);
          }
        }
      }

      for (const kind of ['sku', 'barcode']) {
        if (!generationRequests[kind].length) continue;
        /* generateValues accepts at most 100 requests per call while a batch
           allows 500 rows. Chunk the requests and carry the values already
           handed out as exclusions: they are not in the database yet, so
           without the exclusion two chunks could mint the same value. */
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

        // The repository also refuses an exact catalog duplicate (name,
        // barcode and the three prices). Detect it during validation too,
        // otherwise that ordinary input could surface only after earlier rows
        // had already written and falsely become a partial infrastructure failure.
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
        if (row.errors.length) continue;

        // An existing idempotency row is not written again. Later external
        // catalogue corruption must not prevent a safe retry from reporting
        // the item it already created; conflict checks below are for rows
        // that still need a write.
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
          sku: row.sku ? (row.wantsSku ? 'generated-internal' : 'operator') : 'generated-internal',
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
          /* Intake counts physical pieces and receiving is where they land,
             so the ordinary item form's own default applies: its tracking
             box starts ticked. A hardcoded false here silently dead-ended
             the chain - receiving an untracked item writes no stock, and
             the counted pieces never appeared in inventory. A branch that
             deliberately chose always-available stock still wins through
             item_stock_default, exactly as on the item form. */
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
          /* Intake attributes are item facts where the catalog already has
             an honest home. Brand is one; size/colour stay generation inputs
             until the variant family model can represent them truthfully. */
          brand: text(inputBrand(row.input)),
          identifier_provenance: provenance,
        };
        const result = await repository.upsertItem(payload, '', {
          ...context,
          /* This port generates consented identifiers inside the ordinary
             item-create write path. A reviewed batch is its own generation
             authority - the per-batch consent checkboxes and the rows' own
             generate flags have already decided, so the create-time policy
             must not second-guess an opted-out row here. */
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
          outRows.push(rowError(row.rowKey, [err('write', writeFailure)]));
        }
      }

      if (writeFailure) return response(batchId, 'partial-failure', outRows);
      // A retried batch whose rows already exist is still a completed create
      // operation. 'validated' is reserved for explicit validate-only use.
      return response(batchId, 'created', outRows);
    });
  } catch (error) {
    console.error('Error in item intake batch:', error);
    return response(batchId, 'partial-failure', [
      rowError('', [err('write', error.message || 'Item intake batch failed.')]),
    ]);
  }
}

module.exports = {
  MAX_ROWS,
  createBatch,
};
