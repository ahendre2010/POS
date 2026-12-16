'use strict';

/*
 * Migration 006 - business-level SKU scheme ownership.
 *
 * The first scheme implementation materialized one row per item type because
 * the catalog carried a template hint on every type. Most of those rows were
 * exact copies of the branch fallback: configuration noise an operator had to
 * read before finding the one decision that mattered. The ownership model is
 * now:
 *
 *   item-type override -> subcategory override -> business default
 *
 * This migration makes existing data honest under that model:
 *
 * - one default is guaranteed per branch;
 * - active per-type rows identical to the default are removed after their
 *   sequence high-water mark is folded into the default's local lane;
 * - legacy embedded item_types.sku_scheme hints are promoted only when they
 *   genuinely differ from the default. When every type in a subcategory carries
 *   the same differing template, one subcategory override replaces the copies;
 * - non-uniform or inactive rows are left as explicit item-type overrides,
 *   because deactivation and per-type differences are operator decisions the
 *   migration cannot honestly collapse;
 * - the obsolete embedded hint is then unset from item_types.
 *
 * Sequence lanes remain installation-local. Consolidation preserves the highest
 * known next sequence of the rows it replaces; gaps are harmless, reusing an
 * allocated number is not. The burn-and-retry uniqueness check remains the
 * final protection for numbers generated before the upgrade.
 *
 * Idempotent throughout: repeated runs find no embedded hints, no redundant
 * copies and the same partial unique indexes.
 */

const { stableSchemeId } = require('../../services/sku-scheme-identity');

const norm = (value) => String(value || '').trim();
const keyOf = (license, branch) => `${String(license || '')}::${String(branch || '')}`;
const typeKey = (value) => String(value || '');
const isDefault = (scheme) => !scheme.item_type && !scheme.subcategory_id;

async function laneNext(countersCol, scheme) {
  const lane = await countersCol.findOne({
    license: scheme.license,
    branch_id: scheme.branch_id,
    scheme_id: scheme._id,
  });
  return Math.max(Number(lane && lane.next_seq) || 0, Number(scheme.next_seq) || 1);
}

async function raiseLane(countersCol, scheme, nextSeq) {
  const wanted = Math.max(1, Number(nextSeq) || 1);
  const key = { license: scheme.license, branch_id: scheme.branch_id, scheme_id: scheme._id };
  const lane = await countersCol.findOne(key);
  if (!lane) {
    await countersCol.insertOne({
      ...key,
      next_seq: wanted,
      seeded_from: 'migration-006-consolidation',
      created_date: new Date(),
    });
    return;
  }
  if ((Number(lane.next_seq) || 1) < wanted) {
    await countersCol.updateOne(key, { $set: { next_seq: wanted, updated_date: new Date() } });
  }
}

async function createIndexBestEffort(collection, key, options, label) {
  try {
    await collection.createIndex(key, options);
  } catch (error) {
    console.error(`[MIGRATION 006] ${label} index deferred:`, error.message);
  }
}

