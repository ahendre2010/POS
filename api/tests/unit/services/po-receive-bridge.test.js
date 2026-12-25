'use strict';

/*
 * The PO receive bridge, held to the field names receivings actually use.
 * The bug this pins against: reading line.item/line.quantity where lines
 * store item_id/item_quantity - every count was zero, no PO ever left
 * "ordered", and the fire-safe catch kept it invisible until the owner
 * received a full order and watched nothing move.
 */

const { ObjectId } = require('mongodb');

jest.mock('../../../src/models/base.model', () => {
  const collections = {};
  class FakeBaseModel {
    constructor() {}
    async getCollection(name) {
      return collections[name];
    }
  }
  FakeBaseModel.__collections = collections;
  return FakeBaseModel;
});

const BaseModel = require('../../../src/models/base.model');
const {
  syncPoFromReceivings,
  outstandingByItem,
} = require('../../../src/services/po-receive-bridge');

describe('syncPoFromReceivings', () => {
  test('a fully received order closes, counted through item_id/item_quantity', async () => {
    const branchId = new ObjectId();
    const licenseId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const itemB = new ObjectId();

    const po = {
      _id: poId,
      branch_id: branchId,
      license: licenseId,
      status: 'ordered',
      items: [
        { item_id: itemA, item_name: 'Bottle', qty_ordered: 4 },
        { item_id: itemB, item_name: 'Cups', qty_ordered: 5 },
      ],
    };
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (filter, update) => {
        updated = update;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({
        toArray: async () => [
          {
            receiving_status: 'Received',
            items: [
              /* the shapes receivingInsertUpdate actually writes */
              { item_id: String(itemA), item_quantity: 4 },
              { item_id: String(itemB), item_quantity: 5 },
            ],
          },
        ],
      }),
    };

    const r = await syncPoFromReceivings(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(r.status).toBe(true);
    expect(updated).toBeTruthy();
    const set = updated.$set;
    expect(set.status).toBe('closed');
    expect(set.items.map((i) => i.qty_received)).toEqual([4, 5]);
  });

  test('a partial delivery moves to partial, never negative, never reopened', async () => {
    const branchId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      status: 'ordered',
      items: [{ item_id: itemA, qty_ordered: 10 }],
    };
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (f, u) => {
        updated = u;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({
        toArray: async () => [
          { receiving_status: 'Received', items: [{ item_id: String(itemA), item_quantity: 3 }] },
        ],
      }),
    };
    const r = await syncPoFromReceivings(String(poId), { branchId: String(branchId) });
    expect(r.status).toBe(true);
    expect(updated.$set.status).toBe('partial');
    expect(updated.$set.items[0].qty_received).toBe(3);
  });

  test('open and partial linked receipts count only physically received quantities', async () => {
    const branchId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      status: 'partial',
      items: [{ item_id: itemA, qty_ordered: 10 }],
    };
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (f, u) => {
        updated = u;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({
        toArray: async () => [
          { receiving_status: 'Open', items: [{ item_id: String(itemA), item_quantity: 4 }] },
          {
            receiving_status: 'Partial',
            items: [{ item_id: String(itemA), item_quantity: 4, qty_received: 2 }],
          },
          { receiving_status: 'Received', items: [{ item_id: String(itemA), item_quantity: 3 }] },
        ],
      }),
    };

    const r = await syncPoFromReceivings(String(poId), { branchId: String(branchId) });
    expect(r.status).toBe(true);
    expect(updated.$set.items[0].qty_received).toBe(5);
    expect(updated.$set.status).toBe('partial');
  });

  test('voiding the only active receipt returns a nonterminal partial order to ordered', async () => {
    const branchId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      status: 'partial',
      items: [{ item_id: itemA, qty_ordered: 10 }],
    };
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (f, u) => {
        updated = u;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({ toArray: async () => [] }),
    };

    const r = await syncPoFromReceivings(String(poId), { branchId: String(branchId) });
    expect(r.status).toBe(true);
    expect(updated.$set.status).toBe('ordered');
    expect(updated.$set.items[0].qty_received).toBe(0);
  });

  test('zero active receipts never reopen a terminal order', async () => {
    const branchId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      status: 'closed',
      items: [{ item_id: itemA, qty_ordered: 10 }],
    };
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (f, u) => {
        updated = u;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({ toArray: async () => [] }),
    };

    const r = await syncPoFromReceivings(String(poId), { branchId: String(branchId) });
    expect(r.status).toBe(true);
    expect(updated.$set.status).toBe('closed');
  });
});

