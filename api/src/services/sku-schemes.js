'use strict';

/*
 * Branch-owned SKU scheme resolution and generation.
 *
 * Scheme configuration syncs, but sequence lanes stay installation-local:
 * a synced incrementing counter would rewind numbers after offline
 * convergence. The embedded `next_seq` remains only as a mixed-version seed.
 * Generated values are collision-checked in the branch before use; offline
 * installations still cannot coordinate global uniqueness with each other.
 */

const { ObjectId } = require('mongodb');
const itemBarcodes = require('../utils/item-barcodes');
const internalIdentifiers = require('./internal-identifiers');
const {
  parseTemplate,
  validateTemplate,
  fragment,
  render,
  lengthWarning,
} = require('./sku-template');
const { COUNTERS_COLLECTION, allocateSequence, laneValues } = require('./sku-sequence-lanes');
const { stableSchemeId } = require('./sku-scheme-identity');
const { allowed, fail } = require('../utils/branch-access');

const COLLECTION = 'sku_schemes';
const MAX_ATTEMPTS = 25;

const objectId = (value) =>
  value instanceof ObjectId
    ? value
    : ObjectId.isValid(String(value))
      ? new ObjectId(String(value))
      : value;

function schemeWall(context) {
  return {
    license: objectId(context.licenseId || context.license),
    branch_id: objectId(context.branchId),
  };
}

function defaultTemplate() {
  let fallback = '{type}-{seq:4}';
  try {
    fallback = require('./business-catalog').catalog().defaultSkuScheme || fallback;
  } catch (e) {
    /* static seed data - absent in a partial checkout, never fatal */
  }
  return fallback;
}

const isDefaultScheme = (scheme) => !scheme.item_type && !scheme.subcategory_id;
const isDeleted = (scheme) => [1, '1', true].includes(scheme && scheme.del_status);
const activeScheme = (scheme) => scheme && scheme.active !== false && !isDeleted(scheme);
const notDeleted = { del_status: { $nin: [1, '1', true] } };
const normalizeTemplate = (template) => String(template || '').trim();

/* Only the business default is automatic; targeted rows are explicit overrides. */
async function seedSchemes(db, context) {
  const normalized = {
    licenseId: context.licenseId || context.license,
    branchId: context.branchId,
  };
  return itemBarcodes.withWriteLock(normalized, () => seedSchemesUnlocked(db, normalized));
}

async function seedSchemesUnlocked(db, context, template) {
  const wall = schemeWall(context);
  const schemes = db.collection(COLLECTION);
  const existing = await schemes.find({ ...wall, ...notDeleted }).toArray();
  let branchDefault = existing.find(isDefaultScheme);
  if (!branchDefault) {
    const doc = {
      _id: stableSchemeId(wall),
      ...wall,
      item_type: null,
      item_type_name: '',
      item_type_code: '',
      subcategory_id: null,
      subcategory_label: '',
      template: normalizeTemplate(template) || defaultTemplate(),
      next_seq: 1,
      active: true,
      seeded_by: 'sku-scheme-default',
      del_status: 0,
      created_date: new Date(),
      updated_date: new Date(),
    };
    try {
      const inserted = await schemes.insertOne(doc);
      branchDefault = { ...doc, _id: inserted.insertedId };
    } catch (error) {
      /* Deterministic identity makes a cross-process first-seed race a duplicate key. */
      if (!error || error.code !== 11000) throw error;
      branchDefault = await schemes.findOne({ ...wall, item_type: null, subcategory_id: null });
      if (!branchDefault) throw error;
    }
    existing.push(branchDefault);
  }
  return existing;
}

