'use strict';

/*
 * Scheme-driven SKU generation (retail-onboarding design §3).
 *
 * A SKU scheme is a branch-scoped template of typed segments, e.g.
 * `{type}-{brand}-{colour}-{size}-{seq:3}`. One scheme per item type; a
 * branch default (`item_type: null`) applies when the type has none. The
 * sequence is per-scheme atomic server-side so two operators on one
 * installation never hand out the same number, and the generated value is
 * checked against branch-scoped SKU uniqueness exactly like purchase intake
 * matching before it is returned.
 *
 * The endpoint only ever SUGGESTS: it fills blank intake fields and the
 * operator can edit the result. Nothing here writes an item.
 *
 * SYNC SHAPE (see api/src/sync/collections.json and docs/PURCHASE_INTAKE.md):
 * the scheme document - license, branch, item type, template, active flag -
 * is shared business data and syncs. The sequence counter does NOT. A synced
 * `next_seq` is a last-writer-wins integer: two installations allocating
 * offline both win their own write, one clobbered update is lost on sync,
 * and the loser re-hands numbers it already used. So the counter lives in
 * the installation-local `sku_scheme_counters` lane collection, one lane per
 * scheme per installation, and allocation increments only the local lane.
 *
 * That split does NOT make cross-installation collisions impossible - two
 * tills offline at once can still render the same number from the same
 * template, because neither can see the other's items. Correctness there is
 * exactly what it always was: the branch-scoped uniqueness check inside
 * generation (a collision burns the number and retries), and the startup
 * health scan of barcodes/SKUs after catalogues converge. What the split
 * removes is the certain, systematic re-collision that a synced counter
 * guaranteed on every convergence. Gaps in a sequence cost nothing; a
 * duplicated SKU costs a miscounted shelf.
 *
 * The legacy embedded `next_seq` field is still written on new scheme docs
 * (mixed-version installations read it) and serves once as the seed value
 * of the local lane (migration 005). After seeding it is never incremented
 * by this version and syncs as inert template data.
 *
 * Template rules from the benchmark: uppercase letters/digits/dashes only;
 * letters O and I are dropped from attribute-derived fragments because
 * digits 0 and 1 legitimately appear in sizes and sequences and a printed
 * tag must never make a person guess which they are looking at; a rendered
 * SKU beyond 16 characters earns a warning, not an error.
 */

const { ObjectId } = require('mongodb');
const itemBarcodes = require('../utils/item-barcodes');
const internalIdentifiers = require('./internal-identifiers');
const { allowed, fail } = require('../utils/branch-access');

const COLLECTION = 'sku_schemes';
/* Installation-local sequence lanes. NEVER synced - see the header. One lane
   per scheme per installation, keyed (license, branch_id, scheme_id); the
   installation dimension is inherent because the collection itself does not
   travel. */
const COUNTERS_COLLECTION = 'sku_scheme_counters';
const MAX_ATTEMPTS = 25;
const LENGTH_GUIDANCE = 16;
const TOKEN_RE = /\{([a-z]+)(?::(\d+))?\}/g;
const KNOWN_TOKENS = new Set(['type', 'brand', 'colour', 'size', 'seq']);

const objectId = (value) =>
  value instanceof ObjectId
    ? value
    : ObjectId.isValid(String(value))
      ? new ObjectId(String(value))
      : value;

/* ---------------------------------------------------------------- parsing */

