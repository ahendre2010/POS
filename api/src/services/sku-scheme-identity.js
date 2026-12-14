'use strict';

/*
 * Stable identity for logical SKU scheme rows.
 *
 * Schemes are shared branch configuration and can be created while two
 * installations are offline from one another. A random ObjectId makes the
 * same logical business default or override converge as two documents;
 * a deterministic id derived from license + branch + logical target makes
 * the independent creations one sync document instead. This is not a
 * security boundary - it is convergence identity for configuration data.
 */

const crypto = require('node:crypto');
const { ObjectId } = require('mongodb');

const text = (value) => String(value || '');

function stableSchemeId(wall, { itemType = '', subcategoryId = '' } = {}) {
  const logicalKey = [
    'sku-scheme',
    text(wall.license),
    text(wall.branch_id),
    itemType ? 'item-type' : subcategoryId ? 'subcategory' : 'business-default',
    text(itemType),
    text(subcategoryId),
  ].join('\u001f');
  const hex = crypto.createHash('sha256').update(logicalKey).digest('hex').slice(0, 24);
  return new ObjectId(hex);
}

module.exports = { stableSchemeId };