async function resolveScheme(db, context, itemType, schemes) {
  const wall = schemeWall(context);
  const rows =
    schemes ||
    (await db
      .collection(COLLECTION)
      .find({ ...wall, ...notDeleted })
      .toArray());
  const key = String(itemType || '');
  const typeDoc = key
    ? await db.collection('item_types').findOne({
        _id: objectId(key),
        ...wall,
        del_status: { $nin: [1, '1', true] },
      })
    : null;
  /* A tombstoned type must not leave its override active for callers holding old ids. */
  let scheme = typeDoc
    ? rows.find((s) => s.item_type && String(s.item_type) === key && activeScheme(s))
    : null;
  if (!scheme && typeDoc && typeDoc.subcategory_id) {
    scheme = rows.find(
      (s) =>
        !s.item_type &&
        String(s.subcategory_id || '') === String(typeDoc.subcategory_id) &&
        activeScheme(s)
    );
  }
  if (!scheme) scheme = rows.find((s) => isDefaultScheme(s) && activeScheme(s));
  return { scheme, typeDoc };
}

/* Batch-shaped so item-type listing does not query per row. */
function effectiveTemplates(types, schemes) {
  const byType = new Map();
  const bySubcategory = new Map();
  let branchDefault = null;
  for (const scheme of schemes || []) {
    if (!activeScheme(scheme)) continue;
    if (scheme.item_type) byType.set(String(scheme.item_type), scheme);
    else if (scheme.subcategory_id) bySubcategory.set(String(scheme.subcategory_id), scheme);
    else branchDefault = scheme;
  }
  return new Map(
    (types || []).map((type) => {
      const scheme =
        byType.get(String(type._id)) ||
        bySubcategory.get(String(type.subcategory_id || '')) ||
        branchDefault;
      return [String(type._id), scheme || null];
    })
  );
}

function presentScheme(scheme, laneNext) {
  const scope = scheme.item_type ? 'item-type' : scheme.subcategory_id ? 'subcategory' : 'default';
  return {
    id: String(scheme._id),
    scope,
    item_type: scheme.item_type || null,
    item_type_name: scheme.item_type_name || '',
    item_type_code: scheme.item_type_code || '',
    subcategory_id: scheme.subcategory_id || null,
    subcategory_label: scheme.subcategory_label || '',
    template: scheme.template,
    next_seq: laneNext != null ? laneNext : scheme.next_seq,
    active: scheme.active !== false,
  };
}

async function generateSku(db, context, { itemType, attributes } = {}) {
  const wall = schemeWall(context);
  const key = String(itemType || '');
  return itemBarcodes.withWriteLock(context, async () => {
    /* Resolve inside the lock so generation cannot use a just-replaced scheme. */
    const schemes = await seedSchemes(db, context);
    const resolved = await resolveScheme(db, context, key, schemes);
    let scheme = resolved.scheme;
    if (!scheme) {
      const error = new Error('No active SKU scheme exists for this item type or branch.');
      error.code = 'no-scheme';
      throw error;
    }

    /* An invalid override falls back to a valid default; an invalid default is unusable. */
    if (!validateTemplate(scheme.template).ok) {
      const fallback = schemes.find(
        (s) => isDefaultScheme(s) && activeScheme(s) && validateTemplate(s.template).ok
      );
      if (fallback && String(fallback._id) !== String(scheme._id)) {
        scheme = fallback;
      } else {
        const error = new Error(
          'The SKU scheme template for this item type is not usable - repair it in item settings before generating.'
        );
        error.code = 'scheme-invalid';
        throw error;
      }
    }

    /* The type supplies `{type}` even when a wider scheme supplies the template. */
    const typeDoc = resolved.typeDoc;
    const typeCode =
      (typeDoc && typeDoc.code) || (scheme.item_type === key ? scheme.item_type_code : '') || '';
    const collection = db.collection('items');

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const seq = await allocateSequence(db, wall, scheme);
      const sku = render(scheme.template, { typeCode, attributes, seq });
      if (!sku) continue;
      const clash = await internalIdentifiers.skuConflict(collection, sku, {
        branchId: objectId(context.branchId),
        licenseId: objectId(context.licenseId || context.license),
      });
      if (!clash) {
        const warnings = [];
        const long = lengthWarning(sku);
        if (long) warnings.push(long);
        return {
          sku,
          scheme_id: String(scheme._id),
          template: scheme.template,
          sequence: seq,
          warnings,
        };
      }
    }
    const error = new Error(
      `Could not find an unused SKU after ${MAX_ATTEMPTS} attempts - the scheme's sequence keeps landing on existing items.`
    );
    error.code = 'collision-exhausted';
    throw error;
  });
}

