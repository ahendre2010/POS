'use strict';

/*
 * Migration 005 - SKU scheme integrity backstops and counter-lane seeding.
 *
 * THREE SHAPES, ONE MIGRATION, because each assumes the previous:
 *
 * 1. DUPLICATE COLLAPSE. Before the license-scoped write lock serialized
 *    lazy scheme seeding, concurrent first generations could insert the same
 *    (license, branch, item_type) scheme twice. The unique index below can
 *    only be built after those collapse. The survivor is the document with
 *    the highest embedded next_seq - it has handed out the most numbers, so
 *    keeping it re-allocates the fewest SKUs that already exist. Ties keep
 *    the older document. Nothing else is merged: templates are per-scheme
 *    operator choices, and a duplicate pair that disagrees is resolved in
 *    favour of the scheme that did more work.
 *
 * 2. UNIQUE INDEXES. (license, branch_id, item_type) on sku_schemes and
 *    (license, branch_id, scheme_id) on sku_scheme_counters. MongoDB indexes
 *    null as a value in a compound key, so the branch-default scheme
 *    (item_type: null) needs no sentinel: exactly one null key per branch is
 *    enforced the same way as exactly one per type. These are BACKSTOPS -
 *    the write lock is the primary ordering mechanism, the index is what
 *    keeps a second cloud process or a future bug honest. Index failure is
 *    logged and swallowed: a till with dirty legacy duplicates we could not
 *    collapse must still boot and sell, and the lock still orders its writes.
 *
 * 3. LANE SEEDING. Allocation moved off the synced scheme document into the
 *    installation-local sku_scheme_counters lanes (see services/sku-schemes
 *    header). Every existing scheme gets its lane seeded once from the
 *    embedded next_seq, so an upgraded installation continues its sequence
 *    instead of restarting at 1 and burning through every SKU it ever made.
 *    Allocation also self-seeds on first use, so this step is belt-and-braces
 *    for correctness of the displayed "next sequence" and for installations
 *    whose first post-upgrade action is a batch generation.
 *
 * Idempotent throughout: collapse is a no-op without duplicates, createIndex
 * is idempotent, lane seeding is an upsert with $setOnInsert.
 */
module.exports = async function skuSchemeBackstops(db) {
  const schemesCol = db.collection('sku_schemes');
  const countersCol = db.collection('sku_scheme_counters');

  /* 1. Collapse duplicate schemes per (license, branch, normalized type). */
  const all = await schemesCol.find({}).toArray();
  const groups = new Map();
  for (const doc of all) {
    const key = [
      String(doc.license || ''),
      String(doc.branch_id || ''),
      String(doc.item_type || ''),
    ].join('::');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  for (const docs of groups.values()) {
    if (docs.length < 2) continue;
    docs.sort((a, b) => {
      const seq = (Number(b.next_seq) || 0) - (Number(a.next_seq) || 0);
      if (seq) return seq;
      return new Date(a.created_date || 0) - new Date(b.created_date || 0);
    });
    const [, ...losers] = docs;
    if (losers.length) {
      await schemesCol.deleteMany({ _id: { $in: losers.map((d) => d._id) } });
    }
  }

  /* 2. Unique backstop indexes. Best effort: never block startup. */
  try {
    await schemesCol.createIndex(
      { license: 1, branch_id: 1, item_type: 1 },
      { unique: true, name: 'sku_schemes_unique_type_per_branch' }
    );
  } catch (error) {
    console.error('[MIGRATION 005] sku_schemes unique index deferred:', error.message);
  }
  try {
    await countersCol.createIndex(
      { license: 1, branch_id: 1, scheme_id: 1 },
      { unique: true, name: 'sku_scheme_counters_lane' }
    );
  } catch (error) {
    console.error('[MIGRATION 005] sku_scheme_counters unique index deferred:', error.message);
  }

  /* 3. One-off lane seeding from the embedded counters. */
  const survivors = await schemesCol.find({}).toArray();
  for (const scheme of survivors) {
    const seed = Number(scheme.next_seq) || 1;
    await countersCol.updateOne(
      { license: scheme.license, branch_id: scheme.branch_id, scheme_id: scheme._id },
      {
        $setOnInsert: {
          next_seq: seed,
          seeded_from: 'migration-005',
          created_date: new Date(),
        },
      },
      { upsert: true }
    );
  }
};
