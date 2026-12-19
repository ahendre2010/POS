'use strict';
const accountAuthority = require('./account-authority');
const { ObjectId } = require('mongodb');
const fail = (message, statusCode = 422) => {
  const e = new Error(message);
  e.statusCode = statusCode;
  /* Existing restaurant/captain services inspect the numeric err.status
     directly. Keep that contract and add the central handler's statusCode
     alongside it rather than renaming the field. */
  e.status = statusCode;
  e.isOperational = true;
  throw e;
};
const owner = (u) =>
  accountAuthority.legacyStoreManagerType(String(u.usertype || u.role).toLowerCase());
const allowed = (u, module, action = 'write') => owner(u) || u.access?.[module]?.[action] === true;
async function context(req) {
  const t = req.tenantContext;
  if (!t?.branchId || !t?.licenseId) fail('Choose a branch first.', 403);
  if (!ObjectId.isValid(String(t.branchId)) || !ObjectId.isValid(String(t.licenseId))) {
    fail('Choose a branch first.', 403);
  }
  const branchId = new ObjectId(String(t.branchId)),
    license = new ObjectId(String(t.licenseId));
  const branch = await req.db.collection('branches').findOne({ _id: branchId, license });
  if (!branch) fail('Branch not found.', 403);
  return { branch, branchId, license };
}
module.exports = { allowed, fail, context };