describe('repeated purchase-order lines for the same item', () => {
  test('outstanding uses the combined ordered quantity and mirror allocation does not double-count receipts', async () => {
    const branchId = new ObjectId();
    const licenseId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      license: licenseId,
      status: 'ordered',
      items: [
        { item_id: itemA, item_name: 'Bottle', qty_ordered: 2 },
        { item_id: itemA, item_name: 'Bottle', qty_ordered: 3 },
      ],
    };
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (filter, update) => {
        updated = update;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({
        toArray: async () => [
          { receiving_status: 'Received', items: [{ item_id: String(itemA), item_quantity: 4 }] },
        ],
      }),
    };

    const owed = await outstandingByItem(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(owed.error).toBeUndefined();
    expect(owed.byItem.get(String(itemA))).toBe(1);

    const r = await syncPoFromReceivings(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(r.status).toBe(true);
    expect(updated.$set.items.map((line) => line.qty_received)).toEqual([2, 2]);
    expect(updated.$set.status).toBe('partial');
  });
});

describe('fractional fulfilment precision', () => {
  function installPoHarness({ po, receivings }) {
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (filter, update) => {
        updated = update;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({ toArray: async () => receivings }),
    };
    return () => updated;
  }

  test('fractional duplicate quantities close when the full ordered amount arrived', async () => {
    const branchId = new ObjectId();
    const licenseId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      license: licenseId,
      status: 'ordered',
      items: [
        { item_id: itemA, item_name: 'Oil', qty_ordered: 0.3 },
        { item_id: itemA, item_name: 'Oil', qty_ordered: 0.6 },
      ],
    };
    const updated = installPoHarness({
      po,
      receivings: [
        {
          receiving_status: 'Received',
          items: [
            { item_id: String(itemA), item_quantity: 0.3 },
            { item_id: String(itemA), item_quantity: 0.6 },
          ],
        },
      ],
    });

    const r = await syncPoFromReceivings(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(r.status).toBe(true);
    expect(updated().$set.items.map((line) => line.qty_received)).toEqual([0.3, 0.6]);
    expect(updated().$set.status).toBe('closed');

    const owed = await outstandingByItem(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(owed.byItem.get(String(itemA))).toBe(0);
  });
});

describe('line-aware duplicate fulfilment', () => {
  function installPoHarness({ po, receivings }) {
    let updated = null;
    BaseModel.__collections.purchase_orders = {
      findOne: async () => po,
      updateOne: async (filter, update) => {
        updated = update;
        return { modifiedCount: 1 };
      },
    };
    BaseModel.__collections.receivings = {
      find: () => ({ toArray: async () => receivings }),
    };
    return () => updated;
  }

  test('a keyed receipt for the second duplicate line does not fulfil the first line', async () => {
    const branchId = new ObjectId();
    const licenseId = new ObjectId();
    const poId = new ObjectId();
    const itemA = new ObjectId();
    const po = {
      _id: poId,
      branch_id: branchId,
      license: licenseId,
      status: 'ordered',
      items: [
        { item_id: itemA, item_name: 'Bottle', qty_ordered: 2, unit_cost: 10 },
        { item_id: itemA, item_name: 'Bottle', qty_ordered: 3, unit_cost: 20 },
      ],
    };
    const updated = installPoHarness({
      po,
      receivings: [
        {
          receiving_status: 'Received',
          items: [{ item_id: String(itemA), item_quantity: 3, po_line_index: 1 }],
        },
      ],
    });

    const r = await syncPoFromReceivings(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(r.status).toBe(true);
    expect(updated().$set.items.map((line) => line.qty_received)).toEqual([0, 3]);
    expect(updated().$set.status).toBe('partial');

    const owed = await outstandingByItem(String(poId), {
      branchId: String(branchId),
      licenseId: String(licenseId),
    });
    expect(owed.byLine.get(0)).toBe(2);
    expect(owed.byLine.get(1)).toBe(0);
  });
});
