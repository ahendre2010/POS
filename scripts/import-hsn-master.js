#!/usr/bin/env node
'use strict';

/*
 * Convert the official CBIC HSN/SAC master workbook into the committed JSON
 * seed at api/src/data/hsn-master.json.
 *
 * Usage: node scripts/import-hsn-master.js <path-to-HSN_SAC.xlsx>
 *
 * The workbook is the same directory the GST portal offers under
 * Services > User Services > Search HSN Code > "Download HSN Directory in
 * Excel Format" - two sheets, HSN_MSTR (HSN_CD, HSN_Description) and SAC_MSTR
 * (SAC_CD, SAC_Description). The xlsx itself is NOT committed: it is a large
 * binary the operator already has, and the JSON is the build artifact.
 * Requires the optional `xlsx` package only at conversion time (the POS
 * runtime reads the JSON, never the workbook).
 */

const fs = require('fs');
const path = require('path');

function main() {
  const input = process.argv[2];
  if (!input || !fs.existsSync(input)) {
    console.error('usage: node scripts/import-hsn-master.js <path-to-HSN_SAC.xlsx>');
    process.exit(1);
  }
  let XLSX;
  try {
    XLSX = require('xlsx');
  } catch (e) {
    console.error('requires the xlsx package at conversion time: npm install --no-save xlsx');
    process.exit(1);
  }
  const wb = XLSX.readFile(input);
  const rows = (sheet, keyCol, descCol) => {
    const ws = wb.Sheets[sheet];
    if (!ws) throw new Error(`sheet ${sheet} missing`);
    return XLSX.utils.sheet_to_json(ws, { defval: '' })
      .map((r) => [String(r[keyCol]).trim(), String(r[descCol]).trim()])
      .filter(([code, desc]) => code && desc);
  };
  const out = {
    source: 'CBIC HSN/SAC master (GST portal HSN directory)',
    hsn: rows('HSN_MSTR', 'HSN_CD', 'HSN_Description'),
    sac: rows('SAC_MSTR', 'SAC_CD', 'SAC_Description'),
  };
  const dest = path.join(__dirname, '..', 'api', 'src', 'data', 'hsn-master.json');
  fs.writeFileSync(dest, JSON.stringify(out));
  console.log(`wrote ${dest}: ${out.hsn.length} HSN, ${out.sac.length} SAC`);
}

main();
