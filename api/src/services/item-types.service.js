'use strict';

/* Branch item-type application service: presentation, live usage guarding,
   and tombstone deletion. Persistence details stay in item-type.repository. */

const repository = require('../repositories/item-type.repository');
const businessCatalog = require('./business-catalog');

function fieldsInScheme(template) {
  const fields = [];
  for (const match of String(template || '').matchAll(/\{([a-z]+)(?::\d+)?\}/g)) {
    if (!['type', 'seq'].includes(match[1]) && !fields.includes(match[1])) fields.push(match[1]);
  }
  return fields;
}

async function effectiveTemplates(db, wall, rows) {
  /* Read the actual scheme configuration without creating it. Before the
     migration-visible default exists, the catalog default remains a virtual
     presentation; generation/settings writes own materialization. */
  const schemes = await db
    .collection('sku_schemes')
    .find({ ...wall, del_status: { $nin: [1, '1', true] } })
    .toArray();
  const effective = require('./sku-schemes').effectiveTemplates(rows, schemes);
  const fallback = businessCatalog.catalog().defaultSkuScheme || '';
  return new Map(
    rows.map((row) => [
      String(row._id),
      effective.get(String(row._id)) || {
        item_type: null,
        subcategory_id: null,
        template: fallback,
        active: true,
      },
    ])
  );
}

async function list(db, wall) {
  const rows = await repository.listActive(db, wall);
  const usageCounts = await repository.usageCounts(db, wall, rows);
  const effective = await effectiveTemplates(db, wall, rows);
  return rows.map((row) => {
    const scheme = effective.get(String(row._id));
    const template = scheme ? scheme.template : '';
    const variantFields = Array.isArray(row.variant_fields) ? row.variant_fields : [];
    const attributeFields = [...new Set([...fieldsInScheme(template), ...variantFields])];
    return {
      ...row,
      _id: String(row._id),
      sku_scheme: template,
      sku_scheme_scope: scheme
        ? scheme.item_type
          ? 'item-type'
          : scheme.subcategory_id
            ? 'subcategory'
            : 'default'
        : '',
      attribute_fields: attributeFields,
      usage_count: usageCounts.get(String(row._id)) || 0,
    };
  });
}

/*
 * Delete only when zero active items reference the type. The count is
 * re-checked inside the shared write lock - the same ordering item writes
 * observe - so a type cannot vanish under a row being committed at the same
 * moment. Deletion is the established tombstone (`del_status: 1`) so sync
 * propagates it cleanly. A SKU override targeting the deleted type becomes
 * inert with it; the operator can remove that visible override separately
 * from SKU scheme settings, where the sequence high-water merge is owned.
 */
async function remove(db, wall, context, id) {
  const itemBarcodes = require('../utils/item-barcodes');
  return itemBarcodes.withWriteLock(
    { licenseId: context.licenseId, branchId: context.branchId },
    async () => {
      const type = await repository.findActiveById(db, wall, id);
      if (!type) return { status: 404, message: 'The item type was not found in this branch.' };
      const counts = await repository.usageCounts(db, wall, [type]);
      const usage = counts.get(String(type._id)) || 0;
      if (usage > 0) {
        return {
          status: 409,
          usage_count: usage,
          message:
            `"${type.name}" is used by ${usage} item${usage === 1 ? '' : 's'} in this branch and cannot be deleted. ` +
            'Move or delete those items first - an in-use type is never removed.',
        };
      }
      await repository.tombstone(db, wall, id, context.userName);
      return {
        status: 200,
        removed: { _id: String(type._id), name: type.name || '', usage_count: 0 },
      };
    }
  );
}

module.exports = { list, remove, fieldsInScheme, effectiveTemplates };
