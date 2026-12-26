'use strict';

/*
 * The ONE bridge between purchase orders and receipts
 * (PO_LIFECYCLE_DESIGN.md step 2).
 *
 * Direction matters: receivings are the source of truth and the PO is the
 * mirror. This module READS receivings and WRITES purchase_orders - never
 * the other way, and never stock. qty_received is recomputed from scratch
 * from every receiving linked by source_po_id, so calling this twice, ten
 * times, or after a sync replay always lands on the same numbers - the
 * idempotence the sync rules demand. A blind += would double-count on the
 * first replay.
 */

const BaseModel = require('../models/base.model');
const { ObjectId } = require('mongodb');

const store = new BaseModel('purchase_orders');

/* The mirror follows physical receipt: explicit partial quantities when
   present, face quantity for a fully received document, otherwise zero. */
function receivedLineQuantity(receiving, line) {
  if (line.qty_received !== undefined && line.qty_received !== null) {
    return Math.max(Number(line.qty_received) || 0, 0);
  }
  const state = receiving.receiving_status || receiving.status;
  if (state === 'Received' || state === 'received') {
    return Math.max(
      Number(line.item_quantity != null ? line.item_quantity : line.quantity) || 0,
      0
    );
  }
  return 0;
}

const QUANTITY_EPSILON = 1e-9;

function validPoLineIndex(value, lineCount) {
  if (value === undefined || value === null || value === '') return null;
  const numericString = typeof value === 'string' && /^\d+$/.test(value);
  if (typeof value !== 'number' && !numericString) return null;
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0 || index >= lineCount) return null;
  return index;
}

/* Exact line indexes win because duplicate ordered lines can carry different
   costs. Older/keyless receipts remain one physical pool per item. */
function receivedQuantities(receivings, po) {
  const keyedByLine = new Map();
  const unkeyedByItem = new Map();
  const lineCount = (po.items || []).length;
  for (const receiving of receivings) {
    for (const line of receiving.items || []) {
      const itemKey = String(line.item_id != null ? line.item_id : line.item);
      const qty = receivedLineQuantity(receiving, line);
      const lineIndex = validPoLineIndex(line.po_line_index, lineCount);
      const poLine = lineIndex === null ? null : (po.items || [])[lineIndex];
      if (lineIndex === null || !poLine || String(poLine.item_id) !== itemKey) {
        unkeyedByItem.set(itemKey, (unkeyedByItem.get(itemKey) || 0) + qty);
      } else {
        keyedByLine.set(lineIndex, (keyedByLine.get(lineIndex) || 0) + qty);
      }
    }
  }
  return { keyedByLine, unkeyedByItem };
}

function outstandingRemainder(ordered, received) {
  const remaining = (Number(ordered) || 0) - (Number(received) || 0);
  return remaining <= QUANTITY_EPSILON ? 0 : remaining;
}

function allocateLineFulfilment(po, receivings) {
  const { keyedByLine, unkeyedByItem } = receivedQuantities(receivings, po);
  const unallocated = new Map(unkeyedByItem);
  return (po.items || []).map((line, index) => {
    const key = String(line.item_id);
    const ordered = Number(line.qty_ordered) || 0;
    const keyed = Math.min(keyedByLine.get(index) || 0, ordered);
    const available = unallocated.get(key) || 0;
    // Over-delivery is recorded as delivered, but fulfilment never exceeds
    // the plan. Keyless duplicate receipts cannot name their ordered line,
    // so that legacy pool is allocated in line order after keyed receipts.
    const extra = Math.min(available, Math.max(ordered - keyed, 0));
    unallocated.set(key, available - extra);
    let received = keyed + extra;
    if (Math.abs(ordered - received) <= QUANTITY_EPSILON) received = ordered;
    return {
      index,
      line,
      ordered,
      received,
      remaining: outstandingRemainder(ordered, received),
    };
  });
}

/* Voided receipts reversed their stock and do not count toward fulfilment. */
function activeReceivingsFor(po) {
  return {
    source_po_id: po._id,
    branch_id: po.branch_id,
    receiving_status: { $ne: 'Cancelled' },
    status: { $ne: 'cancelled' },
  };
}

