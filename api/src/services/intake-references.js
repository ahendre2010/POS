'use strict';

/*
 * Branch scoping for intake reference resolution (catalog batch + purchase
 * intake). Both services must resolve the same references the same way, or
 * the purchase preview approves a row the catalog commit then refuses.
 *
 * Suppliers follow the account's sharing setting exactly the way supplier
 * reads everywhere else do: sharing ON means the whole license is visible,
 * sharing OFF (or absent) means the branch's own suppliers only - owned
 * through branch_id or deliberately granted through branch_access[]. Other
 * references (category, unit, tax) stay branch-scoped either way.
 */

const { ObjectId } = require('mongodb');
const dataSharing = require('./data-sharing');
const { branchScopeClause } = require('./branch-scope');

/*
 * The branch visibility clause for one reference collection, or null when the
 * read is deliberately unscoped (shared suppliers). Never wider than the
 * license: every caller still carries its own license filter.
 */
async function branchClause(entity, context = {}) {
  const branchId = context.branchId;
  if (!branchId) return null;
  if (entity === 'suppliers') {
    const scope = await dataSharing.scopeBranch('suppliers', branchId, {
      licenseId: context.licenseId,
      branchId,
    });
    return scope ? branchScopeClause(scope) : null;
  }
  return branchScopeClause(branchId);
}

const asObjectId = (value) =>
  value instanceof ObjectId
    ? value
    : ObjectId.isValid(String(value))
      ? new ObjectId(String(value))
      : value;

function inactiveSafe(query = {}) {
  return {
    ...query,
    is_deleted: { $ne: true },
    del_status: { $nin: [1, '1', true] },
  };
}

function exactName(value) {
  return new RegExp(`^${String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

const text = (value) => String(value ?? '').trim();

/*
 * Resolve one reference value - valid ObjectId first, then exact active name.
 * Never a guess, never a fuzzy match. Returns { document, ambiguous } or null
 * for blank input, the shape the catalog batch service already used.
 */
async function resolveReference(collection, input, options = {}) {
  const { branchId, licenseId, nameFields = ['name'], entity } = options;
  const raw = text(input);
  if (!raw) return null;
  const license = asObjectId(licenseId);
  const clause = await branchClause(entity, { branchId, licenseId });
  const restrictions = clause ? [clause] : [];
  const base = inactiveSafe({ license });
  const scoped = (extra) => {
    const query = { ...base, ...extra };
    if (restrictions.length) query.$and = [...(query.$and || []), ...restrictions];
    return inactiveSafe(query);
  };

  let rows;
  if (ObjectId.isValid(raw)) {
    rows = await collection
      .find(scoped({ _id: new ObjectId(raw) }))
      .limit(2)
      .toArray();
    if (rows.length) return { document: rows[0], ambiguous: false };
  }

  const nameQueries = nameFields.map((field) => ({ [field]: exactName(raw) }));
  rows = await collection
    .find(scoped({ $or: nameQueries }))
    .limit(3)
    .toArray();
  const exact = rows.filter((row) => nameFields.some((field) => text(row[field]) === raw));
  return { document: exact[0] || null, ambiguous: exact.length > 1 };
}

/*
 * The one reference spec map both intake services use. Field names cover the
 * real schema spellings in either writing order: units carry both name and
 * value, tax groups carry name (and legacy tax_name), suppliers carry name
 * (and legacy supplier_name / company_name). Exact match against any one of
 * them - never a fuzzy guess. The key is the logical field, the value the
 * collection and the name fields to try.
 */
const REFERENCE_SPECS = Object.freeze({
  category: { collection: 'categories', nameFields: ['name', 'category_name'] },
  unit: { collection: 'unit', nameFields: ['value', 'name', 'unit_name'] },
  tax: { collection: 'grouptax', nameFields: ['name', 'tax_name', 'group_name'] },
  supplier: { collection: 'suppliers', nameFields: ['name', 'company_name', 'supplier_name'] },
});

module.exports = { branchClause, resolveReference, inactiveSafe, exactName, REFERENCE_SPECS };
