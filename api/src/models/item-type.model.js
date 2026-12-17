'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('../db/model-registry');

/*
 * Branch-owned product type. Item types are written through the tenant-scoped
 * native repository (request databases can differ in multi-tenant mode); this
 * schema is the owning data-shape and index definition for that collection.
 */
const itemTypeSchema = new mongoose.Schema(
  {
    license: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'License',
      required: true,
    },
    branch_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Branch',
      required: true,
    },
    branch_name: {
      type: String,
      trim: true,
      default: '',
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    code: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 12,
      default: '',
    },
    variant_fields: {
      type: [String],
      default: [],
    },
    sizes: {
      type: [String],
      default: [],
    },
    hsn: {
      type: String,
      trim: true,
      default: '',
    },
    gst_rule: {
      type: String,
      trim: true,
      default: '',
    },
    subcategory_id: {
      type: String,
      trim: true,
      default: '',
    },
    subcategory_label: {
      type: String,
      trim: true,
      default: '',
    },
    vertical_id: {
      type: String,
      trim: true,
      default: '',
    },
    categories: {
      type: [String],
      default: [],
    },
    del_status: {
      type: Number,
      default: 0,
    },
    seeded_by: {
      type: String,
      trim: true,
      default: '',
    },
    catalog_version: {
      type: Number,
      default: 0,
    },
    created_by: {
      type: String,
      trim: true,
      default: '',
    },
    updated_by: {
      type: String,
      trim: true,
      default: '',
    },
    deleted_by: {
      type: String,
      trim: true,
      default: '',
    },
    deleted_date: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: {
      createdAt: 'created_date',
      updatedAt: 'updated_date',
    },
    collection: 'item_types',
  }
);

/* Reads and sync both follow the tenant+branch wall. Name lookup is the
   idempotency lane, subcategory the menu-annotation lane, and updated_date the
   checkpoint walk used by synchronization. These are ordinary non-unique
   indexes: legacy databases may already contain case-variant duplicate names,
   so uniqueness is a migration decision rather than a hidden index-build
   failure. */
itemTypeSchema.index({ license: 1, branch_id: 1, name: 1 });
itemTypeSchema.index({ license: 1, branch_id: 1, subcategory_id: 1 });
itemTypeSchema.index({ license: 1, branch_id: 1, updated_date: 1 });

module.exports = defineModel('ItemType', itemTypeSchema);
