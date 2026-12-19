'use strict';

/* Create scheme defaults, integrity indexes, and local lanes without granting generation consent. */

const { defaultTemplate } = require('../../services/sku-schemes');
const { stableSchemeId } = require('../../services/sku-scheme-identity');

async function createIndexBestEffort(collection, key, options, label) {
  try {
    await collection.createIndex(key, options);
  } catch (error) {
    console.error(`[MIGRATION 005] sku scheme ${label} index deferred:`, error.message);
  }
}

module.exports = async function skuSchemeBackstops(db) {
  const schemesCol = db.collection('sku_schemes');
  const countersCol = db.collection('sku_scheme_counters');
  const typesCol = db.collection('item_types');

  const legacyTyped = await schemesCol.find({ item_type: { $type: 'objectId' } }).toArray();
  for (const row of legacyTyped) {
    await schemesCol.updateOne(
      { _id: row._id },
      { $set: { item_type: String(row.item_type), updated_date: new Date() } }
    );
  }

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
  await createIndexBestEffort(
    countersCol,
    { license: 1, branch_id: 1, scheme_id: 1 },
    { unique: true, name: 'sku_scheme_counters_lane' },
    'counter-lane'
  );

  const pairs = new Map();
  for (const row of await typesCol
    .find({}, { projection: { license: 1, branch_id: 1 } })
    .toArray()) {
    if (!row.license || !row.branch_id) continue;
    pairs.set(`${String(row.license)}::${String(row.branch_id)}`, {
      license: row.license,
      branch_id: row.branch_id,
    });
  }
  for (const row of await schemesCol
    .find({}, { projection: { license: 1, branch_id: 1 } })
    .toArray()) {
    if (!row.license || !row.branch_id) continue;
    pairs.set(`${String(row.license)}::${String(row.branch_id)}`, {
      license: row.license,
      branch_id: row.branch_id,
    });
  }

  for (const wall of pairs.values()) {
    let branchDefault = await schemesCol.findOne({
      ...wall,
      item_type: null,
      subcategory_id: null,
      del_status: { $nin: [1, '1', true] },
    });
    if (!branchDefault) {
      const now = new Date();
      const doc = {
        _id: stableSchemeId(wall),
        ...wall,
        item_type: null,
        item_type_name: '',
        item_type_code: '',
        subcategory_id: null,
        subcategory_label: '',
        template: defaultTemplate(),
        next_seq: 1,
        active: true,
        seeded_by: 'migration-005-default',
        del_status: 0,
        created_date: now,
        updated_date: now,
      };
      try {
        const inserted = await schemesCol.insertOne(doc);
        branchDefault = { ...doc, _id: inserted.insertedId };
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
        branchDefault = await schemesCol.findOne({ _id: doc._id });
      }
    } else if (!branchDefault.updated_date || branchDefault.del_status === undefined) {
      await schemesCol.updateOne(
        { _id: branchDefault._id },
        {
          $set: {
            del_status: branchDefault.del_status === undefined ? 0 : branchDefault.del_status,
            updated_date: new Date(),
          },
        }
      );
      branchDefault = {
        ...branchDefault,
        del_status: branchDefault.del_status === undefined ? 0 : branchDefault.del_status,
        updated_date: new Date(),
      };
    }

    if (branchDefault) {
      await countersCol.updateOne(
        { license: wall.license, branch_id: wall.branch_id, scheme_id: branchDefault._id },
        {
          $setOnInsert: {
            next_seq: Math.max(1, Number(branchDefault.next_seq) || 1),
            seeded_from: 'migration-005',
            created_date: new Date(),
          },
        },
        { upsert: true }
      );
    }
  }

  for (const scheme of await schemesCol.find({}).toArray()) {
    await countersCol.updateOne(
      { license: scheme.license, branch_id: scheme.branch_id, scheme_id: scheme._id },
      {
        $setOnInsert: {
          next_seq: Math.max(1, Number(scheme.next_seq) || 1),
          seeded_from: 'migration-005',
          created_date: new Date(),
        },
      },
      { upsert: true }
    );
  }
};
