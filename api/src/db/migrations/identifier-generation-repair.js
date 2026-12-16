'use strict';

/*
 * Migration 007 - identifier generation repair for existing shops.
 *
 * Two legacy wounds are healed here, both observed on real upgraded shops:
 *
 * 1. GENERATION NEVER ENABLED ON PRE-CONSENT SCHEME SHOPS. Branches that
 *    already own SKU schemes but carry no inventory_internal_identifiers
 *    object predate the consent boundary. Their scheme rows are the proof
 *    that scheme-owned identifiers were already in use, so the migration
 *    preserves that behavior across the upgrade: enabled, SKU generation
 *    and barcode generation. Once the object exists it is operator-owned
 *    state, even when every flag is false; the migration never rewrites an
 *    explicit opt-out or a partially saved policy.
 *
 *    The branch document is the synchronized authority for this policy
 *    (see services/internal-identifier-settings), so the repair propagates
 *    to every authorized installation through the ordinary branch lane.
 *
 * 2. INVALID OVERRIDE TEMPLATES. The first scheme implementation stored
 *    per-type templates that were never validated - rows like
 *    "{type}-{colour}-{size}" with no {seq} segment. They can never mint a
 *    unique SKU, yet migration 006 promoted some of them verbatim into
 *    subcategory or item-type overrides where they still shadow the valid
 *    business default. Save-time validation now refuses them, generation
 *    skips them, but the rows themselves must go:
 *
 *    - a non-default override whose template fails current validation is
 *      DELETED after its sequence high-water mark is folded into the
 *      business default's lane (the default is what governed - and what
 *      generation falls back to - once the row is gone; reusing one of its
 *      already-printed numbers is the only real harm, and raising the lane
 *      past the override's high-water mark rules that out where the two
 *      templates overlap);
 *    - the business default itself is never deleted - exactly one must
 *      exist - so an invalid default template is replaced with the catalog
 *      default template instead.
 *
 * Idempotent throughout: re-running finds consent already present and no
 * invalid templates left.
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
  const branchesCol = db.collection('branches');

  /* ---- 1. enable generation where schemes already exist --------------- */
  const walls = new Map();
  for (const row of await schemesCol
    .find({}, { projection: { license: 1, branch_id: 1 } })
    .toArray()) {
    if (!row.license || !row.branch_id) continue;
    walls.set(`${String(row.license)}::${String(row.branch_id)}`, row);
  }
  for (const row of walls.values()) {
    const branch = await branchesCol.findOne(
      { _id: row.branch_id, license: row.license },
      { projection: { inventory_internal_identifiers: 1 } }
    );
    if (!branch) continue;
    const hasPolicy =
      branch.inventory_internal_identifiers &&
      typeof branch.inventory_internal_identifiers === 'object' &&
      !Array.isArray(branch.inventory_internal_identifiers);
    /* Absence is the pre-consent provisioning gap being repaired. Presence is
       explicit operator-owned state: never raise even a false flag over it. */
    if (hasPolicy) continue;
    await branchesCol.updateOne(
      { _id: branch._id },
      {
        $set: {
          inventory_internal_identifiers: {
            enabled: true,
            generate_sku: true,
            generate_barcode: true,
          },
          updated_date: new Date(),
        },
      }
    );
  }

  /* ---- 2. remove templates that fail current validation --------------- */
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
      /* Exactly one default must exist, so the row stays - its template is
         what is replaced. The catalog default is validated at render time
         like any other; a partial checkout without the catalog module falls
         back to the hardcoded '{type}-{seq:4}', which is valid either way. */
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
