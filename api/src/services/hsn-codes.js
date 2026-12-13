'use strict';

/*
 * HSN/SAC reference data and GST rate suggestions.
 *
 * WHY IN-PROCESS JSON AND NOT A COLLECTION: the master is identical on every
 * installation (21,935 HSN + 681 SAC codes, the official CBIC directory the
 * GST portal itself offers for download). It is reference data like the
 * wording catalogs - never written by a shop, never edited, replaced only
 * when the file is regenerated. A collection would mean seeding 21k documents
 * per installation, answering sync questions about data that can never
 * diverge, and querying Mongo for what is a memory scan either way. Loading
 * the file once at module load is simpler on every axis that matters.
 *
 * THE RATES ARE NOT IN THE MASTER. The official directory is code+description
 * only; rates exist solely in rate notifications. `gst-rate-table.json` is a
 * curated, effective-dated table for the chapters retail shops actually use,
 * and the answer always carries its source and the caveat that the shop
 * confirms with its CA. Unknown chapters return NO rate rather than a guess -
 * a wrong tax rate silently applied is far worse than no suggestion.
 *
 * THE PRICE-THRESHOLD RULE is the whole point: since 22 Sep 2025 apparel and
 * footwear are 5% at or below Rs.2,500 per piece/pair and 18% above it (and
 * before that 5%/12% around Rs.1,000), so the rate is a function of
 * (heading, sale value, date), never of the HSN alone.
 */

const fs = require('fs');
const path = require('path');

const MASTER_PATH = path.join(__dirname, '..', 'data', 'hsn-master.json');
const RATES_PATH = path.join(__dirname, '..', 'data', 'gst-rate-table.json');

let cache = null;

function load() {
  if (cache) return cache;
  const master = JSON.parse(fs.readFileSync(MASTER_PATH, 'utf8'));
  const rateTable = JSON.parse(fs.readFileSync(RATES_PATH, 'utf8'));
  const hsn = master.hsn.map(([code, description]) => ({
    code: String(code),
    description: String(description),
  }));
  const sac = master.sac.map(([code, description]) => ({
    code: String(code),
    description: String(description),
  }));
  cache = { hsn, sac, rateTable, source: master.source };
  return cache;
}

const MAX_RESULTS = 25;

/*
 * Search by code prefix first, then description substring. A numeric query is
 * almost always a code being typed; a word is almost always a description.
 * Both are capped - the typeahead never needs more than a screenful.
 */
function search(query, { limit = MAX_RESULTS } = {}) {
  const { hsn } = load();
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const cap = Math.min(Math.max(Number(limit) || MAX_RESULTS, 1), 50);
  const codePrefix = [];
  const descHits = [];
  for (const row of hsn) {
    if (row.code.startsWith(q)) codePrefix.push(row);
    else if (row.description.toLowerCase().includes(q)) descHits.push(row);
    if (codePrefix.length >= cap && descHits.length >= cap) break;
  }
  return codePrefix.concat(descHits).slice(0, cap);
}

function lookup(code) {
  const { hsn } = load();
  const c = String(code || '').trim();
  if (!c) return null;
  /* Longest prefix wins: an 8-digit line item matches its own row first and
     its 4/2-digit parents after, which is how the rate rules are keyed. */
  const exact = hsn.find((row) => row.code === c);
  return exact || null;
}

function asDate(value) {
  if (!value) return new Date();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function ruleMatches(rule, code) {
  const chapter = code.slice(0, 2);
  const heading4 = code.slice(0, 4);
  const heading6 = code.slice(0, 6);
  const m = rule.match || {};
  if (m.excludeHeadings && m.excludeHeadings.some((h) => code.startsWith(h) || heading4 === h)) {
    return false;
  }
  if (m.headings && (m.headings.includes(heading4) || m.headings.includes(heading6))) return true;
  if (m.extraHeadings && (m.extraHeadings.includes(heading6) || m.extraHeadings.includes(heading4))) return true;
  if (m.chapters && m.chapters.includes(chapter)) return true;
  return false;
}

/* More specific matches win: a heading-level rule beats its chapter rule. */
function specificity(rule) {
  const m = rule.match || {};
  if ((m.headings && m.headings.length) || (m.extraHeadings && m.extraHeadings.length)) return 2;
  if (m.chapters && m.chapters.length) return 1;
  return 0;
}

/*
 * Resolve (hsn, saleValue, date) -> rate suggestion, or an honest null-rate
 * answer when nothing curated covers the chapter.
 */
function suggestRate(code, saleValue, at) {
  const { rateTable } = load();
  const c = String(code || '').trim();
  if (!c) return { found: false, reason: 'no-hsn' };
  const when = asDate(at);
  const value = Number(saleValue);
  const matching = rateTable.rules
    .filter((rule) => ruleMatches(rule, c))
    .sort((a, b) => specificity(b) - specificity(a));
  if (!matching.length) {
    return {
      found: false,
      reason: 'uncovered-chapter',
      caveat: rateTable.caveat,
    };
  }
  const rule = matching[0];
  const effective = new Date(rule.effectiveFrom);
  const usePrior = when < effective;
  const out = {
    found: true,
    ruleId: rule.id,
    description: rule.description,
    source: rule.source,
    uncertain: !!rule.uncertain,
    caveat: rateTable.caveat,
    effectiveFrom: rule.effectiveFrom,
  };
  if (rule.thresholdSaleValue != null) {
    const threshold = usePrior && rule.priorThresholdSaleValue != null
      ? rule.priorThresholdSaleValue
      : rule.thresholdSaleValue;
    const low = usePrior && rule.priorLowRate != null ? rule.priorLowRate : rule.lowRate;
    const high = usePrior && rule.priorHighRate != null ? rule.priorHighRate : rule.highRate;
    if (!Number.isFinite(value)) {
      return {
        ...out,
        rate: null,
        thresholdSaleValue: threshold,
        thresholdBasis: rule.thresholdBasis,
        reason: 'sale-value-required',
        lowRate: low,
        highRate: high,
      };
    }
    return {
      ...out,
      rate: value <= threshold ? low : high,
      thresholdSaleValue: threshold,
      thresholdBasis: rule.thresholdBasis,
      lowRate: low,
      highRate: high,
      rateBasis: value <= threshold ? 'at-or-below-threshold' : 'above-threshold',
    };
  }
  return { ...out, rate: usePrior && rule.priorRate != null ? rule.priorRate : rule.rate };
}

module.exports = { search, lookup, suggestRate, load };
