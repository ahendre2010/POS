'use strict';

const {
  validateTemplate,
  render,
  lengthWarning,
  LENGTH_GUIDANCE,
} = require('../../../src/services/sku-template');

describe('sku-template', () => {
  test('validates exactly one bounded sequence segment and known tokens', () => {
    expect(validateTemplate('{type}-{brand}-{seq:3}').ok).toBe(true);
    expect(validateTemplate('{type}-{brand}').errors.join(' ')).toContain('exactly one {seq:n}');
    expect(validateTemplate('{type}-{seq:3}-{seq:2}').errors.join(' ')).toContain(
      'exactly one {seq:n}'
    );
    expect(validateTemplate('{type}-{material}-{seq:3}').errors.join(' ')).toContain(
      'Unknown segment'
    );
    expect(validateTemplate('{type}-BAD CODE-{seq:3}').errors.join(' ')).toContain('Constant text');
  });

  test('blank optional attributes collapse without doubled or edge dashes', () => {
    expect(
      render('{type}-{brand}-{colour}-{size}-{seq:3}', {
        typeCode: 'BRA',
        attributes: { brand: '', colour: 'White', size: '32-C' },
        seq: 1,
      })
    ).toBe('BRA-WH-32C-001');
    expect(
      render('{type}-{brand}-{colour}-{size}-{seq:3}', {
        typeCode: 'BRA',
        attributes: {},
        seq: 1,
      })
    ).toBe('BRA-001');
  });

  test('long realistic garment SKUs stay readable while length remains a soft warning', () => {
    const sku = render('{type}-{brand}-{colour}-{size}-{seq:3}', {
      typeCode: 'BRA',
      attributes: { brand: 'Amanté', colour: 'White', size: '32-C' },
      seq: 1,
    });
    expect(sku).toBe('BRA-AMAN-WH-32C-001');
    expect(sku.length).toBeGreaterThan(LENGTH_GUIDANCE);
    expect(lengthWarning(sku)).toContain('scanning guidance');
  });

  test('a render inside the guidance uses the same predictable caps', () => {
    const sku = render('{type}-{brand}-{seq:3}', {
      typeCode: 'SHT',
      attributes: { brand: 'Nike' },
      seq: 7,
    });
    expect(sku).toBe('SHT-NKE-007');
    expect(lengthWarning('X'.repeat(LENGTH_GUIDANCE + 1))).toContain('scanning guidance');
  });
});
