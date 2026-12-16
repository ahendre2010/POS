'use strict';

/*
 * Installation-local SKU sequence lanes.
 *
 * This persistence module owns one narrow job: allocate and read the local
 * next-sequence value for a scheme. It knows nothing about template parsing,
 * HTTP or item uniqueness; callers compose those policies.
 *
 * The lane is seeded once from the scheme's embedded `next_seq` (written by
 * this or an older version), so an installation upgrading in place continues
 * where it left off instead of restarting at 1 and burning its way through
 * every SKU it ever generated. After seeding the embedded field is inert.
 */

const COUNTERS_COLLECTION = 'sku_scheme_counters';

/*
 * Allocate the next sequence value from the installation-local lane.
 *
 * Callers already hold the license-scoped write lock, so the read-seed-inc
 * sequence cannot race within a process. Across processes on one database
 * (a cloud deployment serving the same shop twice) the unique lane key is
 * the backstop: a losing seed insert hits duplicate-key and retries as an
 * ordinary increment. Migration 005 creates that index; the retry here
 * costs nothing when it is absent because the insert simply wins.
 */
async function allocateSequence(db, wall, scheme) {
  const counters = db.collection(COUNTERS_COLLECTION);
  const key = { license: wall.license, branch_id: wall.branch_id, scheme_id: scheme._id };
  for (let tries = 0; tries < 3; tries += 1) {
    const result = await counters.findOneAndUpdate(
      key,
      { $inc: { next_seq: 1 }, $set: { updated_date: new Date() } },
      { returnDocument: 'before' }
    );
    const lane = result && (result.value || result);
    if (lane && lane._id) return lane.next_seq;
    const seed = Number(scheme.next_seq) || 1;
    try {
      await counters.insertOne({
        ...key,
        next_seq: seed + 1,
        seeded_from: 'scheme-next-seq',
        created_date: new Date(),
      });
      return seed;
    } catch (error) {
      if (error && error.code === 11000) continue;
      throw error;
    }
  }
  const error = new Error('Could not allocate a SKU sequence lane.');
  error.code = 'lane-exhausted';
  throw error;
}

/* Read the lane values for display; a scheme never allocated on this
   installation falls back to its embedded seed. */
async function laneValues(db, wall, schemes) {
  if (!schemes.length) return new Map();
  const lanes = await db
    .collection(COUNTERS_COLLECTION)
    .find({
      license: wall.license,
      branch_id: wall.branch_id,
      scheme_id: { $in: schemes.map((s) => s._id) },
    })
    .toArray();
  return new Map(lanes.map((lane) => [String(lane.scheme_id), lane.next_seq]));
}

module.exports = { COUNTERS_COLLECTION, allocateSequence, laneValues };
