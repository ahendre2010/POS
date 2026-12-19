'use strict';

/*
 * Scheme-driven SKU generation (retail-onboarding design §3).
 *
 * A SKU scheme is a branch-scoped template of typed segments, e.g.
 * `{type}-{brand}-{colour}-{size}-{seq:3}`. One business default
 * (`item_type` and `subcategory_id` both null) serves the whole branch;
 * explicit item-type or subcategory rows are the exceptions and win before
 * the default. The sequence is per-scheme atomic server-side so two operators on one
 * installation never hand out the same number, and the generated value is
 * checked against branch-scoped SKU uniqueness before it is returned.
 *
 * The endpoint only ever SUGGESTS: it supplies a blank item field and the
 * operator can edit the result. Nothing here writes an item.
 *
 * SYNC SHAPE (see api/src/sync/collections.json):
 * the scheme document - license, branch, logical target, template, active
 * flag - is shared business data and syncs. New rows carry deterministic
 * logical-target ids so the same override created offline on two machines
 * converges as one document. The sequence counter does NOT. A synced
 * `next_seq` is a last-writer-wins integer: two installations allocating
 * offline both win their own write, one clobbered update is lost on sync,
 * and the loser re-hands numbers it already used. So the counter lives in
 * the installation-local `sku_scheme_counters` lane collection, one lane per
 * scheme per installation, and allocation increments only the local lane.
 *
 * That split does NOT make cross-installation collisions impossible - two
 * tills offline at once can still render the same number from the same
 * template, because neither can see the other's items. Correctness there is
 * exactly what it always was: the branch-scoped uniqueness check inside
 * generation (a collision burns the number and retries) on the writing
 * installation. Cross-offline convergence still has no automatic duplicate
 * SKU arbiter; this slice states that boundary honestly instead of claiming
 * reconciliation it does not have. What the split removes is the certain,
 * systematic re-collision that a synced counter guaranteed on every
 * convergence. Gaps in a sequence cost nothing; a duplicated SKU costs a
 * miscounted shelf.
 *
 * The legacy embedded `next_seq` field is still written on new scheme docs
 * (mixed-version installations read it) and serves once as the seed value
 * of the local lane (migration 005). After seeding it is never incremented
 * by this version and syncs as inert template data.
 *
 * Template rules from the benchmark: uppercase letters/digits/dashes only;
 * letters O and I are dropped from attribute-derived fragments because
 * digits 0 and 1 legitimately appear in sizes and sequences and a printed
 * tag must never make a person guess which they are looking at; a rendered
 * SKU beyond 16 characters earns a warning, not an error.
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

/* -------------------------------------------------------------- schemes  */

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

/*
 * Only the business default is automatic. Item-type and subcategory rows are
 * explicit overrides: seeding every catalog type would recreate exactly the
 * forest of redundant copies this ownership model exists to remove.
 *
 * The check-then-insert runs inside the license-scoped write lock so
 * concurrent first generations cannot insert duplicate defaults. The lock is
 * re-entrant within a wider locked operation, so generation can compose
 * seeding and allocation.
 */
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
      /* A second API process sharing this database can win the same first
         seed despite the process-local write lock. Deterministic identity
         makes that a duplicate-key race, not a second logical default. */
      if (!error || error.code !== 11000) throw error;
      branchDefault = await schemes.findOne({ ...wall, item_type: null, subcategory_id: null });
      if (!branchDefault) throw error;
    }
    existing.push(branchDefault);
  }
  return existing;
}

/* Resolve the one scheme that governs a type: explicit item-type override,
   then the type's subcategory override, then the business default. */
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
  /* An override is authority only while its item type is alive. Tombstoning
     an unused type must not let a stale override keep shaping later items
     merely because a caller still has the old id. */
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

/* Effective templates for a list of item types, using the same precedence as
   generation. Kept batch-shaped so setup/item-types does not query per row. */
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

/* ------------------------------------------------------------ generation */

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