function validatedTemplateOrFail(template) {
  const clean = normalizeTemplate(template);
  const validation = validateTemplate(clean);
  if (!validation.ok) {
    fail('The SKU template is not usable: ' + validation.errors.join(' '));
  }
  return { clean, validation };
}

function subcategoryCatalogLabel(id) {
  try {
    const hit = require('./business-catalog').selectedSubcategories([id])[0];
    return hit ? hit.label || '' : '';
  } catch (e) {
    return '';
  }
}

const canRead = (user) => allowed(user, 'item', 'read');
const canGenerate = (user) => allowed(user, 'item', 'write');
/* Branch configuration writes use the existing branch-write matrix key. */
const canWrite = (user) => allowed(user, 'branch', 'write');

async function list(req) {
  if (!req.user || !canRead(req.user)) fail('Item permission is required.', 403);
  const c = await require('../utils/branch-access').context(req);
  const context = { branchId: c.branchId, licenseId: c.license };
  const wall = schemeWall(context);
  /* GETs must not perform checkpoint-visible configuration writes. */
  const schemes = await req.db
    .collection(COLLECTION)
    .find({ ...wall, ...notDeleted })
    .toArray();
  const lanes = await laneValues(req.db, wall, schemes);
  const presented = schemes
    .map((s) => presentScheme(s, lanes.get(String(s._id))))
    .sort((a, b) => {
      const rank = (s) => (s.scope === 'default' ? 0 : s.scope === 'subcategory' ? 1 : 2);
      return (
        rank(a) - rank(b) ||
        String(a.subcategory_label || a.item_type_name).localeCompare(
          String(b.subcategory_label || b.item_type_name)
        )
      );
    });
  const itemTypes = await req.db
    .collection('item_types')
    .find(
      { ...wall, del_status: { $nin: [1, '1', true] } },
      { projection: { name: 1, code: 1, subcategory_id: 1, subcategory_label: 1 } }
    )
    .sort({ subcategory_label: 1, name: 1 })
    .limit(1000)
    .toArray();
  return {
    schemes: presented,
    itemTypes: itemTypes.map((type) => ({
      id: String(type._id),
      name: type.name || '',
      code: type.code || '',
      subcategory_id: type.subcategory_id || '',
      subcategory_label: type.subcategory_label || '',
    })),
    defaultScheme:
      presented.find((s) => s.scope === 'default') ||
      presentScheme({
        _id: stableSchemeId(wall),
        item_type: null,
        subcategory_id: null,
        template: defaultTemplate(),
        next_seq: 1,
        active: true,
      }),
    canManage: canWrite(req.user),
  };
}

