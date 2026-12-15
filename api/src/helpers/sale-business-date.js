'use strict';

const moment = require('moment-timezone');

/*
 * Sale payloads cross two different kinds of clock value:
 *
 * - the till's date picker sends wall time such as "2026/12/15 11:35 PM";
 *   that string means the clock on the branch wall, wherever this server runs;
 * - API clients may send an ISO timestamp ending in Z or an offset, which is
 *   already one exact instant and must pass through unchanged.
 *
 * JavaScript's Date constructor silently chooses the server timezone for the
 * first form. That makes the same sale correct on one host and offset-shifted
 * on another. This parser is the single boundary where the branch timezone is
 * applied to sale business dates.
 */
const WALL_CLOCK_FORMATS = [
  'YYYY/MM/DD hh:mm:ss A',
  'YYYY/MM/DD hh:mm A',
  'YYYY/MM/DD HH:mm:ss',
  'YYYY/MM/DD HH:mm',
  'YYYY-MM-DD hh:mm:ss A',
  'YYYY-MM-DD hh:mm A',
  'YYYY-MM-DD HH:mm:ss',
  'YYYY-MM-DD HH:mm',
  'YYYY-MM-DDTHH:mm:ss',
  'YYYY-MM-DDTHH:mm',
  'MM/DD/YYYY hh:mm:ss A',
  'MM/DD/YYYY hh:mm A',
  'MM/DD/YYYY HH:mm:ss',
  'MM/DD/YYYY HH:mm',
  'YYYY-MM-DD',
  'YYYY/MM/DD',
  'MM/DD/YYYY',
];

const EXPLICIT_ZONE = /(?:z|[+-]\d{2}:?\d{2})\s*$/i;
const RFC_ZONE = /\b(?:gmt|utc)(?:[+-]\d{2}:?\d{2})?\b/i;

const validZone = (timezone) => (moment.tz.zone(timezone) ? timezone : 'UTC');

function parseSaleBusinessDate(input, timezone = 'UTC') {
  const zone = validZone(timezone);

  if (input === undefined || input === null || input === '') {
    const now = new Date();
    if (!Number.isFinite(now.getTime())) throw new Error('Invalid sale date.');
    return now;
  }

  if (input instanceof Date) {
    if (!Number.isFinite(input.getTime())) throw new Error('Invalid sale date.');
    return new Date(input.getTime());
  }

  if (moment.isMoment && moment.isMoment(input)) {
    if (!input.isValid()) throw new Error('Invalid sale date.');
    return input.toDate();
  }

  if (typeof input === 'number' && Number.isFinite(input)) {
    const numeric = new Date(input);
    if (!Number.isFinite(numeric.getTime())) throw new Error('Invalid sale date.');
    return numeric;
  }

  if (typeof input !== 'string') throw new Error('Invalid sale date.');
  const value = input.trim();
  if (!value) return parseSaleBusinessDate(null, zone);

  // An explicit offset already names the instant. Re-reading it in the branch
  // zone would move it by that zone's offset, which is the defect this helper
  // exists to prevent.
  if (EXPLICIT_ZONE.test(value) || RFC_ZONE.test(value)) {
    const instant = new Date(value);
    if (!Number.isFinite(instant.getTime())) throw new Error('Invalid sale date.');
    return instant;
  }

  // moment strict tokens distinguish AM from am; the API detail view uses
  // lowercase, while the date picker uses uppercase. Both are wall time.
  const normalized = value.replace(/\s[ap]m$/i, (suffix) => suffix.toUpperCase());
  const wallClock = moment.tz(normalized, WALL_CLOCK_FORMATS, true, zone);
  if (wallClock.isValid()) return wallClock.toDate();

  throw new Error('Invalid sale date.');
}

module.exports = {
  parseSaleBusinessDate,
  validSaleBusinessTimezone: validZone,
};
