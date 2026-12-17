'use strict';

/*
 * Tenant-database repository for branch item types. These functions accept the
 * request's MongoDB database explicitly: POS multi-tenant requests do not all
 * share the process-wide mongoose connection, and silently using that global
 * connection would cross the very tenant boundary this collection exists
 * behind. Query and write shapes are owned here rather than in controllers.
 */

require('../models/item-type.model');

const ACTIVE = { del_status: { $nin: [1, '1', true] } };

const LIST_PROJECTION = {
  name: 1,
  code: 1,
  variant_fields: 1,
  sizes: 1,
  hsn: 1,
  gst_rule: 1,
  sku_scheme: 1,
  subcategory_id: 1,
  subcategory_label: 1,
  categories: 1,
};

function collection(db) {
  return db.collection('item_types');
}


function seedDocument(type, subcategory, context, catalogVersion) {
  const now = new Date();
  return {
    name: type.name,
    code: type.code,
    variant_fields: type.variantFields || [],
    sizes: type.sizes || [],
    hsn: type.hsn || '',
    gst_rule: type.gstRule || '',
    subcategory_id: subcategory.id,
    subcategory_label: subcategory.label,
    vertical_id: subcategory.vertical.id,
    categories: subcategory.categories || [],
    branch_id: context.branchObjectId,
    branch_name: context.branchName || '',
    license: context.licenseObjectId,
    del_status: 0,
    seeded_by: 'business-catalog',
    catalog_version: catalogVersion,
    created_date: now,
    updated_date: now,
    created_by: context.userName || 'setup',
    updated_by: context.userName || 'setup',
  };
}

async function insertSeed(db, document) {
  return collection(db).insertOne(document);
}

async function listActive(db, wall, { limit = 500 } = {}) {
  return collection(db)
    .find({ ...wall, ...ACTIVE }, { projection: LIST_PROJECTION })
    .sort({ name: 1 })
    .limit(limit)
    .toArray();
}

async function catalogPresenceRows(db, wall) {
  return collection(db)
    .find({ ...wall, ...ACTIVE }, { projection: { name: 1, subcategory_id: 1 } })
    .toArray();
}

async function findActiveById(db, wall, id) {
  return collection(db).findOne({ _id: id, ...wall, ...ACTIVE });
}

function escapeRegex(value) {
  return String(value || '')
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function usageQueryForType(type, wall) {
  const itemBarcodes = require('../utils/item-barcodes');
  const escapedName = escapeRegex(type.name);
  const id = String(type._id);
  const references = [];
  for (const field of ['item_type', 'item_type_id']) {
    references.push({ [field]: { $in: [type._id, id] } });
    if (escapedName) references.push({ [field]: { $regex: `^${escapedName}$`, $options: 'i' } });
  }
  if (escapedName) {
    references.push({ name: { $regex: `^${escapedName}([\\s\\-/].*)?$`, $options: 'i' } });
  }
  return {
    del_status: { $nin: [1, '1', true] },
    license: wall.license,
    $and: [itemBarcodes.branchScope(wall.branch_id), { $or: references }],
  };
}

async function usageCounts(db, wall, types) {
  /* Exact server-side counts, never a materialized scan with a large-row cap. */
  const entries = await Promise.all(
    types.map(async (type) => [
      String(type._id),
      await db.collection('items').countDocuments(usageQueryForType(type, wall)),
    ])
  );
  return new Map(entries);
}

async function tombstone(db, id, userName) {
  const now = new Date();
  return collection(db).updateOne(
    { _id: id },
    {
      $set: {
        del_status: 1,
        deleted_date: now,
        updated_date: now,
        deleted_by: userName || '',
        updated_by: userName || '',
      },
    }
  );
}

async function deactivateSkuOverrides(db, wall, id) {
  return db.collection('sku_schemes').updateMany(
    { ...wall, item_type: String(id), active: { $ne: false } },
    { $set: { active: false, updated_date: new Date(), deactivated_by: 'item-type-delete' } }
  );
}

async function listSkuSchemes(db, wall) {
  return db
    .collection('sku_schemes')
    .find(wall, { projection: { item_type: 1, subcategory_id: 1, template: 1, active: 1 } })
    .limit(1000)
    .toArray();
}

module.exports = {
  ACTIVE,
  LIST_PROJECTION,
  seedDocument,
  insertSeed,
  listActive,
  catalogPresenceRows,
  findActiveById,
  usageQueryForType,
  usageCounts,
  tombstone,
  deactivateSkuOverrides,
  listSkuSchemes,
};