function parseTemplate(template) {
  const source = String(template || '');
  const segments = [];
  let cursor = 0;
  for (const match of source.matchAll(TOKEN_RE)) {
    if (match.index > cursor) {
      segments.push({ kind: 'text', text: source.slice(cursor, match.index) });
    }
    const name = match[1];
    if (name === 'seq') {
      segments.push({ kind: 'seq', width: Number(match[2] || 3) });
    } else if (name === 'type') {
      segments.push({ kind: 'type' });
    } else {
      segments.push({ kind: 'attr', name });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) segments.push({ kind: 'text', text: source.slice(cursor) });
  return segments;
}

/*
 * Validation is a save-time gate, not a render-time surprise. A template
 * that cannot produce a unique uppercase code is refused; a merely long or
 * unconventional one is accepted with warnings the settings page can show.
 */
function validateTemplate(template) {
  const errors = [];
  const warnings = [];
  const source = String(template || '').trim();
  if (!source) errors.push('The template is empty.');
  const segments = parseTemplate(source);
  const seqs = segments.filter((s) => s.kind === 'seq');
  if (seqs.length !== 1) {
    errors.push('The template needs exactly one {seq:n} segment - the sequence is what keeps generated SKUs unique.');
  }
  for (const seq of seqs) {
    if (!Number.isInteger(seq.width) || seq.width < 1 || seq.width > 8) {
      errors.push('The sequence width in {seq:n} must be between 1 and 8.');
    }
  }
  if (!segments.some((s) => s.kind === 'type')) {
    warnings.push('The template has no {type} segment - every item type will share one sequence of lookalike SKUs.');
  }
  for (const segment of segments) {
    if (segment.kind !== 'text') continue;
    if (!/^[A-Za-z0-9-]*$/.test(segment.text)) {
      errors.push('Constant text may use only letters, digits and dashes - no spaces or special characters.');
      break;
    }
  }
  const bracesStripped = source.replace(TOKEN_RE, '');
  if (/{|}/.test(bracesStripped)) {
    errors.push('A segment brace is unclosed or unknown. Use {type}, {brand}, {colour}, {size} or {seq:n}.');
  }
  /* Length guidance uses the fixed parts only: attribute lengths are not
     knowable at save time, so the live warning at generation is the precise
     one and this is the early one. */
  const fixedLength =
    segments
      .filter((s) => s.kind === 'text')
      .reduce((n, s) => n + s.text.length, 0) + (seqs[0] ? seqs[0].width : 0);
  if (fixedLength > LENGTH_GUIDANCE) {
    warnings.push(`The constant text and sequence alone already exceed ${LENGTH_GUIDANCE} characters.`);
  }
  return { ok: errors.length === 0, errors, warnings, segments };
}

/* -------------------------------------------------------------- rendering */

/*
 * Attribute value -> code fragment. Letters O and I are dropped wherever
 * they appear, because digits 0 and 1 are legitimate elsewhere in the SKU
 * and a person reading a printed tag cannot tell the pairs apart. If that
 * stripping would empty the fragment the original letters are kept - an
 * imperfect code beats an absent segment.
 */
function fragment(value, cap) {
  let out = String(value == null ? '' : value)
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9]/g, '');
  if (!out) return '';
  const stripped = out.replace(/[OI]/g, '');
  if (stripped) out = stripped;
  return cap ? out.slice(0, cap) : out;
}

function colourFragment(value) {
  const name = String(value || '').trim().toLowerCase();
  if (!name) return '';
  try {
    /* The seeded colour master carries hand-chosen ambiguity-free codes;
       a colour the shop knows by the master's name uses that code instead
       of a mechanical abbreviation. */
    const master = require('./business-catalog').catalog().colourMaster || [];
    const hit = master.find((c) => String(c.name || '').toLowerCase() === name);
    if (hit && hit.code) return fragment(hit.code, 4);
  } catch (e) {
    /* The catalog file is static seed data; never let a lookup aid break generation. */
  }
  return fragment(value, 4);
}

function renderSegments(segments, { typeCode, attributes = {}, seq }) {
  const parts = [];
  for (const segment of segments) {
    if (segment.kind === 'text') {
      parts.push(segment.text.toUpperCase());
    } else if (segment.kind === 'type') {
      parts.push(fragment(typeCode || '', 0));
    } else if (segment.kind === 'seq') {
      parts.push(String(seq).padStart(segment.width, '0'));
    } else if (segment.kind === 'attr') {
      const raw = attributes[segment.name];
      if (segment.name === 'colour') parts.push(colourFragment(raw));
      else if (segment.name === 'brand') parts.push(fragment(raw, 4));
      else if (segment.name === 'size') parts.push(fragment(raw, 5));
      else parts.push(fragment(raw, 4));
    }
  }
  return parts.join('');
}

function render(template, input) {
  /* Blank optional attributes (an unbranded piece, a one-size item) must not
     leave doubled separators behind: fragments never contain dashes, so a
     dash run is always an empty segment's artefact. */
  return renderSegments(parseTemplate(template), input)
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
}

function lengthWarning(sku) {
  return sku.length > LENGTH_GUIDANCE
    ? `This SKU is ${sku.length} characters - beyond the ${LENGTH_GUIDANCE}-character scanning guidance. Shorten the template or the values.`
    : null;
}

/* -------------------------------------------------------------- schemes  */

function schemeWall(context) {
  return {
    license: objectId(context.licenseId || context.license),
    branch_id: objectId(context.branchId),
  };
}

