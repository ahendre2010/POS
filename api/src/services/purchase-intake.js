'use strict';

/*
 * Purchase-driven inventory onboarding (docs/research/inventory-onboarding-design.md).
 *
 * One reviewed batch moves a supplier invoice or packing list into catalog
 * items plus exactly one purchase order. The two rules this service never
 * breaks:
 *
 *   1. REVIEW BEFORE WRITE. Preview writes nothing. Commit re-runs the same
 *      validation and matching and rejects a payload whose review_token does
 *      not match what the operator actually saw.
 *   2. STOCK IS NEVER WRITTEN HERE. The purchase order is the commercial
 *      plan; physical stock arrives only through the ordinary receiving
 *      flow. receive_now is documented below - when it cannot be done
 *      idempotently the operator is routed into normal receiving instead of
 *      a faked stock write.
 *
 * Item creation is delegated to services/item-intake-batches, which owns
 * intake validation, generation orchestration and batch/row idempotency.
 * This service never duplicates barcode validation or item construction.
 */

const crypto = require('crypto');
const { ObjectId } = require('mongodb');
const itemBarcodes = require('../utils/item-barcodes');

const MAX_ROWS = 500;
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;
const ROW_KEY_PATTERN = /^.{1,80}$/;

const MESSAGES = {
  quantity: 'Enter a quantity greater than zero.',
  name: 'Enter a product name.',
  cost: 'Enter a cost price of zero or more.',
  price: 'Enter a selling price of zero or more.',
};

const text = (value, max = 200) =>
  String(value == null ? '' : value)
    .trim()
    .slice(0, max);

const normalizeName = (value) => text(value, 300).toLowerCase().replace(/\s+/g, ' ');
const normalizeCode = (value) => text(value, 120);

function objectIdOrNull(value) {
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
}

/*
 * Canonical row shape. Anything the client sent that does not survive this
 * normalization is not part of the review - and therefore cannot change the
 * outcome of a commit either.
 */
function canonicalRow(raw, index) {
  const row = raw && typeof raw === 'object' ? raw : {};
  const num = (v) => (v === '' || v == null ? null : Number(v));
  return {
    row_key: text(row.row_key, 80) || 'row-' + (index + 1),
    name: text(row.name, 300),
    sku: normalizeCode(row.sku),
    barcode: normalizeCode(row.barcode),
    quantity: num(row.quantity),
    cost_price: num(row.cost_price),
    selling_price: num(row.selling_price),
    mrp_price: num(row.mrp_price),
    category: text(row.category, 120),
    unit: text(row.unit, 120),
    tax: text(row.tax, 120),
    resolution: ['auto', 'create-item', 'attach-existing', 'use-existing'].includes(row.resolution)
      ? row.resolution
      : 'auto',
    existing_item_id: text(row.existing_item_id, 40),
    generate: {
      sku: !!(row.generate && row.generate.sku),
      barcode: !!(row.generate && row.generate.barcode),
    },
  };
}

function canonicalPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const supplier = body.supplier && typeof body.supplier === 'object' ? body.supplier : {};
  return {
    batch_id: text(body.batch_id, 100),
    supplier: { id: text(supplier.id, 40), name: text(supplier.name, 200) },
    expected_date: text(body.expected_date, 40),
    notes: text(body.notes, 500),
    receive_now: body.receive_now === true,
    rows: (Array.isArray(body.rows) ? body.rows : []).slice(0, MAX_ROWS + 1).map(canonicalRow),
  };
}

function canonicalJson(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k]))
      .join(',') +
    '}'
  );
}

/*
 * The token is an accidental-mismatch guard, not a credential: it proves the
 * operator reviewed exactly this payload against exactly this match outcome
 * in exactly this shop and branch.
 */
function reviewToken(canonical, context, matchFingerprint) {
  return crypto
    .createHash('sha256')
    .update(
      canonicalJson({
        payload: canonical,
        branch: String(context.branchId || ''),
        license: String(context.licenseId || ''),
        matches: matchFingerprint,
      })
    )
    .digest('hex');
}

function scopeWall(context) {
  const wall = {};
  const branch = objectIdOrNull(context.branchId);
  const license = objectIdOrNull(context.licenseId);
  if (branch) wall.branch_id = branch;
  if (license) wall.license = license;
  return wall;
}

/* Exact-name reference resolution inside the tenant scope: valid ObjectId
   first, then exact active name. Never a guess, never a fuzzy match. */
