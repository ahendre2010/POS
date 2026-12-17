'use strict';

/*
 * Business-category seed catalog.
 *
 * The retailware vertical taxonomy lives in data/business-catalog.json as
 * DATA, not code: categories, item types (with their variant fields and
 * size/colour master values), vertical-level SKU override suggestions and
 * symbolic GST rule names.
 * Seeding applies a selection of subcategories into a branch, creating only
 * what is missing and never overwriting anything an operator already made -
 * a shop that renamed "Bra" to its own word keeps it, and re-running the seed
 * for a vertical added later is safe.
 *
 * WHAT LANDS WHERE
 * - categories        -> the existing `categories` collection (branch-scoped)
 * - variant masters   -> the existing `variants` collection ("Size", "Colour",
 *                        "Pack Size" etc. with their value lists)
 * - item types        -> the new branch-scoped `item_types` collection: the
 *                        product-type concept the SKU scheme engine and the
 *                        purchase intake item-type column are keyed on
 *
 * Item types deliberately do NOT try to be categories: a Bra is a type of
 * product sold, Women's Innerwear is where it is filed. The SKU scheme, HSN
 * hint and GST rule hang off the type because that is what the operator picks
 * when a supplier line arrives.
 */

const fs = require('fs');
const path = require('path');
const { ObjectId } = require('mongodb');

const CATALOG_PATH = path.join(__dirname, '..', 'data', 'business-catalog.json');

let catalogCache = null;
function catalog() {
  if (!catalogCache) {
    catalogCache = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  }
  return catalogCache;
}

function listVerticals() {
  const cat = catalog();
  return {
    version: cat.version,
    defaultSkuScheme: cat.defaultSkuScheme,
    schemaNotes: cat.schemaNotes || {},
    verticals: cat.verticals.map((v) => ({
      id: v.id,
      label: v.label,
      /* At most one vertical-level suggestion. It is a hint the wizard may
         offer for an override - not a scheme silently attached to every item
         type. */
      suggestedSkuScheme: v.suggestedSkuScheme || '',
      subcategories: v.subcategories.map((s) => ({
        id: s.id,
        label: s.label,
        itemTypeCount: (s.itemTypes || []).length,
        categories: s.categories,
        itemTypes: (s.itemTypes || []).map((t) => ({
          name: t.name,
          code: t.code,
          variantFields: t.variantFields || [],
          /* HSN hint and GST rule are what the expanded tree rows show, so
             an operator can see what a subcategory really represents before
             picking it. */
          hsn: t.hsn || '',
          gstRule: t.gstRule || '',
        })),
      })),
    })),
  };
}

function selectedSubcategories(ids) {
  const wanted = new Set((ids || []).map((x) => String(x)));
  const out = [];
  for (const v of catalog().verticals) {
    for (const s of v.subcategories) {
      if (wanted.has(s.id)) out.push({ vertical: { id: v.id, label: v.label }, ...s });
    }
  }
  return out;
}

const norm = (s) =>
  String(s || '')
    .trim()
    .toLowerCase();

/* Case-insensitive exact-name lookup inside one branch - the idempotency key
   for everything the seed creates. */
async function findByName(collection, wall, name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return collection.findOne({
    ...wall,
    name: { $regex: `^${escaped}$`, $options: 'i' },
    del_status: { $nin: [1, '1', true] },
  });
}

function validId(value) {
  const text = value == null ? '' : String(value);
  return ObjectId.isValid(text) ? new ObjectId(text) : null;
}

function wallFor(context) {
  const license = validId(context.licenseId);
  const branch = validId(context.branchId);
  if (!license || !branch) return null;
  return { license, branch_id: branch };
}


