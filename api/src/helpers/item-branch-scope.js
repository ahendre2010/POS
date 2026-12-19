'use strict';

const { ObjectId } = require('mongodb');

/* Non-empty branch_access is canonical. Legacy branch_id is a fallback only
   when canonical access is absent or empty; neither may mean all branches. */
function itemBranchScope(branchId) {
  if (!branchId || !ObjectId.isValid(String(branchId))) return null;
  const values = [new ObjectId(String(branchId)), String(branchId)];
  return {
    $or: [
      { 'branch_access.branch_id': { $in: values } },
      {
        branch_id: { $in: values },
        $or: [
          { branch_access: { $exists: false } },
          { branch_access: null },
          { branch_access: { $size: 0 } },
        ],
      },
    ],
  };
}

module.exports = { itemBranchScope };
