'use strict';

/* Installation-local SKU sequence lanes seeded once from each scheme's embedded high-water mark. */

const COUNTERS_COLLECTION = 'sku_scheme_counters';

/* The unique lane key and duplicate-key retry are the cross-process backstop. */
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
