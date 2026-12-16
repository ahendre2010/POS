'use strict';

const {
  parseSaleBusinessDate,
  validSaleBusinessTimezone,
} = require('../../../src/helpers/sale-business-date');

describe('sale business date parsing', () => {
  test('interprets the till picker wall time in the branch zone, not server TZ', () => {
    expect(parseSaleBusinessDate('2026/12/15 11:35 PM', 'Asia/Calcutta').toISOString()).toBe(
      '2026-12-15T18:05:00.000Z'
    );
    expect(parseSaleBusinessDate('2026/12/15 11:35 PM', 'America/New_York').toISOString()).toBe(
      '2026-12-16T04:35:00.000Z'
    );
  });

  test('accepts branch-local midnight boundary wall times unchanged', () => {
    expect(parseSaleBusinessDate('2026/12/16 12:10 AM', 'Asia/Calcutta').toISOString()).toBe(
      '2026-12-15T18:40:00.000Z'
    );
    expect(parseSaleBusinessDate('2026/12/15 11:59 PM', 'Asia/Calcutta').toISOString()).toBe(
      '2026-12-15T18:29:00.000Z'
    );
  });

  test('does not reinterpret timestamps carrying an explicit zone', () => {
    expect(parseSaleBusinessDate('2026-12-15T18:05:00.000Z', 'Asia/Calcutta').toISOString()).toBe(
      '2026-12-15T18:05:00.000Z'
    );
    expect(parseSaleBusinessDate('2026-12-15T23:35:00+05:30', 'Asia/Calcutta').toISOString()).toBe(
      '2026-12-15T18:05:00.000Z'
    );
    expect(
      parseSaleBusinessDate('Tue Dec 15 2026 23:35:00 GMT+0530', 'Asia/Calcutta').toISOString()
    ).toBe('2026-12-15T18:05:00.000Z');
  });

  test('does not depend on the server process timezone', () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      expect(parseSaleBusinessDate('2026/12/15 11:35 PM', 'Asia/Calcutta').toISOString()).toBe(
        '2026-12-15T18:05:00.000Z'
      );
      process.env.TZ = 'Asia/Tokyo';
      expect(parseSaleBusinessDate('2026/12/15 11:35 PM', 'Asia/Calcutta').toISOString()).toBe(
        '2026-12-15T18:05:00.000Z'
      );
    } finally {
      process.env.TZ = previous;
    }
  });

  test('accepts the API detail view wall-clock form', () => {
    expect(parseSaleBusinessDate('12/15/2026 11:35 pm', 'Asia/Calcutta').toISOString()).toBe(
      '2026-12-15T18:05:00.000Z'
    );
  });

  test('Date input is an instant and invalid input is rejected', () => {
    const at = new Date('2026-12-15T18:05:00.000Z');
    expect(parseSaleBusinessDate(at, 'Asia/Calcutta').toISOString()).toBe(at.toISOString());
    expect(() => parseSaleBusinessDate('not a date', 'Asia/Calcutta')).toThrow(
      'Invalid sale date.'
    );
  });

  test('unknown zones fall back to UTC deterministically', () => {
    expect(validSaleBusinessTimezone('not/a-zone')).toBe('UTC');
    expect(parseSaleBusinessDate('2026/12/15 11:35 PM', 'not/a-zone').toISOString()).toBe(
      '2026-12-15T23:35:00.000Z'
    );
  });
});