async function syncPoFromReceivings(poId, context = {}) {
  try {
    if (!poId || !ObjectId.isValid(String(poId))) return { status: false, message: 'no po' };
    const branchId = context.branchId;
    if (!branchId || !ObjectId.isValid(String(branchId))) {
      return { status: false, message: 'no branch' };
    }

    const poCollection = await store.getCollection('purchase_orders');
    const receivingsCollection = await store.getCollection('receivings');

    const wall = { _id: new ObjectId(String(poId)), branch_id: new ObjectId(String(branchId)) };
    if (context.licenseId && ObjectId.isValid(String(context.licenseId))) {
      wall.license = new ObjectId(String(context.licenseId));
    }
    const po = await poCollection.findOne(wall);
    if (!po) return { status: false, message: 'purchase order not found' };

    const receivings = await receivingsCollection
      .find(activeReceivingsFor(po), { projection: { items: 1, receiving_status: 1, status: 1 } })
      .toArray();

    // Received from scratch - the idempotent recompute.
    const allocations = allocateLineFulfilment(po, receivings);
    const outstanding = allocations.reduce((sum, line) => sum + line.remaining, 0);
    const anyReceived = allocations.some((line) => line.received > 0);
    const items = allocations.map((allocation) => ({
      ...allocation.line,
      qty_received: allocation.received,
    }));

    /* Terminal states stay terminal: a cancelled or closed order's history
       may re-sync (replays), but its status never reopens. */
    let status = po.status;
    if (!['cancelled', 'closed'].includes(po.status)) {
      if (outstanding === 0) status = 'closed';
      else if (anyReceived) status = 'partial';
      else if (po.status === 'partial') status = 'ordered';
    }

    await poCollection.updateOne(
      { _id: po._id },
      {
        $set: {
          items,
          status,
          received_receiving_ids: receivings.map((r) => r._id),
          updated_date: new Date(),
        },
      }
    );
    return { status: true, data: { status, outstanding } };
  } catch (error) {
    /* The bridge must never fail the receiving that triggered it - the
       receipt is real whatever happens to the mirror. */
    console.error('Error in po-receive-bridge:', error);
    return { status: false, message: error.message };
  }
}

/*
 * What is still owed on a purchase order, per item, computed from the same
 * receiving recompute the mirror uses. The write-side guard: a goods
 * receipt keyed to a PO must never take more than the order is waiting
 * for - when it did, the PO capped at the plan while the stock log added
 * the full count, and the two records of the same delivery disagreed.
 */
async function outstandingByItem(poId, context = {}) {
  try {
    if (!poId || !ObjectId.isValid(String(poId))) return { error: 'no po' };
    const branchId = context.branchId;
    if (!branchId || !ObjectId.isValid(String(branchId))) return { error: 'no branch' };

    const poCollection = await store.getCollection('purchase_orders');
    const receivingsCollection = await store.getCollection('receivings');

    const wall = { _id: new ObjectId(String(poId)), branch_id: new ObjectId(String(branchId)) };
    if (context.licenseId && ObjectId.isValid(String(context.licenseId))) {
      wall.license = new ObjectId(String(context.licenseId));
    }
    const po = await poCollection.findOne(wall);
    if (!po) return { error: 'purchase order not found' };

    const receivings = await receivingsCollection
      .find(activeReceivingsFor(po), { projection: { items: 1, receiving_status: 1, status: 1 } })
      .toArray();

    const allocations = allocateLineFulfilment(po, receivings);
    const receivedByItem = new Map();
    const byLine = new Map();
    for (const allocation of allocations) {
      const key = String(allocation.line.item_id);
      receivedByItem.set(key, (receivedByItem.get(key) || 0) + allocation.received);
      byLine.set(allocation.index, allocation.remaining);
    }

    const orderedByItem = new Map();
    for (const line of po.items || []) {
      const key = String(line.item_id);
      orderedByItem.set(key, (orderedByItem.get(key) || 0) + (Number(line.qty_ordered) || 0));
    }
    const byItem = new Map();
    for (const [key, ordered] of orderedByItem) {
      const already = receivedByItem.get(key) || 0;
      byItem.set(key, outstandingRemainder(ordered, already));
    }
    return { byItem, byLine, po };
  } catch (error) {
    return { error: error.message };
  }
}

module.exports = {
  syncPoFromReceivings,
  outstandingByItem,
  receivedLineQuantity,
  validPoLineIndex,
};