async function resolveReference(db, collectionName, input, context, nameFields) {
  const value = text(input, 120);
  if (!value) return { status: 'blank', id: null, name: '' };
  const collection = db.collection(collectionName);
  const license = objectIdOrNull(context.licenseId);
  const scope = license ? { license } : {};
  const byId = objectIdOrNull(value);
  if (byId) {
    const doc = await collection.findOne({ _id: byId, ...scope });
    if (doc) {
      return { status: 'resolved', id: String(doc._id), name: pickName(doc, nameFields) };
    }
  }
  const doc = await collection.findOne({
    ...scope,
    del_status: { $nin: [1, '1', true] },
    $or: nameFields.map((f) => ({ [f]: value })),
  });
  if (doc) return { status: 'resolved', id: String(doc._id), name: pickName(doc, nameFields) };
  return { status: 'missing', id: null, name: value };
}

function pickName(doc, nameFields) {
  for (const field of nameFields) {
    if (doc && doc[field]) return String(doc[field]);
  }
  return '';
}

async function resolveSupplier(db, supplier, context) {
  const collection = db.collection('suppliers');
  const license = objectIdOrNull(context.licenseId);
  const branch = objectIdOrNull(context.branchId);
  const scope = {};
  if (license) scope.license = license;
  const byId = objectIdOrNull(supplier.id);
  if (byId) {
    const doc = await collection.findOne({ _id: byId, ...scope });
    if (doc) {
      return {
        status: 'existing',
        id: String(doc._id),
        name: text(doc.supplier_name || doc.name, 200),
      };
    }
  }
  if (supplier.name) {
    const doc = await collection.findOne({
      ...scope,
      del_status: { $nin: [1, '1', true] },
      $or: [{ supplier_name: supplier.name }, { name: supplier.name }],
    });
    if (doc) {
      return {
        status: 'existing',
        id: String(doc._id),
        name: text(doc.supplier_name || doc.name, 200),
      };
    }
  }
  void branch;
  /* Blank is not missing: an operator who has not chosen a supplier yet is
     in a different position from one who typed a name that does not exist.
     Blank is a warning at worst; a wrong supplied name needs a decision. */
  if (!supplier.id && !supplier.name) return { status: 'blank', id: null, name: '' };
  return { status: 'missing', id: null, name: supplier.name };
}

/*
 * Item matching, in contract order: exact barcode (primary or alternate)
 * beats exact SKU/itemid beats exact normalized name - and only the first
 * two are authoritative. A name match is always a reviewable candidate.
 */
async function matchItems(db, rows, context, batchId) {
  const collection = db.collection('items');
  const license = objectIdOrNull(context.licenseId);
  const branchId = objectIdOrNull(context.branchId);
  const base = {
    ...(license ? { license } : {}),
    del_status: { $nin: [1, '1', true] },
    ...(branchId ? { $and: [itemBarcodes.branchScope(branchId)] } : {}),
    /* Items this very batch already wrote are excluded from matching: on a
       retried commit they are the batch's own product, reused by row key -
       treating them as incoming matches would change the review fingerprint
       and make every honest retry fail its own token check. */
    ...(batchId ? { intake_batch_id: { $ne: batchId } } : {}),
  };

  const barcodes = [...new Set(rows.map((r) => r.barcode).filter(Boolean))];
  const skus = [...new Set(rows.map((r) => r.sku).filter(Boolean))];
  const names = [...new Set(rows.map((r) => normalizeName(r.name)).filter(Boolean))];

  const byBarcode = new Map();
  if (barcodes.length) {
    const found = await collection
      .find({
        ...base,
        $or: [{ barcode_id: { $in: barcodes } }, { barcodes: { $in: barcodes } }],
      })
      .toArray();
    for (const item of found) {
      for (const code of itemBarcodes.codes(item)) {
        if (!barcodes.includes(code)) continue;
        const list = byBarcode.get(code) || [];
        list.push(item);
        byBarcode.set(code, list);
      }
    }
  }

  const bySku = new Map();
  if (skus.length) {
    const found = await collection.find({ ...base, itemid: { $in: skus } }).toArray();
    for (const item of found) {
      const key = String(item.itemid || '');
      const list = bySku.get(key) || [];
      list.push(item);
      bySku.set(key, list);
    }
  }

  const byName = new Map();
  if (names.length) {
    /* Exact normalized name only: anchored, case-insensitive, whitespace
       already collapsed by normalization. */
    const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const regex = new RegExp('^(' + escaped.join('|') + ')$', 'i');
    const found = await collection.find({ ...base, name: regex }).toArray();
    for (const item of found) {
      const key = normalizeName(item.name);
      const list = byName.get(key) || [];
      list.push(item);
      byName.set(key, list);
    }
  }

  return { byBarcode, bySku, byName };
}

