// src/db/migrations/index.js
//
// The migration registry, in the order they run. See ../migrations.js for the
// contract (forward-only, idempotent up(db), ledger in schema_migrations).
//
// Naming: NNN-kebab-summary, zero-padded so lexical order = run order.
// Add new entries at the END; never edit or remove a shipped one - a database
// that already applied it will simply skip it, and one that has not will run
// exactly what every other database ran.
//
// When you add a migration, bump API_SCHEMA_VERSION in
// constants/runtime.constants.js in the same commit.

module.exports = [
  {
    id: '001-business-cloud-daily-indexes',
    description: 'Bound Business daily sales and historical-sale refund reads by branch and date',
    up: require('../../services/business-cloud-reports').ensureCloudReportingIndexes,
  },
  {
    id: '002-repair-demo-document-lines',
    description: 'Repair untouched demo document line fields and restaurant supply purchases',
    up: require('../../services/demo-repair').repairDemoRecords,
  },
  {
    id: '003-universal-search-indexes',
    description: 'Index shop record identifiers and name prefixes for header search',
    up: require('./universal-search'),
  },
  {
    id: '004-employee-search-indexes',
    description: 'Index employee names and sign-in details for main search',
    up: (db) =>
      require('./universal-search')(
        db,
        require('../../services/search-providers').providers.filter((p) => p.route === 'users')
      ),
  },
  {
    id: '005-sku-scheme-backstops',
    description: 'Collapse duplicate SKU schemes, add unique backstops, seed local sequence lanes',
    up: require('./sku-scheme-backstops'),
  },
  {
    id: '006-sku-scheme-business-default',
    description:
      'Collapse redundant item-type SKU schemes into the business default or subcategory overrides',
    up: require('./sku-scheme-business-default'),
  },
  {
    id: '007-identifier-generation-repair',
    description:
      'Preserve pre-consent scheme generation where consent is absent and remove invalid scheme templates',
    up: require('./identifier-generation-repair'),
  },
];
