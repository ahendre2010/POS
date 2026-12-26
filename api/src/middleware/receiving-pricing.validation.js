'use strict';

const { body } = require('express-validator');

const MAX_PRICE_UPDATE_ROWS = 500;

function blank(value) {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  );
}

function numericPrice(value) {
  return typeof value === 'number' || typeof value === 'string';
}

const validateReceivingPricing = [
  body('price_updates')
    .optional()
    .isArray({ max: MAX_PRICE_UPDATE_ROWS })
    .withMessage(`Reviewed receiving price rows, at most ${MAX_PRICE_UPDATE_ROWS}`)
    .custom(
      (rows) =>
        Array.isArray(rows) &&
        rows.every((row) => row && (!blank(row.selling_price) || !blank(row.mrp_price)))
    )
    .withMessage('Each pricing row must decide a selling price or MRP')
    .custom(
      (rows) =>
        Array.isArray(rows) && new Set(rows.map((row) => String(row.item_id))).size === rows.length
    )
    .withMessage('A pricing row names the same item more than once'),

  body('price_updates.*.item_id')
    .notEmpty()
    .withMessage('Pricing row item ID is required')
    .isMongoId()
    .withMessage('Pricing row item ID must be a MongoDB object id'),

  body('price_updates.*.selling_price')
    .customSanitizer((value) =>
      value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value
    )
    .optional()
    .custom(numericPrice)
    .isFloat({ min: 0 })
    .withMessage('Pricing row selling price must be non-negative'),

  body('price_updates.*.mrp_price')
    .customSanitizer((value) =>
      value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value
    )
    .optional()
    .custom(numericPrice)
    .isFloat({ min: 0 })
    .withMessage('Pricing row MRP must be non-negative'),
];

module.exports = { validateReceivingPricing };