/*
 * Schemes are seeded lazily from the item types the business catalog
 * already wrote: each type's `sku_scheme` hint becomes its scheme the first
 * time the settings page or the generator asks. Seeding never overwrites -
 * a scheme the shop edited is a scheme the shop keeps.
 *
 * The check-then-insert runs inside the license-scoped write lock: twelve
 * concurrent first generations otherwise seed twelve duplicate schemes and
 * hand out sequence 1 twelve times. The lock is re-entrant within a wider
 * locked operation, so generation can compose seeding and allocation.
 */
async function seedSchemes(db, context) {
  const normalized = { licenseId: context.licenseId || context.license, branchId: context.branchId };
  return itemBarcodes.withWriteLock(normalized, () => seedSchemesUnlocked(db, normalized));
}

async function seedSchemesUnlocked(db, context) {
  const wall = schemeWall(context);
  const schemes = db.collection(COLLECTION);
  const types = await db
    .collection('item_types')
    .find({ ...wall, del_status: { $nin: [1, '1', true] } })
    .toArray();
  const existing = await schemes.find(wall).toArray();
  const byType = new Map(existing.map((s) => [String(s.item_type || ''), s]));

  if (!byType.has('')) {
    let fallback = '{type}-{seq:4}';
    try {
      fallback = require('./business-catalog').catalog().defaultSkuScheme || fallback;
    } catch (e) {
      /* static seed data - absent in a partial checkout, never fatal */
    }
    const doc = {
      ...wall,
      item_type: null,
      item_type_name: '',
      item_type_code: '',
      template: fallback,
      next_seq: 1,
      active: true,
      seeded_by: 'sku-scheme-default',
      created_date: new Date(),
    };
    const inserted = await schemes.insertOne(doc);
    existing.push({ ...doc, _id: inserted.insertedId });
    byType.set('', existing[existing.length - 1]);
  }

  for (const type of types) {
    const key = String(type._id);
    if (byType.has(key)) continue;
    const doc = {
      ...wall,
      item_type: key,
      item_type_name: type.name || '',
      item_type_code: type.code || '',
      template: type.sku_scheme || byType.get('').template,
      next_seq: 1,
      active: true,
      seeded_by: 'item-type',
      created_date: new Date(),
    };
    const inserted = await schemes.insertOne(doc);
    existing.push({ ...doc, _id: inserted.insertedId });
    byType.set(key, existing[existing.length - 1]);
  }
  return existing;
}


/* ------------------------------------------------------------ generation */

/*
 * Allocate the next sequence value from the installation-local lane.
 *
 * The lane is seeded once from the scheme's embedded `next_seq` (written by
 * this or an older version), so an installation upgrading in place continues
 * where it left off instead of restarting at 1 and burning its way through
 * every SKU it ever generated. After seeding the embedded field is inert.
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
    .find({ license: wall.license, branch_id: wall.branch_id, scheme_id: { $in: schemes.map((s) => s._id) } })
    .toArray();
  return new Map(lanes.map((lane) => [String(lane.scheme_id), lane.next_seq]));
}

function presentScheme(scheme, laneNext) {
  return {
    id: String(scheme._id),
    item_type: scheme.item_type || null,
    item_type_name: scheme.item_type_name || '',
    item_type_code: scheme.item_type_code || '',
    template: scheme.template,
    next_seq: laneNext != null ? laneNext : scheme.next_seq,
    active: scheme.active !== false,
  };
}

/*
 * Allocate the sequence and render inside the shared license-scoped write
 * lock - the same ordering an item import or save observes - then prove
 * branch-scoped uniqueness exactly the way intake matching does. A
 * collision burns the sequence number and tries again: gaps in a sequence
 * cost nothing, a duplicated SKU costs a miscounted shelf.
 */
