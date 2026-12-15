'use strict';

/*
 * Inventory identifier policy is branch configuration that every authorised
 * installation must agree on. It therefore lives on the synchronized branch
 * document, like the stock preference beside it - not in the grouped
 * branch_preferences rows, which are installation-local during the settings
 * migration and can otherwise shadow a synchronized value forever.
 */

const { context, allowed, fail } = require('../utils/branch-access');
const { normalizeSetting } = require('./internal-identifiers');

/*
 * Read boundary: the same as the sibling stock preference - item.read. The
 * values are three non-sensitive booleans, and the operators who scan items
 * create items are exactly the people who need to know whether generation
 * is enabled; most of them hold item permission, not settings permission. Writing is branch administration, and generation itself is
 * enforced server-side against the stored branch document, so reading can
 * never invent consent.
 */
const canRead = (user) => allowed(user, 'item', 'read');
/* There is no 'setting' module in the role matrix; branch configuration
   writes elsewhere in this codebase use branch.write. */
const canWrite = (user) => allowed(user, 'branch', 'write');

async function read(req) {
  if (!req.user || !canRead(req.user)) fail('Item permission is required.', 403);
  const c = await context(req);
  return {
    values: normalizeSetting(c.branch.inventory_internal_identifiers),
    canManage: canWrite(req.user),
  };
}

async function save(req) {
  if (!req.user || !canWrite(req.user)) {
    fail('An administrator must choose the item identifier settings.', 403);
  }
  const input = req.body;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('Internal identifier settings must be an object.');
  }
  const values = normalizeSetting(input);
  const c = await context(req);
  await req.db.collection('branches').updateOne(
    { _id: c.branchId, license: c.license },
    {
      $set: {
        inventory_internal_identifiers: values,
        updated_date: new Date(),
      },
    }
  );
  return { values, canManage: true };
}

module.exports = { read, save };