function validateRowNumbers(row) {
  const errors = [];
  if (!Number.isFinite(row.quantity) || row.quantity == null || row.quantity <= 0) {
    errors.push({ field: 'quantity', message: MESSAGES.quantity });
  }
  if (row.cost_price != null && (!Number.isFinite(row.cost_price) || row.cost_price < 0)) {
    errors.push({ field: 'cost_price', message: MESSAGES.cost });
  }
  if (row.selling_price != null && (!Number.isFinite(row.selling_price) || row.selling_price < 0)) {
    errors.push({ field: 'selling_price', message: MESSAGES.price });
  }
  return errors;
}

/*
 * Validate + match without writing anything. Returns the review document the
 * operator acts on, including the token commit will demand back.
 */
async function preview(db, payload, context) {
  const canonical = canonicalPayload(payload);
  const failure = (message, extra) => ({
    ok: false,
    error: message,
    ...extra,
  });

  if (!BATCH_ID_PATTERN.test(canonical.batch_id)) {
    return failure('A batch id of 8-100 letters, digits, dashes or underscores is required.');
  }
  if (!canonical.rows.length) return failure('Add at least one row.');
  if (canonical.rows.length > MAX_ROWS) return failure('At most ' + MAX_ROWS + ' rows per batch.');

  const keys = new Set();
  for (const row of canonical.rows) {
    if (!ROW_KEY_PATTERN.test(row.row_key) || keys.has(row.row_key)) {
      return failure('Row keys must be unique within the batch.');
    }
    keys.add(row.row_key);
  }

  const supplier = await resolveSupplier(db, canonical.supplier, context);
  const matches = await matchItems(db, canonical.rows, context, canonical.batch_id);

  /* In-batch duplicates of authoritative identifiers are blocking: merging
     them silently would hide a supplier-invoice mistake. */
  const seenBarcodes = new Map();
  const seenSkus = new Map();
  for (const row of canonical.rows) {
    if (row.barcode) {
      if (seenBarcodes.has(row.barcode)) {
        seenBarcodes.get(row.barcode).push(row.row_key);
      } else {
        seenBarcodes.set(row.barcode, [row.row_key]);
      }
    }
    if (row.sku) {
      if (seenSkus.has(row.sku)) seenSkus.get(row.sku).push(row.row_key);
      else seenSkus.set(row.sku, [row.row_key]);
    }
  }

  const rows = [];
  const fingerprint = {};
  for (const row of canonical.rows) {
    const errors = validateRowNumbers(row);
    const warnings = [];
    let match = { strategy: null, item_id: null, item_name: '', ambiguous: false };

    if (!row.name && row.resolution !== 'attach-existing' && row.resolution !== 'use-existing') {
      errors.push({ field: 'name', message: MESSAGES.name });
    }

    if (row.barcode && (seenBarcodes.get(row.barcode) || []).length > 1) {
      errors.push({
        field: 'barcode',
        message: 'This barcode appears on more than one pasted row.',
      });
    }
    if (row.sku && (seenSkus.get(row.sku) || []).length > 1) {
      errors.push({ field: 'sku', message: 'This SKU appears on more than one pasted row.' });
    }

    /* Operator-explicit resolutions win, but the target item is re-verified
       server-side - never trust a client-computed item id. */
    if (row.resolution === 'attach-existing' || row.resolution === 'use-existing') {
      const targetId = objectIdOrNull(row.existing_item_id);
      if (!targetId) {
        errors.push({ field: 'existing_item_id', message: 'Choose the existing item first.' });
      } else {
        const license = objectIdOrNull(context.licenseId);
        const target = await db.collection('items').findOne({
          _id: targetId,
          ...(license ? { license } : {}),
          del_status: { $nin: [1, '1', true] },
        });
        if (!target) {
          errors.push({ field: 'existing_item_id', message: 'That item was not found.' });
        } else {
          match = {
            strategy: row.resolution === 'attach-existing' ? 'attach' : 'operator',
            item_id: String(target._id),
            item_name: itemBarcodes.label(target),
            ambiguous: false,
          };
          if (row.resolution === 'attach-existing' && row.barcode) {
            if (itemBarcodes.codes(target).includes(row.barcode)) {
              warnings.push({ field: 'barcode', message: 'That barcode is already on this item.' });
            }
          }
          if (row.resolution === 'attach-existing' && !row.barcode) {
            errors.push({ field: 'barcode', message: 'Nothing to attach - scan a barcode first.' });
          }
        }
      }
    } else {
      /* Contract order: barcode, then SKU, then name-as-candidate. */
      if (row.barcode && matches.byBarcode.has(row.barcode)) {
        const list = matches.byBarcode.get(row.barcode);
        match = {
          strategy: 'barcode',
          item_id: String(list[0]._id),
          item_name: itemBarcodes.label(list[0]),
          ambiguous: list.length > 1,
        };
      } else if (row.sku && matches.bySku.has(row.sku)) {
        const list = matches.bySku.get(row.sku);
        match = {
          strategy: 'sku',
          item_id: String(list[0]._id),
          item_name: itemBarcodes.label(list[0]),
          ambiguous: list.length > 1,
        };
      } else if (row.name && matches.byName.has(normalizeName(row.name))) {
        const list = matches.byName.get(normalizeName(row.name));
        match = {
          strategy: 'name',
          item_id: String(list[0]._id),
          item_name: itemBarcodes.label(list[0]),
          ambiguous: list.length > 1,
        };
      }
    }

    /* Reference resolution. Missing references are needs-review, never a
       guess - the operator picks an existing one or creates it in the
       owning module. */
    const refs = {};
    for (const [field, collectionName, nameFields] of [
      ['category', 'categories', ['category_name', 'name']],
      ['unit', 'unit', ['unit_name', 'name']],
      ['tax', 'grouptax', ['tax_name', 'name', 'group_name']],
    ]) {
      const resolved = await resolveReference(db, collectionName, row[field], context, nameFields);
      refs[field] = resolved;
      if (resolved.status === 'missing') {
        warnings.push({
          field,
          message:
            'No ' + field + ' named "' + resolved.name + '" exists - choose one or create it.',
        });
      }
    }

    let status;
    if (errors.length) {
      status = 'error';
    } else if (match.ambiguous) {
      status = 'needs-review';
      warnings.push({
        field: match.strategy === 'barcode' ? 'barcode' : 'sku',
        message: 'More than one item matches - choose the right one.',
      });
    } else if (match.strategy === 'name') {
      status = 'needs-review';
      warnings.push({
        field: 'name',
        message: 'An item with this exact name exists - confirm it is the same product.',
      });
    } else if (match.strategy === 'attach') {
      status = 'attach-existing';
    } else if (
      match.strategy === 'operator' ||
      match.strategy === 'barcode' ||
      match.strategy === 'sku'
    ) {
      status = 'use-existing';
    } else if (row.resolution === 'create-item' || row.resolution === 'auto') {
      status = 'create-item';
      if (
        refs.category.status === 'missing' ||
        refs.unit.status === 'missing' ||
        refs.tax.status === 'missing'
      ) {
        status = 'needs-review';
      }
    } else {
      status = 'create-item';
    }

    fingerprint[row.row_key] = status + ':' + (match.item_id || '');
    rows.push({
      row_key: row.row_key,
      status,
      match,
      normalized: row,
      references: refs,
      errors,
      warnings,
    });
  }

  const counts = { create: 0, existing: 0, errors: 0, warnings: 0 };
  for (const row of rows) {
    if (row.status === 'create-item') counts.create += 1;
    if (row.status === 'use-existing' || row.status === 'attach-existing') counts.existing += 1;
    if (row.status === 'error') counts.errors += 1;
    counts.warnings += row.warnings.length;
  }

  const token = reviewToken(canonical, context, fingerprint);
  return {
    ok: true,
    batch_id: canonical.batch_id,
    review_token: token,
    supplier,
    rows,
    counts,
    canonical,
  };
}

