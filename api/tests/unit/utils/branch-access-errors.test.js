'use strict';

const { fail } = require('../../../src/utils/branch-access');
const errorHandler = require('../../../src/middleware/errorHandler');

describe('branch access operational errors', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => console.error.mockRestore());

  test('validation failures retain their intended HTTP status through the central handler', () => {
    let thrown;
    try {
      fail('That item type already has a SKU scheme.', 409);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ statusCode: 409, status: 409, isOperational: true });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    errorHandler.errorHandler(thrown, { originalUrl: '/api/setup/sku-schemes' }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        message: 'That item type already has a SKU scheme.',
      })
    );
  });

  test('malformed tenant identifiers fail closed as a 403 rather than a BSON 500', async () => {
    const { context } = require('../../../src/utils/branch-access');
    await expect(
      context({
        tenantContext: { branchId: 'not-an-objectid', licenseId: '0123456789ab0123456789ab' },
        db: { collection: () => ({ findOne: async () => null }) },
      })
    ).rejects.toMatchObject({ statusCode: 403, isOperational: true });
  });
});