module.exports = async function skuSchemeBusinessDefault(db) {
  const schemesCol = db.collection('sku_schemes');
  const typesCol = db.collection('item_types');
  const countersCol = db.collection('sku_scheme_counters');

  /* Old databases can have item_type as an ObjectId on hand-written rows while
     seeded rows used strings. Resolution compares strings, so normalize before
     grouping or indexing. */
  const legacyTyped = await schemesCol.find({ item_type: { $type: 'objectId' } }).toArray();
  for (const row of legacyTyped) {
    await schemesCol.updateOne({ _id: row._id }, { $set: { item_type: String(row.item_type) } });
  }

  /* The 005 compound index treated item_type:null as one key and therefore
     makes subcategory overrides impossible beside the default. Drop it before
     consolidation inserts any subcategory row; the partial replacements are
     created best-effort at the end. */
  try {
    await schemesCol.dropIndex('sku_schemes_unique_type_per_branch');
  } catch (error) {
    /* absent on a database that never completed 005 - not fatal */
  }

  const pairRows = await schemesCol
    .find({}, { projection: { license: 1, branch_id: 1 } })
    .toArray();
  pairRows.push(
    ...(await typesCol.find({}, { projection: { license: 1, branch_id: 1 } }).toArray())
  );
  const pairs = new Map();
  for (const row of pairRows) {
    if (!row.license || !row.branch_id) continue;
    pairs.set(keyOf(row.license, row.branch_id), {
      license: row.license,
      branch_id: row.branch_id,
    });
  }

  for (const wall of pairs.values()) {
    let schemes = await schemesCol.find(wall).toArray();
    const types = await typesCol.find({ ...wall, del_status: { $nin: [1, '1', true] } }).toArray();
    if (!types.length && !schemes.length) continue;

    let branchDefault = schemes.find(isDefault);
    if (!branchDefault) {
      const doc = {
        _id: stableSchemeId(wall),
        ...wall,
        item_type: null,
        item_type_name: '',
        item_type_code: '',
        subcategory_id: null,
        subcategory_label: '',
        template: '{type}-{seq:4}',
        next_seq: 1,
        active: true,
        seeded_by: 'migration-006-default',
        created_date: new Date(),
      };
      const inserted = await schemesCol.insertOne(doc);
      branchDefault = { ...doc, _id: inserted.insertedId };
      schemes.push(branchDefault);
    }

    const defaultTemplate = norm(branchDefault.template);
    const redundant = schemes.filter(
      (scheme) =>
        scheme.item_type &&
        scheme.active !== false &&
        branchDefault.active !== false &&
        norm(scheme.template) === defaultTemplate
    );
    if (redundant.length) {
      let highWater = await laneNext(countersCol, branchDefault);
      for (const scheme of redundant) {
        highWater = Math.max(highWater, await laneNext(countersCol, scheme));
      }
      await raiseLane(countersCol, branchDefault, highWater);
      await schemesCol.deleteMany({ _id: { $in: redundant.map((scheme) => scheme._id) } });
      await countersCol.deleteMany({ scheme_id: { $in: redundant.map((scheme) => scheme._id) } });
      schemes = schemes.filter(
        (scheme) => !redundant.some((dead) => String(dead._id) === String(scheme._id))
      );
    }

    /* Promote legacy embedded hints. An explicit type row wins over the hint;
       a hint equal to the default is simply redundant catalog noise. */
    const explicitByType = new Map(
      schemes
        .filter((scheme) => scheme.item_type)
        .map((scheme) => [typeKey(scheme.item_type), scheme])
    );
    const desired = new Map();
    for (const type of types) {
      const id = String(type._id);
      const explicit = explicitByType.get(id);
      if (explicit && explicit.active !== false && norm(explicit.template) !== defaultTemplate) {
        desired.set(id, { template: norm(explicit.template), explicit });
        continue;
      }
      const legacy = norm(type.sku_scheme);
      if (!explicit && legacy && legacy !== defaultTemplate) {
        desired.set(id, { template: legacy, explicit: null });
      }
    }

    const typesBySubcategory = new Map();
    for (const type of types) {
      const sub = String(type.subcategory_id || '');
      if (!sub) continue;
      if (!typesBySubcategory.has(sub)) typesBySubcategory.set(sub, []);
      typesBySubcategory.get(sub).push(type);
    }

    const consumedSchemeIds = [];
    const consolidatedSubcategories = new Set();
    for (const [subcategoryId, subTypes] of typesBySubcategory) {
      const rows = subTypes.map((type) => desired.get(String(type._id))).filter(Boolean);
      if (!rows.length || rows.length !== subTypes.length) continue;
      const template = rows[0].template;
      if (!template || rows.some((row) => row.template !== template)) continue;

      const subSchemes = subTypes
        .map((type) => explicitByType.get(String(type._id)))
        .filter(Boolean);
      /* Inactive rows are explicit behavior and keep the subcategory from
         being uniform under one active override. */
      if (subSchemes.some((scheme) => scheme.active === false)) continue;

      let existing = schemes.find(
        (scheme) => !scheme.item_type && String(scheme.subcategory_id || '') === subcategoryId
      );
      let highWater = 1;
      for (const scheme of subSchemes)
        highWater = Math.max(highWater, await laneNext(countersCol, scheme));
      if (!existing) {
        const labelType = subTypes.find((type) => type.subcategory_label) || subTypes[0];
        const doc = {
          _id: stableSchemeId(wall, { subcategoryId }),
          ...wall,
          item_type: null,
          item_type_name: '',
          item_type_code: '',
          subcategory_id: subcategoryId,
          subcategory_label: labelType.subcategory_label || subcategoryId,
          template,
          next_seq: highWater,
          active: true,
          seeded_by: 'migration-006-subcategory-consolidation',
          created_date: new Date(),
        };
        const inserted = await schemesCol.insertOne(doc);
        existing = { ...doc, _id: inserted.insertedId };
        schemes.push(existing);
      } else {
        highWater = Math.max(highWater, await laneNext(countersCol, existing));
        if (norm(existing.template) !== template || existing.active === false) {
          /* An existing subcategory row is the operator-visible override. Do
             not rewrite it during consolidation; differing type rows stay as
             more-specific exceptions instead of being consumed below. */
          continue;
        }
      }
      await raiseLane(countersCol, existing, highWater);
      consolidatedSubcategories.add(subcategoryId);
      consumedSchemeIds.push(...subSchemes.map((scheme) => scheme._id));
    }

    if (consumedSchemeIds.length) {
      await schemesCol.deleteMany({ _id: { $in: consumedSchemeIds } });
      await countersCol.deleteMany({ scheme_id: { $in: consumedSchemeIds } });
    }

    /* Non-uniform legacy hints that never materialized still need a row or
       they would silently stop applying. These stay item-type specific. */
    schemes = await schemesCol.find(wall).toArray();
    const afterExplicit = new Map(
      schemes
        .filter((scheme) => scheme.item_type)
        .map((scheme) => [typeKey(scheme.item_type), scheme])
    );
    for (const type of types) {
      const id = String(type._id);
      const legacy = norm(type.sku_scheme);
      if (!legacy || legacy === defaultTemplate || afterExplicit.has(id)) continue;
      if (type.subcategory_id && consolidatedSubcategories.has(String(type.subcategory_id)))
        continue;
      const governingSubcategory = schemes.find(
        (scheme) =>
          !scheme.item_type &&
          String(scheme.subcategory_id || '') === String(type.subcategory_id || '') &&
          scheme.active !== false
      );
      if (governingSubcategory && norm(governingSubcategory.template) === legacy) continue;
      const doc = {
        _id: stableSchemeId(wall, { itemType: id }),
        ...wall,
        item_type: id,
        item_type_name: type.name || '',
        item_type_code: type.code || '',
        subcategory_id: null,
        subcategory_label: type.subcategory_label || '',
        template: legacy,
        next_seq: 1,
        active: true,
        seeded_by: 'migration-006-legacy-override',
        created_date: new Date(),
      };
      try {
        await schemesCol.insertOne(doc);
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
      }
    }

    await typesCol.updateMany(wall, { $unset: { sku_scheme: '' } });
  }

  /* Partial unique indexes scoped to the row shapes they protect. */
  await createIndexBestEffort(
    schemesCol,
    { license: 1, branch_id: 1 },
    {
      unique: true,
      name: 'sku_schemes_unique_default_per_branch',
      partialFilterExpression: { item_type: null, subcategory_id: null },
    },
    'default-scheme'
  );
  await createIndexBestEffort(
    schemesCol,
    { license: 1, branch_id: 1, item_type: 1 },
    {
      unique: true,
      name: 'sku_schemes_unique_item_type_override',
      partialFilterExpression: { item_type: { $type: 'string' } },
    },
    'item-type-override'
  );
  await createIndexBestEffort(
    schemesCol,
    { license: 1, branch_id: 1, subcategory_id: 1 },
    {
      unique: true,
      name: 'sku_schemes_unique_subcategory_override',
      partialFilterExpression: { subcategory_id: { $type: 'string' } },
    },
    'subcategory-override'
  );
};