function annotateMenuForBranch(menu, rows) {
  /* A seeded subcategory is only DONE when it carries every type the catalog
     now lists for it. Catalogs grow: a vertical seeded last year can have
     additions in a newer catalog version, and reseeding is how the shop picks
     them up - additive, existing types untouched. Presence is branch-wide
     because shared names intentionally seed once, and complete preexisting
     coverage counts even when old rows carry no subcategory provenance. */
  const seededSet = new Set(
    (rows || [])
      .filter((row) => row.subcategory_id)
      .map((row) => String(row.subcategory_id))
  );
  const branchNames = new Set((rows || []).map((row) => norm(row.name)));
  for (const vertical of menu.verticals) {
    for (const sub of vertical.subcategories) {
      const missing = (sub.itemTypes || []).filter((type) => !branchNames.has(norm(type.name)));
      sub.seeded = seededSet.has(sub.id) || ((sub.itemTypes || []).length > 0 && missing.length === 0);
      if (sub.seeded) {
        sub.newTypeCount = missing.length;
        sub.newTypesAvailable = missing.length > 0;
      }
    }
  }
  return menu;
}

async function menuForBranch(db, wall) {
  const repository = require('../repositories/item-type.repository');
  const rows = await repository.catalogPresenceRows(db, wall);
  return annotateMenuForBranch(listVerticals(), rows);
}

/*
 * Apply a subcategory selection. `db` is the tenant database. Returns counts
 * per entity, separating created from already-present so the UI can say
 * honestly what happened. Never throws for an existing-but-different record -
 * seeding is additive by contract.
 *
 * THE RACE BACKSTOP IS THE LOCK, NOT AN INDEX. The find-then-insert pairs
 * below race when two operators seed at once (or the wizard and the settings
 * page race), so the whole application runs inside the shared license-scoped
 * write lock - the same ordering item imports and SKU generation observe. A
 * case-insensitive unique index on (license, branch, name) was assessed and
 * rejected: MongoDB uniqueness with a collation applies collection-wide, so
 * every pre-existing hand-typed case-variant pair ("Shirt" / "SHIRT") and
 * every soft-deleted duplicate would either block the index build or force
 * destructive merging of records the shop may still reference. The lock
 * prevents new races without touching legacy data; a startup unique index
 * remains possible for a future cleanup migration, not for this one.
 */
async function applyCatalog(db, selection, context = {}) {
  if (!wallFor(context)) {
    return { status: false, message: 'A valid branch and license context is required' };
  }
  const itemBarcodes = require('../utils/item-barcodes');
  const key = { licenseId: String(context.licenseId) };
  return itemBarcodes.withWriteLock(key, () => applyCatalogUnlocked(db, selection, context));
}

