'use strict';

/* Branch identifier policy lives on the synchronized branch document. */

const { context, allowed, fail } = require('../utils/branch-access');
const { normalizeSetting } = require('./internal-identifiers');

/* Item operators may read these non-sensitive booleans; writes are branch administration. */
const canRead = (user) => allowed(user, 'item', 'read');
const canWrite = (user) => allowed(user, 'branch', 'write');

async function read(req) {
  if (!req.user || !canRead(req.user)) fail('Item permission is required.', 403);
  const c = await context(req);
  return {
    values: normalizeSetting(c.branch.inventory_internal_identifiers),
    canManage: canWrite(req.user),
  };
}

module.exports = { read };