/*
 * Allocate the sequence and render inside the shared license-scoped write
 * lock - the same ordering an item import or save observes - then prove
 * branch-scoped uniqueness before accepting a value. A
 * collision burns the sequence number and tries again: gaps in a sequence
 * cost nothing, a duplicated SKU costs a miscounted shelf.
 */
async function generateSku(db, context, { itemType, attributes } = {}) {
  const wall = schemeWall(context);
  const key = String(itemType || '');
  return itemBarcodes.withWriteLock(context, async () => {
    /* Resolution, template validation, lane allocation and uniqueness all
       read inside the same write ordering used by scheme settings and item
       writes. Resolving before the lock could mint a value from a scheme an
       administrator had just deactivated or replaced. */
    const schemes = await seedSchemes(db, context);
    const resolved = await resolveScheme(db, context, key, schemes);
    let scheme = resolved.scheme;
    if (!scheme) {
      const error = new Error('No active SKU scheme exists for this item type or branch.');
      error.code = 'no-scheme';
      throw error;
    }

    /* A stored template that fails current validation can never mint honest
       SKUs - one without a {seq} segment hands every item the same code.
       If an unreleased or hand-edited row like that exists, an invalid
       override must not win over a valid default, and an invalid default is a
       hard error rather than a colliding render. */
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

    /* The type's code is read off the type being generated for, even when the
       business default or a wider subcategory override is what renders: a rice
       type without its own scheme still earns its RIC prefix. */
    const typeDoc = resolved.typeDoc;
    const typeCode =
      (typeDoc && typeDoc.code) || (scheme.item_type === key ? scheme.item_type_code : '') || '';
    const collection = db.collection('items');

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      /* The sequence comes from the installation-local lane, never from the
         synced scheme document - see the module header for why. */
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

/* ------------------------------------------------------ configuration */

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

async function upsertSubcategoryOverrideUnlocked(db, wall, subcategoryId, template, seededBy) {
  const schemes = db.collection(COLLECTION);
  const existing = await schemes.findOne({
    ...wall,
    item_type: null,
    subcategory_id: subcategoryId,
  });
  if (existing) {
    await schemes.updateOne(
      { _id: existing._id },
      {
        $set: { template, active: true, del_status: 0, updated_date: new Date() },
        $unset: { deleted_date: '', deleted_by: '' },
      }
    );
    return { ...existing, template, active: true };
  }
  const type = await db.collection('item_types').findOne({
    ...wall,
    subcategory_id: subcategoryId,
    del_status: { $nin: [1, '1', true] },
  });
  const doc = {
    _id: stableSchemeId(wall, { subcategoryId }),
    ...wall,
    item_type: null,
    item_type_name: '',
    item_type_code: '',
    subcategory_id: subcategoryId,
    subcategory_label:
      (type && (type.subcategory_label || type.subcategory_id)) ||
      subcategoryCatalogLabel(subcategoryId),
    template,
    next_seq: 1,
    active: true,
    seeded_by: seededBy || 'subcategory-override',
    del_status: 0,
    created_date: new Date(),
    updated_date: new Date(),
  };
  const inserted = await schemes.insertOne(doc);
  return { ...doc, _id: inserted.insertedId };
}

/*
 * One business default plus any explicit subcategory exceptions.
 * A requested override identical to the default is not written: sameness is
 * precisely what the default owns. The function is idempotent so a settings
 * save can replay safely.
 */
async function configureBusinessSchemes(
  db,
  context,
  { defaultTemplate: template, overrides } = {}
) {
  const normalized = {
    licenseId: context.licenseId || context.license,
    branchId: context.branchId,
  };
  return itemBarcodes.withWriteLock(normalized, async () => {
    const wall = schemeWall(normalized);
    const cleanDefault = template ? validatedTemplateOrFail(template).clean : '';
    const rows = await seedSchemesUnlocked(db, normalized, cleanDefault);
    let branchDefault = rows.find(isDefaultScheme);
    if (cleanDefault && normalizeTemplate(branchDefault.template) !== cleanDefault) {
      await db
        .collection(COLLECTION)
        .updateOne(
          { _id: branchDefault._id },
          { $set: { template: cleanDefault, active: true, updated_date: new Date() } }
        );
      branchDefault = { ...branchDefault, template: cleanDefault, active: true };
    }
    const written = [];
    for (const [subcategoryId, raw] of Object.entries(overrides || {})) {
      const clean = normalizeTemplate(raw);
      if (!clean) continue;
      validatedTemplateOrFail(clean);
      if (clean === normalizeTemplate(branchDefault.template)) continue;
      written.push(
        await upsertSubcategoryOverrideUnlocked(
          db,
          wall,
          String(subcategoryId),
          clean,
          'settings-override'
        )
      );
    }
    return { defaultScheme: branchDefault, overrides: written };
  });
}

/* --------------------------------------------------------------- routes */

const canRead = (user) => allowed(user, 'item', 'read');
const canGenerate = (user) => allowed(user, 'item', 'write');
/* Schemes are branch settings, and the matrix has no 'setting'/'settings'
   module - a key that does not exist in roles.constants grants nothing, so
   the old 'setting' check silently refused every non-owner. Branch
   configuration writes in this codebase (branches.controller,
   catalogue-sharing) guard on 'branch' write; this does the same. */
const canWrite = (user) => allowed(user, 'branch', 'write');

async function list(req) {
  if (!req.user || !canRead(req.user)) fail('Item permission is required.', 403);
  const c = await require('../utils/branch-access').context(req);
  const context = { branchId: c.branchId, licenseId: c.license };
  const wall = schemeWall(context);
  /* Reads do not lazily write configuration: migration 005 creates the
     default before the API serves production traffic, while generation and
     explicit saves still self-seed inside their write paths. A GET must stay
     retry/cache safe and must not become a checkpoint-visible write. */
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

/* Add one explicit exception. The default itself already exists through
   seeding; creation is only for item-type or subcategory overrides. */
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
  /* Constant text is uppercased at render time, so the stored template keeps
     the lowercase segment names the parser keys on. */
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
      /* A branch that has never seeded/generated still needs an explicit
         settings save path. GET presents the deterministic default virtually
         without writing; this PUT is the operator's write that materializes
         exactly that row. No other missing id may be invented. */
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

/*
 * Remove one explicit override. The business default is the one row that
 * can never go away - exactly one must exist for generation to fall back
 * to - so it is refused with the honest alternative: deactivate it. Before
 * the row goes, its sequence high-water mark is folded into the local lane
 * of the scheme that governs the type afterwards (its subcategory override
 * when one exists, otherwise the business default). Where the templates
 * overlap a reused number is a duplicated SKU on two different products.
 * Gaps cost nothing; collisions cost a shelf.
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
    if (inheritedScheme) {
      const counters = req.db.collection(COUNTERS_COLLECTION);
      const laneKey = { license: wall.license, branch_id: wall.branch_id, scheme_id: existing._id };
      const doomedLane = await counters.findOne(laneKey);
      const highWater = Math.max(
        Number(doomedLane && doomedLane.next_seq) || 0,
        Number(existing.next_seq) || 1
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
      await counters.deleteMany(laneKey);
    }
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

async function generate(req) {
  if (!req.user || !canGenerate(req.user)) {
    fail('Item write permission is required to generate SKUs.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  const attributes =
    input.attributes && typeof input.attributes === 'object' && !Array.isArray(input.attributes)
      ? Object.fromEntries(
          Object.entries(input.attributes).map(([k, v]) => [
            String(k).toLowerCase(),
            String(v == null ? '' : v).slice(0, 60),
          ])
        )
      : {};
  /* Never overwrite: a caller who already has a SKU has nothing to ask. */
  if (String(input.sku || '').trim()) {
    fail('A typed SKU is never overwritten - generation fills blank fields only.');
  }
  const result = await generateSku(
    req.db,
    { branchId: c.branchId, licenseId: c.license },
    { itemType: input.item_type, attributes }
  );
  return result;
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
  resolveScheme,
  effectiveTemplates,
  configureBusinessSchemes,
  generateSku,
  list,
  create,
  update,
  remove,
  generate,
};