async function applyCatalogUnlocked(db, selection, context = {}) {
  const wall = wallFor(context);
  if (!wall) {
    return { status: false, message: 'A valid branch and license context is required' };
  }
  const branchId = wall.branch_id;
  const licenseId = wall.license;
  const branchName = context.branchName || '';
  const userName = context.userName || 'setup';
  const cat = catalog();
  const subs = selectedSubcategories(selection);
  if (!subs.length) {
    return { status: false, message: 'No matching catalog subcategories in the selection' };
  }

  const categoriesCol = db.collection('categories');
  const variantsCol = db.collection('variants');
  const itemTypesCol = db.collection('item_types');

  const result = {
    status: true,
    catalog_version: cat.version,
    applied: subs.map((s) => s.id),
    categories: { created: 0, existing: 0, names: [] },
    variants: { created: 0, existing: 0, names: [] },
    itemTypes: { created: 0, existing: 0, names: [] },
  };

  /* 1. Categories. */
  const wantedCategories = new Map();
  for (const s of subs) {
    for (const c of s.categories || []) {
      if (!wantedCategories.has(norm(c))) wantedCategories.set(norm(c), c);
    }
  }
  for (const name of wantedCategories.values()) {
    const found = await findByName(categoriesCol, wall, name);
    if (found) {
      result.categories.existing += 1;
      result.categories.names.push({ name, status: 'existing' });
      continue;
    }
    await categoriesCol.insertOne({
      name,
      description: '',
      image: 'category.svg',
      sort_order: 0,
      discount_amount: 0,
      discount_percentage: 0,
      is_deleted: false,
      branch_id: branchId,
      branch_name: branchName,
      license: licenseId,
      del_status: 0,
      is_active: true,
      seeded_by: 'business-catalog',
      catalog_version: cat.version,
      created_date: new Date(),
      updated_date: new Date(),
      created_by: userName,
      updated_by: userName,
    });
    result.categories.created += 1;
    result.categories.names.push({ name, status: 'created' });
  }

  /* 2. Variant masters: union every variant field across selected item types.
        The field NAME is the variant entity ("Size", "Colour"); the item
        type's size list becomes its values. Existing variants gain only the
        values they do not already carry. */
  /* Only size and colour become controlled variant masters - brand, model,
     flavour and pack-size stay free attributes, because a master list of
     every brand a shop might ever stock is exactly the over-encoding the
     benchmark warns against. */
  const variantValues = new Map();
  const usesColour = subs.some((s) =>
    (s.itemTypes || []).some((t) => (t.variantFields || []).includes('colour'))
  );
  const sizeSet = new Set();
  for (const s of subs) {
    for (const t of s.itemTypes || []) {
      if ((t.variantFields || []).includes('size')) {
        for (const size of t.sizes || []) sizeSet.add(size);
      }
    }
  }
  if (sizeSet.size) variantValues.set('Size', sizeSet);
  if (usesColour) variantValues.set('Colour', new Set());
  for (const [label, values] of variantValues) {
    const found = await findByName(variantsCol, wall, label);
    /* Colour values come from the catalog master list; size values were
       collected per type; other fields start empty and grow in use. */
    const seeded = label === 'Colour' ? cat.colourMaster.map((c) => c.name) : [...values];
    if (found) {
      const have = new Set((found.fields || []).map((f) => norm(f.name)));
      const additions = seeded.filter((v) => !have.has(norm(v)));
      if (additions.length) {
        await variantsCol.updateOne(
          { _id: found._id },
          {
            $push: { fields: { $each: additions.map((name) => ({ name })) } },
            $set: { updated_date: new Date() },
          }
        );
      }
      result.variants.existing += 1;
      result.variants.names.push({
        name: label,
        status: additions.length ? 'extended' : 'existing',
      });
      continue;
    }
    await variantsCol.insertOne({
      name: label,
      fields: seeded.map((name) => ({ name })),
      description: 'Seeded from the business catalog',
      branch_id: branchId,
      branch_name: branchName,
      license: licenseId,
      del_status: 0,
      seeded_by: 'business-catalog',
      catalog_version: cat.version,
      created_date: new Date(),
      updated_date: new Date(),
      created_by: userName,
      updated_by: userName,
    });
    result.variants.created += 1;
    result.variants.names.push({ name: label, status: 'created' });
  }

  /* 3. Item types. Types deliberately carry no SKU template. This slice only
        presents the catalog default virtually when listing types; no future
        scheme-engine rows are written or probed by catalog seeding. */
  for (const s of subs) {
    for (const t of s.itemTypes || []) {
      const found = await findByName(itemTypesCol, wall, t.name);
      if (found) {
        result.itemTypes.existing += 1;
        result.itemTypes.names.push({ name: t.name, status: 'existing' });
        continue;
      }
      const itemTypeRepository = require('../repositories/item-type.repository');
      await itemTypeRepository.insertSeed(
        db,
        itemTypeRepository.seedDocument(
          t,
          s,
          {
            branchObjectId: branchId,
            branchName,
            licenseObjectId: licenseId,
            userName,
          },
          cat.version
        )
      );
      result.itemTypes.created += 1;
      result.itemTypes.names.push({ name: t.name, status: 'created' });
    }
  }

  return result;
}

module.exports = {
  catalog,
  listVerticals,
  selectedSubcategories,
  annotateMenuForBranch,
  menuForBranch,
  applyCatalog,
};
