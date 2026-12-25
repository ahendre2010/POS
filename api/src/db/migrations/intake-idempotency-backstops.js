'use strict';

async function flagDuplicates(collection, keyFields) {
  const rows = await collection
    .find(
      Object.fromEntries(
        keyFields
          .filter((field) => field.startsWith('intake_'))
          .map((field) => [field, { $type: 'string' }])
      ),
      {
        projection: {
          created_date: 1,
          license: 1,
          branch_id: 1,
          branch_access: 1,
          intake_batch_id: 1,
          intake_row_key: 1,
        },
      }
    )
    .toArray();
  const groups = new Map();
  const fieldValues = (row, field) => {
    if (field === 'branch_access.branch_id') {
      return (Array.isArray(row.branch_access) ? row.branch_access : [])
        .map((entry) => entry && entry.branch_id)
        .filter(Boolean);
    }
    const value = field
      .split('.')
      .reduce((current, part) => (current ? current[part] : undefined), row);
    return Array.isArray(value) ? value : [value];
  };
  for (const row of rows) {
    let combinations = [[]];
    for (const field of keyFields) {
      const values = fieldValues(row, field);
      const next = [];
      for (const combination of combinations) {
        for (const value of values) next.push([...combination, String(value || '')]);
      }
      combinations = next;
    }
    for (const combination of combinations) {
      const key = combination.join('::');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
  }
  for (const duplicates of groups.values()) {
    if (duplicates.length < 2) continue;
    duplicates.sort((a, b) => {
      const time = new Date(a.created_date || 0) - new Date(b.created_date || 0);
      return time || String(a._id).localeCompare(String(b._id));
    });
    await collection.updateMany(
      { _id: { $in: duplicates.slice(1).map((row) => row._id) } },
      {
        $set: {
          intake_idempotency_conflict: true,
          intake_idempotency_conflict_reason: 'duplicate-before-migration-008',
          updated_date: new Date(),
        },
      }
    );
  }
}

async function recreateIndex(collection, key, options) {
  const existing = await collection.indexes().catch(() => []);
  const current = existing.find((index) => index.name === options.name);
  if (
    current &&
    JSON.stringify(current.key) === JSON.stringify(key) &&
    JSON.stringify(current.partialFilterExpression) ===
      JSON.stringify(options.partialFilterExpression)
  ) {
    return;
  }
  if (current) await collection.dropIndex(options.name);
  await collection.createIndex(key, options);
}

module.exports = async function intakeIdempotencyBackstops(db) {
  const items = db.collection('items');
  const orders = db.collection('purchase_orders');
  await flagDuplicates(items, [
    'license',
    'branch_access.branch_id',
    'intake_batch_id',
    'intake_row_key',
  ]);
  await flagDuplicates(orders, ['license', 'branch_id', 'intake_batch_id']);
  await recreateIndex(
    items,
    { license: 1, 'branch_access.branch_id': 1, intake_batch_id: 1, intake_row_key: 1 },
    {
      unique: true,
      name: 'items_intake_row_idempotency',
      partialFilterExpression: {
        intake_batch_id: { $type: 'string' },
        intake_row_key: { $type: 'string' },
        intake_idempotency_conflict: null,
      },
    }
  );
  await recreateIndex(
    orders,
    { license: 1, branch_id: 1, intake_batch_id: 1 },
    {
      unique: true,
      name: 'purchase_orders_intake_batch_idempotency',
      partialFilterExpression: {
        intake_batch_id: { $type: 'string' },
        intake_idempotency_conflict: null,
      },
    }
  );
};