async function defaultItemIntake() {
  /* The catalog batch boundary (docs/research/inventory-onboarding-design.md).
     Loaded lazily so this service can be tested with the contract mocked in
     branches where the sibling worker's service has not been integrated yet. */
  return require('./item-intake-batches');
}

/*
 * Commit a reviewed batch. Everything runs inside the shared barcode write
 * lock so generation, attach and creation cannot interleave with an import
 * or an item save on the same installation.
 */
async function commit(db, payload, context, deps = {}) {
  const itemIntake = deps.itemIntake || (await defaultItemIntake());
  const reviewed = await preview(db, payload, context);
  if (!reviewed.ok) return { ok: false, error: reviewed.error };
  if (!payload || payload.review_token !== reviewed.review_token) {
    return {
      ok: false,
      error: 'The review is stale or the rows changed - review again before committing.',
      code: 'review-mismatch',
    };
  }

  const blocking = reviewed.rows.filter((r) => r.status === 'error' || r.status === 'needs-review');
  if (blocking.length) {
    return {
      ok: false,
      error: 'Resolve every flagged row before committing.',
      code: 'rows-unresolved',
      rows: blocking.map((r) => ({
        row_key: r.row_key,
        status: r.status,
        errors: r.errors,
        warnings: r.warnings,
      })),
    };
  }
  /* A purchase order cannot exist without a supplier in Posnic, so a blank
     or unknown supplier stops the commit BEFORE anything is written - the
     failure is named, never hidden inside a partial batch. Blank references
     on rows (category/unit/tax/SKU) stay valid: item creation assigns the
     branch numeric itemid and blank references simply mean "unspecified". */
  if (reviewed.supplier.status === 'blank') {
    return {
      ok: false,
      error: 'Choose a supplier for this batch - a purchase order cannot be saved without one.',
      code: 'supplier-required',
    };
  }
  if (reviewed.supplier.status !== 'existing') {
    return {
      ok: false,
      error: 'Choose an existing supplier or create one first.',
      code: 'supplier-missing',
    };
  }

  const wall = scopeWall(context);
  const itemsCollection = db.collection('items');
  const ordersCollection = db.collection('purchase_orders');
  const batchId = reviewed.batch_id;
  const rowsResult = [];
  const completed = [];

  return itemBarcodes.withWriteLock(context, async () => {
    /* Idempotent order reuse first: a retried commit after a crash returns
       the order the first attempt already created. */
    let order = await ordersCollection.findOne({ intake_batch_id: batchId, ...wall });
    const itemIdByRow = {};

    try {
      for (const row of reviewed.rows) {
        /* Reuse an item this batch already wrote - the batch/row key is the
           idempotency key, so a retried commit can never double-create. */
        const reuse = await itemsCollection.findOne({
          intake_batch_id: batchId,
          intake_row_key: row.row_key,
          ...wall,
        });
        if (reuse) {
          itemIdByRow[row.row_key] = String(reuse._id);
          rowsResult.push({ row_key: row.row_key, status: 'existing', item_id: String(reuse._id) });
          completed.push(row.row_key);
          continue;
        }

        if (row.status === 'use-existing' || row.status === 'attach-existing') {
          const targetId = objectIdOrNull(row.match.item_id);
          if (!targetId) {
            throw Object.assign(
              new Error('Row ' + row.row_key + ' lost its item match - review again.'),
              {
                intakePartial: true,
              }
            );
          }
          if (row.status === 'attach-existing') {
            const target = await itemsCollection.findOne({ _id: targetId, ...wallFilter(wall) });
            if (!target) {
              throw Object.assign(new Error('Row ' + row.row_key + ': item not found.'), {
                intakePartial: true,
              });
            }
            const code = row.normalized.barcode;
            /* Attach-reviewed scanned codes as ALTERNATES only. A primary
               manufacturer barcode is never overwritten in this flow. */
            if (code && !itemBarcodes.codes(target).includes(code)) {
              const conflict = await itemBarcodes.findConflict(itemsCollection, [code], {
                branchId: wall.branch_id,
                licenseId: wall.license,
                selfId: target._id,
              });
              if (conflict) {
                throw Object.assign(new Error('Row ' + row.row_key + ': ' + conflict.message), {
                  intakePartial: true,
                });
              }
              await itemsCollection.updateOne(
                { _id: target._id },
                { $addToSet: { barcodes: code }, $set: { updated_date: new Date() } }
              );
            }
          }
          itemIdByRow[row.row_key] = String(targetId);
          rowsResult.push({ row_key: row.row_key, status: 'existing', item_id: String(targetId) });
          completed.push(row.row_key);
        }
      }

      /* Rows that need a new catalog item go through the catalog batch
         service in one call - generation, validation and construction stay
         in exactly one place. */
      const toCreate = reviewed.rows.filter(
        (r) => r.status === 'create-item' && !itemIdByRow[r.row_key]
      );
      if (toCreate.length) {
        const createRows = toCreate.map((r) => ({
          row_key: r.row_key,
          name: r.normalized.name,
          sku: r.normalized.sku,
          barcode: r.normalized.barcode,
          alternate_barcodes: [],
          selling_price: r.normalized.selling_price,
          cost_price: r.normalized.cost_price,
          mrp_price: r.normalized.mrp_price,
          category: r.references.category.id || r.normalized.category,
          unit: r.references.unit.id || r.normalized.unit,
          tax: r.references.tax.id || r.normalized.tax,
          supplier: reviewed.supplier.id || reviewed.supplier.name,
          generate: r.normalized.generate,
        }));
        const created = await itemIntake.createBatch(createRows, context, {
          batchId,
          allowGeneration: true,
        });
        for (const createdRow of created.rows || []) {
          if (createdRow.status === 'created' || createdRow.status === 'existing') {
            itemIdByRow[createdRow.row_key] = String(createdRow.item_id);
            rowsResult.push({
              row_key: createdRow.row_key,
              status: createdRow.status,
              item_id: String(createdRow.item_id),
              itemid: createdRow.itemid,
              barcode_id: createdRow.barcode_id,
            });
            completed.push(createdRow.row_key);
          } else {
            rowsResult.push({
              row_key: createdRow.row_key,
              status: 'rejected',
              errors: createdRow.errors || [],
            });
          }
        }
        if ((created.rows || []).some((r) => r.status === 'rejected')) {
          return {
            ok: false,
            code: 'partial-failure',
            error:
              'Some rows could not be created. Nothing else was written for them; fix the rows and commit again - completed rows are reused.',
            completed_row_keys: completed,
            rows: rowsResult,
          };
        }
      }

      /* Exactly one purchase order per batch, created through the ordinary
         repository so line shape, totals and numbering stay identical to a
         hand-keyed order. */
      if (!order) {
        const PurchaseOrderRepository =
          deps.orderRepository || require('../repositories/purchase-order.repository');
        const repository =
          typeof PurchaseOrderRepository === 'function'
            ? new PurchaseOrderRepository()
            : PurchaseOrderRepository;
        const lines = reviewed.rows.map((r) => ({
          item_id: itemIdByRow[r.row_key],
          item_name: r.normalized.name || r.match.item_name,
          barcode_id: r.normalized.barcode,
          qty_ordered: r.normalized.quantity,
          unit_cost: r.normalized.cost_price || 0,
        }));
        const result = await repository.upsertOrder(
          {
            supplier_id: reviewed.supplier.id,
            supplier_name: reviewed.supplier.name,
            expected_date: reviewed.canonical.expected_date || null,
            notes: reviewed.canonical.notes,
            status: 'ordered',
            intake_batch_id: batchId,
            items: lines,
          },
          '',
          context
        );
        if (!result.status) {
          throw Object.assign(
            new Error(result.message || 'The purchase order could not be saved.'),
            {
              intakePartial: true,
            }
          );
        }
        order = { _id: result.data.id, po_id: result.data.po_id };
      }

      const orderId = String(order._id || order.id);
      /*
       * receive_now: the honest limitation. The existing receiving write
       * path has no batch-level idempotency key, so creating a receiving
       * here could double-count stock on a retried commit - the exact
       * failure the batch/row keys exist to prevent. Instead of faking it,
       * the purchase order is returned and the operator is routed into the
       * normal receiving flow, where quantities are confirmed against what
       * physically arrived.
       */
      const response = {
        ok: true,
        batch_id: batchId,
        purchase_order: { id: orderId, po_id: order.po_id || null },
        receiving: null,
        receive_now: reviewed.canonical.receive_now === true,
        receive_now_status:
          reviewed.canonical.receive_now === true ? 'manual-receiving-required' : 'not-requested',
        rows: rowsResult,
      };
      return response;
    } catch (error) {
      if (error && error.intakePartial) {
        return {
          ok: false,
          code: 'partial-failure',
          error: error.message,
          completed_row_keys: completed,
          rows: rowsResult,
        };
      }
      throw error;
    }
  });
}

function wallFilter(wall) {
  /* License plus branch, matching every other item lookup in this service -
     an explicit operator choice is still scoped to their own branch. */
  const filter = {};
  if (wall.license) filter.license = wall.license;
  if (wall.branch_id) filter.$and = [itemBarcodes.branchScope(wall.branch_id)];
  return filter;
}

module.exports = {
  preview,
  commit,
  canonicalPayload,
  reviewToken,
  MAX_ROWS,
};
