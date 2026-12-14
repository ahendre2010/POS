'use strict';
const accountAuthority = require('./account-authority');
const { ObjectId } = require('mongodb');
const fail = (message, status = 422) => {
  const e = new Error(message);
  e.status = status;
  /* The central errorHandler keys on statusCode/isOperational - without
     them a validation refusal (the SKU template needs exactly one {seq:n},
     say) reached the client as an opaque HTTP 500, and the UI fell back to
     its generic toast while the precise reason sat unread in the body. */
  e.statusCode = status;
  e.isOperational = true;
  throw e;
};
const owner = (u) =>
  accountAuthority.legacyStoreManagerType(String(u.usertype || u.role).toLowerCase());
const allowed = (u, module, action = 'write') => owner(u) || u.access?.[module]?.[action] === true;
async function context(req) {
  const t = req.tenantContext;
  if (!t?.branchId || !t?.licenseId) fail('Choose a branch first.', 403);
  const branchId = new ObjectId(String(t.branchId)),
    license = new ObjectId(String(t.licenseId));
  const branch = await req.db.collection('branches').findOne({ _id: branchId, license });
  if (!branch) fail('Branch not found.', 403);
  return { branch, branchId, license };
}
module.exports = { allowed, fail, context };