async function create(req) {
  if (!req.user || !canWrite(req.user)) {
    fail('An administrator must choose the SKU schemes.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const context = { branchId: c.branchId, licenseId: c.license };
  const wall = schemeWall(context);
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  const { clean: template, validation } = validatedTemplateOrFail(input.template);
  const itemType = String(input.item_type || '').trim();
  const subcategoryId = String(input.subcategory_id || '').trim();
  if ((itemType ? 1 : 0) + (subcategoryId ? 1 : 0) !== 1) {
    fail('Choose exactly one item type or subcategory for the override.');
  }
  const normalized = { licenseId: c.license, branchId: c.branchId };
  const doc = await itemBarcodes.withWriteLock(normalized, async () => {
    await seedSchemesUnlocked(req.db, normalized);
    const schemes = req.db.collection(COLLECTION);
    const branchDefault = await schemes.findOne({ ...wall, item_type: null, subcategory_id: null });
    if (branchDefault && normalizeTemplate(branchDefault.template) === template) {
      fail('This template is already the business default - no override is needed.', 409);
    }
    let insert;
    if (itemType) {
      if (!ObjectId.isValid(itemType)) fail('Choose a valid item type for the override.');
      const type = await req.db.collection('item_types').findOne({
        _id: new ObjectId(itemType),
        ...wall,
        del_status: { $nin: [1, '1', true] },
      });
      if (!type) fail('The item type was not found in this branch.', 404);
      const duplicate = await schemes.findOne({ ...wall, item_type: itemType });
      if (duplicate && !isDeleted(duplicate))
        fail('This item type already has a SKU scheme override.', 409);
      if (duplicate && isDeleted(duplicate)) {
        const revived = {
          template,
          active: input.active !== false,
          item_type_name: type.name || '',
          item_type_code: type.code || '',
          subcategory_label: type.subcategory_label || '',
          del_status: 0,
          updated_date: new Date(),
          updated_by: (req.user && (req.user.username || req.user.email)) || '',
        };
        await schemes.updateOne(
          { _id: duplicate._id },
          { $set: revived, $unset: { deleted_date: '', deleted_by: '' } }
        );
        return { ...duplicate, ...revived };
      }
      insert = {
        ...wall,
        item_type: itemType,
        item_type_name: type.name || '',
        item_type_code: type.code || '',
        subcategory_id: null,
        subcategory_label: type.subcategory_label || '',
      };
    } else {
      const type = await req.db.collection('item_types').findOne({
        ...wall,
        subcategory_id: subcategoryId,
        del_status: { $nin: [1, '1', true] },
      });
      if (!type) fail('The subcategory was not found in this branch.', 404);
      const duplicate = await schemes.findOne({
        ...wall,
        item_type: null,
        subcategory_id: subcategoryId,
      });
      if (duplicate && !isDeleted(duplicate))
        fail('This subcategory already has a SKU scheme override.', 409);
      if (duplicate && isDeleted(duplicate)) {
        const revived = {
          template,
          active: input.active !== false,
          subcategory_label: type.subcategory_label || subcategoryCatalogLabel(subcategoryId),
          del_status: 0,
          updated_date: new Date(),
          updated_by: (req.user && (req.user.username || req.user.email)) || '',
        };
        await schemes.updateOne(
          { _id: duplicate._id },
          { $set: revived, $unset: { deleted_date: '', deleted_by: '' } }
        );
        return { ...duplicate, ...revived };
      }
      insert = {
        ...wall,
        item_type: null,
        item_type_name: '',
        item_type_code: '',
        subcategory_id: subcategoryId,
        subcategory_label: type.subcategory_label || subcategoryCatalogLabel(subcategoryId),
      };
    }
    insert = {
      _id: stableSchemeId(wall, { itemType, subcategoryId }),
      ...insert,
      template,
      next_seq: 1,
      active: input.active !== false,
      seeded_by: 'manual-override',
      del_status: 0,
      created_date: new Date(),
      updated_date: new Date(),
      created_by: (req.user && (req.user.username || req.user.email)) || '',
      updated_by: (req.user && (req.user.username || req.user.email)) || '',
    };
    try {
      const inserted = await schemes.insertOne(insert);
      return { ...insert, _id: inserted.insertedId };
    } catch (error) {
      if (error && error.code === 11000) fail('That SKU scheme override already exists.', 409);
      throw error;
    }
  });
  return { scheme: presentScheme(doc), warnings: validation.warnings };
}

async function update(req) {
  if (!req.user || !canWrite(req.user)) {
    fail('An administrator must choose the SKU schemes.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const wall = schemeWall({ branchId: c.branchId, licenseId: c.license });
  const id = objectId(req.params && req.params.id);
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  const template = String(input.template == null ? '' : input.template).trim();
  const validation = validateTemplate(template);
  if (!validation.ok) {
    fail('The SKU template is not usable: ' + validation.errors.join(' '));
  }
  const normalized = { licenseId: c.license, branchId: c.branchId };
  const doc = await itemBarcodes.withWriteLock(normalized, async () => {
    const schemes = req.db.collection(COLLECTION);
    let existing = await schemes.findOne({ _id: id, ...wall, ...notDeleted });
    if (!existing || !existing._id) {
      /* PUT may materialize only the deterministic default already presented by GET. */
      const virtualDefaultId = stableSchemeId(wall);
      if (String(id) !== String(virtualDefaultId)) {
        fail('The SKU scheme was not found in this branch.', 404);
      }
      const now = new Date();
      existing = {
        _id: virtualDefaultId,
        ...wall,
        item_type: null,
        item_type_name: '',
        item_type_code: '',
        subcategory_id: null,
        subcategory_label: '',
        template,
        next_seq: 1,
        active: input.active !== false,
        seeded_by: 'settings-default',
        del_status: 0,
        created_date: now,
        updated_date: now,
        created_by: (req.user && (req.user.username || req.user.email)) || '',
        updated_by: (req.user && (req.user.username || req.user.email)) || '',
      };
      try {
        await schemes.insertOne(existing);
        return existing;
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
        existing = await schemes.findOne({ _id: virtualDefaultId, ...wall, ...notDeleted });
        if (!existing) throw error;
      }
    }
    if (!isDefaultScheme(existing)) {
      const branchDefault = await schemes.findOne({
        ...wall,
        item_type: null,
        subcategory_id: null,
      });
      if (branchDefault && normalizeTemplate(branchDefault.template) === template) {
        fail(
          'This template is already the business default - deactivate the override instead of duplicating the default.',
          409
        );
      }
    }
    const result = await schemes.findOneAndUpdate(
      { _id: id, ...wall },
      {
        $set: {
          template,
          active: input.active !== false,
          updated_date: new Date(),
          updated_by: (req.user && (req.user.username || req.user.email)) || '',
        },
      },
      { returnDocument: 'after' }
    );
    return result && (result.value || result);
  });
  if (!doc || !doc._id) fail('The SKU scheme was not found in this branch.', 404);
  return { scheme: presentScheme(doc), warnings: validation.warnings };
}

async function foldSequenceLane(db, wall, sourceScheme, inheritedScheme) {
  if (!inheritedScheme) return;
  const counters = db.collection(COUNTERS_COLLECTION);
  const laneKey = { license: wall.license, branch_id: wall.branch_id, scheme_id: sourceScheme._id };
  const doomedLane = await counters.findOne(laneKey);
  const highWater = Math.max(
    Number(doomedLane && doomedLane.next_seq) || 0,
    Number(sourceScheme.next_seq) || 1
  );
  const inheritedKey = {
    license: wall.license,
    branch_id: wall.branch_id,
    scheme_id: inheritedScheme._id,
  };
  const inheritedLane = await counters.findOne(inheritedKey);
  if (!inheritedLane) {
    await counters.insertOne({
      ...inheritedKey,
      next_seq: Math.max(highWater, Number(inheritedScheme.next_seq) || 1),
      seeded_from: 'override-removal',
      created_date: new Date(),
    });
  } else if ((Number(inheritedLane.next_seq) || 1) < highWater) {
    await counters.updateOne(inheritedKey, {
      $set: { next_seq: highWater, updated_date: new Date() },
    });
  }
}

/*
 * Override removal folds its sequence high-water mark into the inheriting
 * lane so the fallback scheme does not reissue numbers already used here.
 */
async function remove(req) {
  if (!req.user || !canWrite(req.user)) {
    fail('An administrator must choose the SKU schemes.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const wall = schemeWall({ branchId: c.branchId, licenseId: c.license });
  const id = objectId(req.params && req.params.id);
  const normalized = { licenseId: c.license, branchId: c.branchId };
  const removed = await itemBarcodes.withWriteLock(normalized, async () => {
    const schemes = req.db.collection(COLLECTION);
    const existing = await schemes.findOne({ _id: id, ...wall, ...notDeleted });
    if (!existing || !existing._id) fail('The SKU scheme was not found in this branch.', 404);
    if (isDefaultScheme(existing)) {
      fail(
        'The business default cannot be removed - generation needs exactly one. Deactivate it or edit its template instead.',
        409
      );
    }
    const branchDefault = await schemes.findOne({ ...wall, item_type: null, subcategory_id: null });
    let inheritedScheme = branchDefault;
    if (existing.item_type) {
      const type = await req.db.collection('item_types').findOne({
        _id: objectId(existing.item_type),
        ...wall,
        del_status: { $nin: [1, '1', true] },
      });
      if (type && type.subcategory_id) {
        inheritedScheme =
          (await schemes.findOne({
            ...wall,
            item_type: null,
            subcategory_id: type.subcategory_id,
            active: { $ne: false },
            ...notDeleted,
          })) || branchDefault;
      }
    }
    await foldSequenceLane(req.db, wall, existing, inheritedScheme);
    const now = new Date();
    await schemes.updateOne(
      { _id: existing._id },
      {
        $set: {
          del_status: 1,
          active: false,
          deleted_date: now,
          deleted_by: (req.user && (req.user.username || req.user.email)) || '',
          updated_date: now,
          updated_by: (req.user && (req.user.username || req.user.email)) || '',
        },
      }
    );
    return { ...existing, del_status: 1, active: false };
  });
  return { removed: presentScheme(removed) };
}

async function configureBusinessSchemes(db, context, input, actor) {
  const normalized = {
    licenseId: context.licenseId || context.license,
    branchId: context.branchId,
  };
  const wall = schemeWall(normalized);
  const by = actor || 'setup';
  return itemBarcodes.withWriteLock(normalized, async () => {
    const schemes = db.collection(COLLECTION);
    const now = new Date();
    const defaultInput =
      input && typeof input.defaultTemplate === 'string' ? input.defaultTemplate : '';
    const defaultTemplateValue = validatedTemplateOrFail(defaultInput || defaultTemplate()).clean;
    const defaultId = stableSchemeId(wall);
    let branchDefault = await schemes.findOne({ _id: defaultId, ...wall });
    if (!branchDefault) {
      branchDefault = {
        _id: defaultId,
        ...wall,
        item_type: null,
        item_type_name: '',
        item_type_code: '',
        subcategory_id: null,
        subcategory_label: '',
        template: defaultTemplateValue,
        next_seq: 1,
        active: true,
        seeded_by: 'setup-wizard',
        del_status: 0,
        created_date: now,
        updated_date: now,
        created_by: by,
        updated_by: by,
      };
      try {
        await schemes.insertOne(branchDefault);
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
        branchDefault = await schemes.findOne({ _id: defaultId, ...wall });
        if (!branchDefault) throw error;
      }
    }
    if (
      normalizeTemplate(branchDefault.template) !== defaultTemplateValue ||
      !activeScheme(branchDefault)
    ) {
      await schemes.updateOne(
        { _id: defaultId, ...wall },
        {
          $set: {
            template: defaultTemplateValue,
            active: true,
            del_status: 0,
            updated_date: new Date(),
            updated_by: by,
          },
          $unset: { deleted_date: '', deleted_by: '' },
        }
      );
      branchDefault = {
        ...branchDefault,
        template: defaultTemplateValue,
        active: true,
        del_status: 0,
      };
    }

    const overrideInput =
      input && typeof input.overrides === 'object' && input.overrides ? input.overrides : {};
    const desired = new Map();
    for (const [subcategoryId, templateValue] of Object.entries(overrideInput)) {
      const id = String(subcategoryId || '').trim();
      if (!id) continue;
      const { clean } = validatedTemplateOrFail(templateValue);
      desired.set(id, { template: clean });
    }

    const written = [];
    for (const [subcategoryId, entry] of desired) {
      const type = await db.collection('item_types').findOne({
        ...wall,
        subcategory_id: subcategoryId,
        del_status: { $nin: [1, '1', true] },
      });
      if (!type) {
        const error = new Error(`The subcategory was not found in this branch: ${subcategoryId}`);
        error.code = 'unknown-subcategory';
        throw error;
      }
      const id = stableSchemeId(wall, { subcategoryId });
      const base = {
        ...wall,
        item_type: null,
        item_type_name: '',
        item_type_code: '',
        subcategory_id: subcategoryId,
        subcategory_label: type.subcategory_label || subcategoryCatalogLabel(subcategoryId),
      };
      const existing = await schemes.findOne({ _id: id, ...wall });
      if (!existing) {
        const doc = {
          _id: id,
          ...base,
          template: entry.template,
          next_seq: 1,
          active: true,
          seeded_by: 'setup-wizard',
          del_status: 0,
          created_date: new Date(),
          updated_date: new Date(),
          created_by: by,
          updated_by: by,
        };
        try {
          await schemes.insertOne(doc);
        } catch (error) {
          if (!error || error.code !== 11000) throw error;
        }
      }
      const current = existing || (await schemes.findOne({ _id: id, ...wall }));
      if (!current) throw new Error('The SKU scheme override could not be written.');
      if (
        normalizeTemplate(current.template) !== entry.template ||
        !activeScheme(current) ||
        current.subcategory_label !== base.subcategory_label
      ) {
        await schemes.updateOne(
          { _id: id, ...wall },
          {
            $set: {
              template: entry.template,
              active: true,
              del_status: 0,
              subcategory_label: base.subcategory_label,
              updated_date: new Date(),
              updated_by: by,
            },
            $unset: { deleted_date: '', deleted_by: '' },
          }
        );
      }
      written.push({ ...current, ...base, template: entry.template, active: true, del_status: 0 });
    }

    const stale = await schemes
      .find({
        ...wall,
        item_type: null,
        subcategory_id: { $ne: null },
        seeded_by: 'setup-wizard',
        ...notDeleted,
      })
      .toArray();
    for (const scheme of stale) {
      if (desired.has(String(scheme.subcategory_id))) continue;
      await foldSequenceLane(db, wall, scheme, branchDefault);
      await schemes.updateOne(
        { _id: scheme._id, ...wall },
        {
          $set: {
            del_status: 1,
            active: false,
            deleted_date: new Date(),
            deleted_by: by,
            updated_date: new Date(),
            updated_by: by,
          },
        }
      );
    }

    return {
      defaultScheme: { ...branchDefault, template: defaultTemplateValue },
      overrides: written,
    };
  });
}

async function generate(req) {
  if (!req.user || !canGenerate(req.user)) {
    fail('Item write permission is required to generate SKUs.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const setting = require('./internal-identifiers').normalizeSetting(
    c.branch && c.branch.inventory_internal_identifiers
  );
  if (!setting.enabled || !setting.generate_sku) {
    fail('Internal SKU generation is not enabled for this branch.', 403);
  }
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  const attributes =
    input.attributes && typeof input.attributes === 'object' && !Array.isArray(input.attributes)
      ? Object.fromEntries(
          Object.entries(input.attributes)
            .slice(0, 20)
            .map(([key, value]) => [
              String(key || '')
                .toLowerCase()
                .slice(0, 40),
              String(value == null ? '' : value).slice(0, 60),
            ])
            .filter(([key]) => key)
        )
      : {};
  if (String(input.sku || '').trim()) {
    fail('A typed SKU is never overwritten - generation fills blank fields only.', 400);
  }
  const generated = await generateSku(
    req.db,
    { branchId: c.branchId, licenseId: c.license, userName: (req.user && req.user.username) || '' },
    { itemType: input.item_type, attributes }
  );
  return {
    ...generated,
    receipt: require('../utils/sku-generation-token').signSkuGeneration({
      licenseId: c.license,
      branchId: c.branchId,
      sku: generated.sku,
      schemeId: generated.scheme_id,
      sequence: generated.sequence,
    }),
  };
}

module.exports = {
  COLLECTION,
  COUNTERS_COLLECTION,
  allocateSequence,
  parseTemplate,
  validateTemplate,
  fragment,
  render,
  defaultTemplate,
  stableSchemeId,
  seedSchemes,
  configureBusinessSchemes,
  resolveScheme,
  effectiveTemplates,
  generateSku,
  generate,
  list,
  create,
  update,
  remove,
};
