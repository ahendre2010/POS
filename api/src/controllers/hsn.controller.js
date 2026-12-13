'use strict';

const hsnCodes = require('../services/hsn-codes');

/* Read-only reference lookups. Any authenticated user of the installation may
   search - this is public government reference data, not business data. */
async function search(req, res) {
  const rows = hsnCodes.search(req.query.q, { limit: req.query.limit });
  return res.json({ type: 'success', message: 'OK', data: rows });
}

async function rateSuggestion(req, res) {
  const suggestion = hsnCodes.suggestRate(
    req.query.hsn,
    req.query.saleValue,
    req.query.at
  );
  return res.json({ type: 'success', message: 'OK', data: suggestion });
}

module.exports = { search, rateSuggestion };
