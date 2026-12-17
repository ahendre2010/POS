'use strict';

/* Branch item-type application service: presentation, live usage guarding,
   and tombstone deletion. Persistence details stay in item-type.repository. */

const repository = require('../repositories/item-type.repository');
const businessCatalog = require('./business-catalog');

/*
 * SKU-scheme resolution seam. The full scheme engine (explicit overrides,
 * effective template resolution, sequence lanes) arrives with the later
 * sku-schemes port. Until it lands, every type presents the catalog default
 * template virtually as the business default - read-only, exactly like the
 * full endpoint's fallback path.
 */
let skuSchemesService = null;
try {
  skuSchemesService = require('./sku-schemes');
} catch (error) {
  skuSchemesService = null;
}

function fieldsInScheme(template) {
  const fields = [];
  for (const match of String(template || '').matchAll(/\{([a-z]+)(?::\d+)?\}/g)) {
    if (!['type', 'seq'].includes(match[1]) && !fields.includes(match[1])) fields.push(match[1]);
  }
  return fields;
}

async function effectiveTemplates(db, wall, rows) {
  if (skuSchemesService) {
    const schemes = await repository.listSkuSchemes(db, wall);
    /* A read endpoint must not lazily write configuration. Before the wizard
       or migration has materialized the default row, present the catalog
       fallback virtually; the first actual generation still owns creating the
       persistent scheme under its write lock. */
    if (!schemes.some((scheme) => !scheme.item_type && !scheme.subcategory_id)) {
      schemes.push({
        item_type: null,
        subcategory_id: null,
        template: skuSchemesService.defaultTemplate(),
        active: true,
      });
    }
    return skuSchemesService.effectiveTemplates(rows, schemes);
  }
  const fallback = businessCatalog.catalog().defaultSkuScheme || '';
  return new Map(
    rows.map((row) => [
      String(row._id),
      { item_type: null, subcategory_id: null, template: fallback, active: true },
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
 * propagates it cleanly. A type-specific SKU override is deactivated rather
 * than deleted: the lane high-water mark it minted SKUs from must never
 * rewind, and a re-added type can reactivate cleanly.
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
      await repository.tombstone(db, id, context.userName);
      const override = await repository.deactivateSkuOverrides(db, wall, id);
      return {
        status: 200,
        removed: { _id: String(type._id), name: type.name || '', usage_count: 0 },
        overrides_deactivated: (override && override.modifiedCount) || 0,
      };
    }
  );
}

module.exports = { list, remove, fieldsInScheme, effectiveTemplates };