async function generateSku(db, context, { itemType, attributes } = {}) {
  const wall = schemeWall(context);
  const schemes = await seedSchemes(db, context);
  const key = String(itemType || '');
  let scheme = schemes.find((s) => String(s.item_type || '') === key && s.active !== false);
  if (!scheme) scheme = schemes.find((s) => !s.item_type && s.active !== false);
  if (!scheme) {
    const error = new Error('No active SKU scheme exists for this item type or branch.');
    error.code = 'no-scheme';
    throw error;
  }

  /* The type's code is read off the type being generated for, even when the
     branch default scheme is what renders: a rice type without its own
     scheme still earns its RIC prefix. */
  const typeKey = key || scheme.item_type;
  const typeDoc = typeKey
    ? await db.collection('item_types').findOne({ _id: objectId(typeKey) })
    : null;
  const typeCode = scheme.item_type_code || (typeDoc && typeDoc.code) || '';
  const collection = db.collection('items');

  return itemBarcodes.withWriteLock(context, async () => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      /* The sequence comes from the installation-local lane, never from the
         synced scheme document - see the module header for why. */
      const seq = await allocateSequence(db, wall, scheme);
      const sku = render(scheme.template, { typeCode, attributes, seq });
      if (!sku) continue;
      const clash = await internalIdentifiers.skuConflict(collection, sku, {
        branchId: objectId(context.branchId),
        licenseId: objectId(context.licenseId || context.license),
      });
      if (!clash) {
        const warnings = [];
        const long = lengthWarning(sku);
        if (long) warnings.push(long);
        return {
          sku,
          scheme_id: String(scheme._id),
          template: scheme.template,
          sequence: seq,
          warnings,
        };
      }
    }
    const error = new Error(
      `Could not find an unused SKU after ${MAX_ATTEMPTS} attempts - the scheme's sequence keeps landing on existing items.`
    );
    error.code = 'collision-exhausted';
    throw error;
  });
}

/* --------------------------------------------------------------- routes */

const canRead = (user) => allowed(user, 'item', 'read');
const canGenerate = (user) => allowed(user, 'item', 'write');
/* Schemes are branch settings, and the matrix has no 'setting'/'settings'
   module - a key that does not exist in roles.constants grants nothing, so
   the old 'setting' check silently refused every non-owner. Branch
   configuration writes in this codebase (branches.controller,
   catalogue-sharing) guard on 'branch' write; this does the same. */
const canWrite = (user) => allowed(user, 'branch', 'write');

async function list(req) {
  if (!req.user || !canRead(req.user)) fail('Item permission is required.', 403);
  const c = await require('../utils/branch-access').context(req);
  const context = { branchId: c.branchId, licenseId: c.license };
  const schemes = await seedSchemes(req.db, context);
  const wall = schemeWall(context);
  const lanes = await laneValues(req.db, wall, schemes);
  return {
    schemes: schemes.map((s) => presentScheme(s, lanes.get(String(s._id)))),
    canManage: canWrite(req.user),
  };
}

async function update(req) {
  if (!req.user || !canWrite(req.user)) {
    fail('An administrator must choose the SKU schemes.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const wall = schemeWall({ branchId: c.branchId, licenseId: c.license });
  const id = objectId(req.params && req.params.id);
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  /* Constant text is uppercased at render time, so the stored template keeps
     the lowercase segment names the parser keys on. */
  const template = String(input.template == null ? '' : input.template).trim();
  const validation = validateTemplate(template);
  if (!validation.ok) {
    fail('The SKU template is not usable: ' + validation.errors.join(' '));
  }
  const result = await req.db.collection(COLLECTION).findOneAndUpdate(
    { _id: id, ...wall },
    {
      $set: {
        template,
        active: input.active !== false,
        updated_date: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  const doc = result && (result.value || result);
  if (!doc || !doc._id) fail('The SKU scheme was not found in this branch.', 404);
  return { scheme: presentScheme(doc), warnings: validation.warnings };
}

async function generate(req) {
  if (!req.user || !canGenerate(req.user)) {
    fail('Item write permission is required to generate SKUs.', 403);
  }
  const c = await require('../utils/branch-access').context(req);
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  const attributes =
    input.attributes && typeof input.attributes === 'object' && !Array.isArray(input.attributes)
      ? Object.fromEntries(
          Object.entries(input.attributes).map(([k, v]) => [String(k).toLowerCase(), String(v == null ? '' : v).slice(0, 60)])
        )
      : {};
  /* Never overwrite: a caller who already has a SKU has nothing to ask. */
  if (String(input.sku || '').trim()) {
    fail('A typed SKU is never overwritten - generation fills blank fields only.');
  }
  const result = await generateSku(
    req.db,
    { branchId: c.branchId, licenseId: c.license },
    { itemType: input.item_type, attributes }
  );
  return result;
}

module.exports = {
  COLLECTION,
  COUNTERS_COLLECTION,
  allocateSequence,
  parseTemplate,
  validateTemplate,
  fragment,
  render,
  seedSchemes,
  generateSku,
  list,
  update,
  generate,
};
