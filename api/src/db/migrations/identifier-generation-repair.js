'use strict';

/*
 * Migration 007 - identifier generation repair for existing shops.
 *
 * Invalid override templates (no {seq} segment) can never mint a unique SKU:
 * non-default rows are deleted after their high-water mark is folded into the
 * business default's lane; an invalid default template is replaced with the
 * catalog default, since exactly one default must exist.
 *
 * Idempotent throughout.
 */

const { validateTemplate } = require('../../services/sku-template');
const { defaultTemplate } = require('../../services/sku-schemes');

const isDefault = (scheme) => !scheme.item_type && !scheme.subcategory_id;
const norm = (value) => String(value || '').trim();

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
      seeded_from: 'migration-007-invalid-cleanup',
      created_date: new Date(),
    });
    return;
  }
  if ((Number(lane.next_seq) || 1) < wanted) {
    await countersCol.updateOne(key, { $set: { next_seq: wanted, updated_date: new Date() } });
  }
}

module.exports = async function identifierGenerationRepair(db) {
  const schemesCol = db.collection('sku_schemes');
  const countersCol = db.collection('sku_scheme_counters');
  /* Remove templates that fail current validation. */
  const grouped = new Map();
  for (const scheme of await schemesCol.find({}).toArray()) {
    const key = `${String(scheme.license || '')}::${String(scheme.branch_id || '')}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(scheme);
  }
  for (const schemes of grouped.values()) {
    const branchDefault = schemes.find(isDefault);
    const invalid = schemes.filter((scheme) => !validateTemplate(norm(scheme.template)).ok);
    if (!invalid.length) continue;

    const doomed = invalid.filter((scheme) => !isDefault(scheme));
    if (doomed.length && branchDefault) {
      let highWater = await laneNext(countersCol, branchDefault);
      for (const scheme of doomed) {
        highWater = Math.max(highWater, await laneNext(countersCol, scheme));
      }
      await raiseLane(countersCol, branchDefault, highWater);
    }
    for (const scheme of doomed) {
      await schemesCol.deleteOne({ _id: scheme._id });
      await countersCol.deleteMany({ scheme_id: scheme._id });
    }

    const invalidDefault = invalid.find(isDefault);
    if (invalidDefault) {
      /* Exactly one default must exist, so only its template is replaced.
         A partial checkout without the catalog module falls back to the
         hardcoded '{type}-{seq:4}', which is valid either way. */
      await schemesCol.updateOne(
        { _id: invalidDefault._id },
        {
          $set: {
            template: defaultTemplate(),
            updated_date: new Date(),
            repaired_by: 'migration-007-invalid-default-template',
          },
        }
      );
    }
  }
};
