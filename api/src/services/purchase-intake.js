'use strict';

/*
 * Purchase-driven inventory onboarding (fork-docs/research/inventory-onboarding-design.md).
 * Preview writes nothing; commit re-runs validation and rejects a payload whose
 * review_token does not match what the operator saw. Stock is never written here -
 * physical stock arrives only through the ordinary receiving flow. Item creation is
 * delegated to services/item-intake-batches.
 */

const crypto = require('crypto');
const { ObjectId } = require('mongodb');
const itemBarcodes = require('../utils/item-barcodes');

const MAX_ROWS = 500;
/* Same ceiling the item master write enforces, so review and commit never disagree. */
const MAX_ROW_QUANTITY = 10000000;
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
const normalizeCode = (value) => text(value, 1000);

function objectIdOrNull(value) {
  return value && ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : null;
}

/* Anything that does not survive this normalization cannot change a commit either. */
function canonicalRow(raw, index) {
  const row = raw && typeof raw === 'object' ? raw : {};
  const num = (v) => (v === '' || v == null ? null : Number(v));
  return {
    row_key: text(row.row_key, 80) || 'row-' + (index + 1),
    name: text(row.name, 1000),
    sku: normalizeCode(row.sku),
    sku_generation_receipt: text(row.sku_generation_receipt, 1000),
    barcode: normalizeCode(row.barcode),
    quantity: num(row.quantity),
    cost_price: num(row.cost_price),
    selling_price: num(row.selling_price),
    mrp_price: num(row.mrp_price),
    category: text(row.category, 120),
    unit: text(row.unit, 120),
    tax: text(row.tax, 120),
    item_type: text(row.item_type, 40),
    attributes:
      row.attributes && typeof row.attributes === 'object' && !Array.isArray(row.attributes)
        ? Object.fromEntries(
            Object.entries(row.attributes)
              .slice(0, 20)
              .map(([key, value]) => [text(key, 40).toLowerCase(), text(value, 100)])
              .filter(([key]) => key)
          )
        : {},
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

/*
 * Reference resolution is SHARED with the catalog batch service
 * (services/intake-references.js): the review verdict must be the commit
 * verdict. Suppliers follow the account sharing setting; everything else
 * stays branch-scoped.
 */
const intakeReferences = require('./intake-references');

async function resolveReference(db, collectionName, input, context, nameFields) {
  const value = text(input, 120);
  if (!value) return { status: 'blank', id: null, name: '' };
  const collection = db.collection(collectionName);
  const resolved = await intakeReferences.resolveReference(collection, value, {
    branchId: context.branchId,
    licenseId: context.licenseId,
    nameFields,
    entity: collectionName === 'suppliers' ? 'suppliers' : collectionName,
  });
  if (resolved && resolved.document && resolved.ambiguous) {
    /* Picking the first of several same-named rows would diverge from the
       commit verdict, so the ambiguity is surfaced. */
    return { status: 'ambiguous', id: null, name: value };
  }
  if (resolved && resolved.document) {
    return {
      status: 'resolved',
      id: String(resolved.document._id),
      name: pickName(resolved.document, nameFields),
      document: resolved.document,
    };
  }
  return { status: 'missing', id: null, name: value };
}

function pickName(doc, nameFields) {
  for (const field of nameFields) {
    if (doc && doc[field]) return String(doc[field]);
  }
  return '';
}

async function resolveSupplier(db, supplier, context) {
  if (!supplier.id && !supplier.name) return { status: 'blank', id: null, name: '' };
  const fields = ['supplier_name', 'name', 'company_name'];
  const byId = text(supplier.id)
    ? await resolveReference(db, 'suppliers', supplier.id, context, fields)
    : null;
  if (byId && byId.status === 'resolved') {
    const typedName = text(supplier.name);
    if (
      typedName &&
      !fields.some((field) => text(byId.document && byId.document[field]) === typedName)
    ) {
      /* The hidden id is only meaningful while it still describes the visible
         supplier text; otherwise retrying by name is safer than billing the
         wrong party. */
      return { status: 'mismatch', id: null, name: typedName };
    }
    return { status: 'existing', id: byId.id, name: byId.name };
  }
  if (text(supplier.name)) {
    const byName = await resolveReference(db, 'suppliers', supplier.name, context, fields);
    if (byName.status === 'resolved') {
      return { status: 'existing', id: byName.id, name: byName.name };
    }
  }
  return { status: 'missing', id: null, name: supplier.name || supplier.id };
}

/*
 * Match order: exact barcode beats exact SKU beats exact normalized name;
 * only the first two are authoritative - a name match is always reviewable.
 */
async function matchItems(db, rows, context, batchId) {
  const collection = db.collection('items');
  const license = objectIdOrNull(context.licenseId);
  const branchId = objectIdOrNull(context.branchId);
  const base = {
    ...(license ? { license } : {}),
    del_status: { $nin: [1, '1', true] },
    ...(branchId ? { $and: [itemBarcodes.branchScope(branchId)] } : {}),
    /* Items this batch already wrote are excluded: treating them as incoming
       matches on a retried commit would change the review fingerprint and fail
       the token check. */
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
    const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = names.map((name) => name.split(' ').map(escapeRegex).join('\\s+'));
    const regex = new RegExp('^\\s*(?:' + patterns.join('|') + ')\\s*$', 'i');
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
  if (row.name && row.name.length > 200) {
    errors.push({ field: 'name', message: 'Product name is too long.' });
  }
  if (row.barcode && row.barcode.length > 64) {
    errors.push({ field: 'barcode', message: 'A barcode cannot exceed 64 characters.' });
  }
  if (!Number.isFinite(row.quantity) || row.quantity == null || row.quantity <= 0) {
    errors.push({ field: 'quantity', message: MESSAGES.quantity });
  } else if (row.quantity > MAX_ROW_QUANTITY) {
    /* 1e+21 is finite and would pass the greater-than-zero test; past ten
       million pieces on one supplier line the number is a typing error. */
    errors.push({
      field: 'quantity',
      message:
        'The quantity ' +
        row.quantity +
        ' is not a realistic stock count - the most a line accepts is ' +
        MAX_ROW_QUANTITY +
        '. Check the number and try again.',
    });
  }
  if (row.cost_price != null && (!Number.isFinite(row.cost_price) || row.cost_price < 0)) {
    errors.push({ field: 'cost_price', message: MESSAGES.cost });
  }
  if (row.selling_price != null && (!Number.isFinite(row.selling_price) || row.selling_price < 0)) {
    errors.push({ field: 'selling_price', message: MESSAGES.price });
  }
  /* A supplied MRP is validated exactly as the commit validates it - a
     number the review accepts may never be one the commit rejects. */
  if (row.mrp_price != null && (!Number.isFinite(row.mrp_price) || row.mrp_price < 0)) {
    errors.push({ field: 'mrp_price', message: 'MRP must be zero or more.' });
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
  if (canonical.expected_date) {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(canonical.expected_date);
    const parsed = dateOnly ? new Date(canonical.expected_date + 'T00:00:00Z') : null;
    if (
      !parsed ||
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== canonical.expected_date
    ) {
      return failure('Expected date must be a valid calendar date.');
    }
  }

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
  const seenNames = new Map();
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
    /* Posnic has no lot/batch merge semantics: the same name on two rows
       cannot become two catalog entries, so the operator combines or renames
       them deliberately. */
    if (row.name) {
      const nameKey = normalizeName(row.name);
      if (seenNames.has(nameKey)) seenNames.get(nameKey).push(row.row_key);
      else seenNames.set(nameKey, [row.row_key]);
    }
  }

  const rows = [];
  const fingerprint = { __supplier: supplier.status + ':' + (supplier.id || '') };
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
    if (row.name && (seenNames.get(normalizeName(row.name)) || []).length > 1) {
      errors.push({
        field: 'name',
        message:
          'This product name appears on more than one pasted row - combine the rows or rename one.',
      });
    }

    if (row.resolution === 'create-item') {
      /* Explicit creation skips matching, not uniqueness validation. */
      if (row.barcode && (matches.byBarcode.get(row.barcode) || []).length) {
        errors.push({
          field: 'barcode',
          message: 'This barcode is already used by an item in this branch.',
        });
      }
      if (row.sku && (matches.bySku.get(row.sku) || []).length) {
        errors.push({
          field: 'sku',
          message: 'This SKU is already used by an item in this branch.',
        });
      }
      if (!errors.length) {
        const license = objectIdOrNull(context.licenseId);
        const branchId = objectIdOrNull(context.branchId);
        const exactClash = await db.collection('items').findOne(
          {
            ...(license ? { license } : {}),
            ...(branchId ? { $and: [itemBarcodes.branchScope(branchId)] } : {}),
            intake_batch_id: { $ne: canonical.batch_id },
            name: row.name,
            barcode_id: row.barcode,
            mrp_price: row.mrp_price == null ? row.selling_price : row.mrp_price,
            company_price: row.cost_price == null ? 0 : row.cost_price,
            selling_price: row.selling_price,
            del_status: { $nin: [1, '1', true] },
          },
          { projection: { _id: 1 } }
        );
        if (exactClash) {
          errors.push({ field: 'name', message: 'This item details already exist in our system' });
        }
      }
    } else if (row.resolution === 'attach-existing' || row.resolution === 'use-existing') {
      /* Operator-chosen item ids are re-verified server-side. */
      const targetId = objectIdOrNull(row.existing_item_id);
      if (!targetId) {
        errors.push({ field: 'existing_item_id', message: 'Choose the existing item first.' });
      } else {
        const license = objectIdOrNull(context.licenseId);
        const branchId = objectIdOrNull(context.branchId);
        const target = await db.collection('items').findOne({
          _id: targetId,
          ...(license ? { license } : {}),
          ...(branchId ? { $and: [itemBarcodes.branchScope(branchId)] } : {}),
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
          if (row.barcode) {
            if (itemBarcodes.codes(target).includes(row.barcode)) {
              if (row.resolution === 'attach-existing') {
                warnings.push({
                  field: 'barcode',
                  message: 'That barcode is already on this item.',
                });
              }
            } else {
              /* A code that belongs to a DIFFERENT item can never be attached
                 as a reviewed alternate - catch it here, not mid-commit. */
              const other = matches.byBarcode.get(row.barcode) || [];
              const conflict = other.find((item) => String(item._id) !== String(target._id));
              if (conflict) {
                errors.push({
                  field: 'barcode',
                  message:
                    'This barcode already belongs to "' +
                    itemBarcodes.label(conflict) +
                    '" - it cannot be attached here.',
                });
              }
            }
          }
          if (row.resolution === 'attach-existing' && !row.barcode) {
            errors.push({ field: 'barcode', message: 'Nothing to attach - scan a barcode first.' });
          }
        }
      }
    } else {
      /* When the barcode and the SKU each match a DIFFERENT existing item,
         neither may win silently - the operator resolves the conflict. */
      const barcodeHit = row.barcode ? matches.byBarcode.get(row.barcode) : null;
      const skuHit = row.sku ? matches.bySku.get(row.sku) : null;
      if (
        barcodeHit &&
        barcodeHit.length === 1 &&
        skuHit &&
        skuHit.length === 1 &&
        String(barcodeHit[0]._id) !== String(skuHit[0]._id)
      ) {
        match = {
          strategy: 'conflict',
          item_id: null,
          item_name: itemBarcodes.label(barcodeHit[0]) + ' / ' + itemBarcodes.label(skuHit[0]),
          ambiguous: false,
          conflict: {
            barcode_item_id: String(barcodeHit[0]._id),
            barcode_item_name: itemBarcodes.label(barcodeHit[0]),
            sku_item_id: String(skuHit[0]._id),
            sku_item_name: itemBarcodes.label(skuHit[0]),
          },
        };
      } else if (row.barcode && matches.byBarcode.has(row.barcode)) {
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
          barcode_on_item: !row.barcode || itemBarcodes.codes(list[0]).includes(row.barcode),
        };
      } else if (row.name && matches.byName.has(normalizeName(row.name))) {
        const list = matches.byName.get(normalizeName(row.name));
        match = {
          strategy: 'name',
          item_id: String(list[0]._id),
          item_name: itemBarcodes.label(list[0]),
          ambiguous: list.length > 1,
          barcode_on_item: !row.barcode || itemBarcodes.codes(list[0]).includes(row.barcode),
        };
      }
    }

    /* Missing references are needs-review, never a guess. */
    const refs = {};
    for (const field of ['category', 'unit', 'tax']) {
      const spec = intakeReferences.REFERENCE_SPECS[field];
      const resolved = await resolveReference(
        db,
        spec.collection,
        row[field],
        context,
        spec.nameFields
      );
      refs[field] = resolved;
      if (resolved.status === 'missing') {
        warnings.push({
          field,
          message:
            'No ' + field + ' named "' + resolved.name + '" exists - choose one or create it.',
        });
      }
      if (resolved.status === 'ambiguous') {
        warnings.push({
          field,
          message:
            'More than one active ' +
            field +
            ' is named "' +
            resolved.name +
            '" - merge or rename one in the owning module first.',
        });
      }
    }

    let status;
    if (errors.length) {
      status = 'error';
    } else if (match.strategy === 'conflict') {
      status = 'needs-review';
      warnings.push({
        field: 'barcode',
        message:
          'The barcode belongs to "' +
          (match.conflict ? match.conflict.barcode_item_name : '') +
          '" but the SKU belongs to "' +
          (match.conflict ? match.conflict.sku_item_name : '') +
          '" - choose which item this row really is, or fix the pasted codes.',
      });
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
      if (row.barcode && match.barcode_on_item === false) {
        warnings.push({
          field: 'barcode',
          message:
            'This barcode is not on the matched item yet - confirming attaches it as an alternate barcode.',
        });
      }
    } else if (
      match.strategy === 'sku' &&
      !match.ambiguous &&
      row.barcode &&
      match.barcode_on_item === false
    ) {
      /* Packaging change or different product - never merge silently. */
      status = 'needs-review';
      warnings.push({
        field: 'barcode',
        message:
          'The SKU matches an existing item, but this barcode is not on it - confirm the same product to attach the barcode, or create a new item.',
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
        ['missing', 'ambiguous'].includes(refs.category.status) ||
        ['missing', 'ambiguous'].includes(refs.unit.status) ||
        ['missing', 'ambiguous'].includes(refs.tax.status)
      ) {
        status = 'needs-review';
      }
    } else {
      status = 'create-item';
    }

    /* A create-item row needs a selling price because the catalog batch
       service rejects a blank one; the review must reject it too rather than
       fail mid-commit. Rows using an existing item already carry their price. */
    if (
      status === 'create-item' &&
      (row.selling_price == null || !Number.isFinite(row.selling_price) || row.selling_price < 0)
    ) {
      errors.push({ field: 'selling_price', message: MESSAGES.price });
      status = 'error';
    }

    fingerprint[row.row_key] =
      status +
      ':' +
      (match.item_id || '') +
      ':' +
      ['category', 'unit', 'tax']
        .map((field) => refs[field].status + '=' + (refs[field].id || ''))
        .join(',');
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
  /* Lazy so this service can be tested with the contract mocked. */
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
  /* A purchase order cannot exist without a supplier, so a blank or unknown
     one stops the commit before anything is written. Blank row references
     (category/unit/tax/SKU) stay valid and simply mean "unspecified". */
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
      code: reviewed.supplier.status === 'mismatch' ? 'supplier-mismatch' : 'supplier-missing',
    };
  }

  const wall = scopeWall(context);
  const itemsCollection = db.collection('items');
  const ordersCollection = db.collection('purchase_orders');
  const batchId = reviewed.batch_id;
  const rowsResult = [];
  const completed = [];
  const pendingAttachments = [];
  const mergeWrittenRows = async () => {
    const written = await itemsCollection
      .find(
        { intake_batch_id: batchId, ...wall },
        { projection: { intake_row_key: 1, itemid: 1, barcode_id: 1 } }
      )
      .toArray();
    for (const item of written) {
      const rowKey = String(item.intake_row_key || '');
      if (!rowKey) continue;
      const prior = rowsResult.find((row) => row.row_key === rowKey);
      const truthful = {
        row_key: rowKey,
        status: 'existing',
        item_id: String(item._id),
        itemid: item.itemid,
        barcode_id: item.barcode_id,
      };
      if (prior) Object.assign(prior, truthful, { errors: [] });
      else rowsResult.push(truthful);
      if (!completed.includes(rowKey)) completed.push(rowKey);
    }
  };

  const createInputFor = (r) => ({
    row_key: r.row_key,
    name: r.normalized.name,
    sku: r.normalized.sku,
    sku_generation_receipt: r.normalized.sku_generation_receipt,
    barcode: r.normalized.barcode,
    alternate_barcodes: [],
    selling_price: r.normalized.selling_price,
    cost_price: r.normalized.cost_price,
    mrp_price: r.normalized.mrp_price,
    category: r.references.category.id || r.normalized.category,
    unit: r.references.unit.id || r.normalized.unit,
    tax: r.references.tax.id || r.normalized.tax,
    supplier: reviewed.supplier.id || reviewed.supplier.name,
    item_type: r.normalized.item_type,
    attributes: r.normalized.attributes,
    brand: (r.normalized.attributes || {}).brand || '',
    generate: r.normalized.generate,
  });

  return itemBarcodes.withWriteLock(context, async () => {
    let order = await ordersCollection.findOne({ intake_batch_id: batchId, ...wall });
    if (order && order.intake_review_token !== reviewed.review_token) {
      return {
        ok: false,
        code: 'batch-already-committed',
        error:
          'This batch already wrote its purchase order. Start a new batch instead of changing it.',
        purchase_order: { id: String(order._id || order.id), po_id: order.po_id || null },
      };
    }
    const itemIdByRow = {};

    try {
      for (const row of reviewed.rows) {
        /* batch/row key is the idempotency key: a retried commit never double-creates. */
        const reuse = await itemsCollection.findOne({
          intake_batch_id: batchId,
          intake_row_key: row.row_key,
          ...wall,
        });
        if (reuse) {
          const fingerprintService = itemIntake.rowFingerprint
            ? itemIntake
            : require('./item-intake-batches');
          const fingerprint = fingerprintService.rowFingerprint(createInputFor(row), null);
          if (
            fingerprint &&
            reuse.intake_row_fingerprint &&
            reuse.intake_row_fingerprint !== fingerprint
          ) {
            await mergeWrittenRows();
            const changed = rowsResult.find((entry) => entry.row_key === row.row_key);
            if (changed) {
              changed.errors = [
                {
                  field: 'write',
                  message:
                    'This row was already written with different reviewed content. Completed intake rows cannot be edited in place.',
                },
              ];
            }
            return {
              ok: false,
              code: 'written-row-changed',
              error:
                'A row already written in this batch was changed. Restore the reviewed values and commit again, or finish the batch before correcting the catalog item.',
              completed_row_keys: completed,
              rows: rowsResult,
            };
          }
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
          /* Attach scanned codes as ALTERNATES only, and only for rows the
             operator explicitly reviewed as attachments; a plain use-existing
             never attaches. */
          let alreadyAttached = true;
          if (row.status === 'attach-existing') {
            const target = await itemsCollection.findOne({ _id: targetId, ...wallFilter(wall) });
            if (!target) {
              throw Object.assign(new Error('Row ' + row.row_key + ': item not found.'), {
                intakePartial: true,
              });
            }
            const code = row.normalized.barcode;
            /* A primary manufacturer barcode is never overwritten in this flow. */
            alreadyAttached = !code || itemBarcodes.codes(target).includes(code);
            if (code && !alreadyAttached) {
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
              pendingAttachments.push({ rowKey: row.row_key, targetId: target._id, code });
            }
          }
          itemIdByRow[row.row_key] = String(targetId);
          rowsResult.push({ row_key: row.row_key, status: 'existing', item_id: String(targetId) });
          if (row.status === 'attach-existing' && alreadyAttached) completed.push(row.row_key);
        }
      }

      const toCreate = reviewed.rows.filter(
        (r) => r.status === 'create-item' && !itemIdByRow[r.row_key]
      );
      if (toCreate.length) {
        const createRows = toCreate.map(createInputFor);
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
        if (
          created.status === 'partial-failure' ||
          (created.rows || []).some((r) => r.status === 'rejected')
        ) {
          await mergeWrittenRows();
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

      for (const attachment of pendingAttachments) {
        const attached = await itemsCollection.updateOne(
          { _id: attachment.targetId, ...wallFilter(wall) },
          { $addToSet: { barcodes: attachment.code }, $set: { updated_date: new Date() } }
        );
        if (!attached.matchedCount) {
          throw Object.assign(new Error('Row ' + attachment.rowKey + ': item not found.'), {
            intakePartial: true,
          });
        }
        if (!completed.includes(attachment.rowKey)) completed.push(attachment.rowKey);
      }

      /* Exactly one purchase order per batch, created through the ordinary
         repository. */
      if (!order) {
        const PurchaseOrderRepository =
          deps.orderRepository || require('../repositories/purchase-order.repository');
        const repository =
          typeof PurchaseOrderRepository === 'function'
            ? new PurchaseOrderRepository()
            : PurchaseOrderRepository;
        /* Snapshot the barcode from the written/matched items, not the pasted
           row: a generated barcode is blank on the normalized row. */
        const lineItemIds = [
          ...new Set(
            Object.values(itemIdByRow)
              .map((id) => objectIdOrNull(id))
              .filter(Boolean)
          ),
        ];
        const lineItems = lineItemIds.length
          ? await itemsCollection
              .find({ _id: { $in: lineItemIds }, ...wallFilter(wall) })
              .project({ barcode_id: 1, name: 1 })
              .toArray()
          : [];
        const lineItemById = {};
        for (const it of lineItems) lineItemById[String(it._id)] = it;
        const lines = reviewed.rows.map((r) => {
          const lineItem = lineItemById[itemIdByRow[r.row_key]] || {};
          return {
            item_id: itemIdByRow[r.row_key],
            item_name: r.normalized.name || r.match.item_name,
            barcode_id: lineItem.barcode_id || r.normalized.barcode,
            qty_ordered: r.normalized.quantity,
            unit_cost: r.normalized.cost_price || 0,
            intake_row_key: r.row_key,
          };
        });
        const result = await repository.upsertOrder(
          {
            supplier_id: reviewed.supplier.id,
            supplier_name: reviewed.supplier.name,
            expected_date: reviewed.canonical.expected_date || null,
            notes: reviewed.canonical.notes,
            status: 'ordered',
            intake_batch_id: batchId,
            intake_review_token: reviewed.review_token,
            items: lines,
          },
          '',
          context
        );
        if (!result.status) {
          if (
            result.code === 'duplicate-key' &&
            result.keyValue &&
            result.keyValue.intake_batch_id === batchId
          ) {
            const competing = await ordersCollection.findOne({ intake_batch_id: batchId, ...wall });
            if (competing && competing.intake_review_token === reviewed.review_token) {
              order = competing;
            } else if (competing) {
              return {
                ok: false,
                code: 'batch-already-committed',
                error:
                  'This batch already wrote its purchase order. Start a new batch instead of changing it.',
                purchase_order: {
                  id: String(competing._id || competing.id),
                  po_id: competing.po_id || null,
                },
              };
            }
          }
          if (!order) {
            throw Object.assign(
              new Error(result.message || 'The purchase order could not be saved.'),
              {
                intakePartial: true,
              }
            );
          }
        } else {
          order = { _id: result.data.id, po_id: result.data.po_id };
        }
      }

      const orderId = String(order._id || order.id);
      /*
       * receive_now: the receiving write path has no batch-level idempotency
       * key, so creating a receiving here could double-count stock on a
       * retried commit. The operator is routed into normal receiving instead.
       */
      const response = {
        ok: true,
        batch_id: batchId,
        purchase_order: { id: orderId, po_id: order.po_id || null },
        receiving: null,
        receive_now: reviewed.canonical.receive_now === true,
        receive_now_status:
          reviewed.canonical.receive_now === true ? 'manual-receiving-required' : 'not-requested',
        /* Rows stay in intake order so printed labels match the numbered
           physical pieces; creation runs after attachment, which can
           otherwise reorder rowsResult. */
        rows: reviewed.rows
          .map((reviewedRow) =>
            rowsResult.find((resultRow) => resultRow.row_key === reviewedRow.row_key)
          )
          .filter(Boolean),
      };
      return response;
    } catch (error) {
      /* Once the write section is entered, an untagged database/runtime failure
         is ambiguous too: report the rows the database can prove were written
         so the client does not treat a silent partial commit as a clean retry. */
      try {
        await mergeWrittenRows();
      } catch (_) {
        /* The original failure remains authoritative when even recovery state cannot be read. */
      }
      return {
        ok: false,
        code: 'partial-failure',
        error: error && error.message ? error.message : 'The purchase intake commit failed.',
        completed_row_keys: completed,
        rows: rowsResult,
      };
    }
  });
}

function wallFilter(wall) {
  const filter = { del_status: { $nin: [1, '1', true] } };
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
