'use strict';

jest.mock('../../../src/controllers/install.controller', () => ({
  add: jest.fn(),
  cleanup: jest.fn(),
  status: jest.fn(),
  catalog: jest.fn(),
  bootstrapCredentials: jest.fn(),
  wizard: jest.fn(),
}));

jest.mock('../../../src/middleware/install.validation', () => ({
  validateInstallation: [],
  validateCleanup: [],
  validateWizard: [],
  mapWizardPayload: jest.fn((req, res, next) => next()),
  verifyInstallationCredentials: jest.fn((req, res, next) => next()),
  validateWizard: [],
  mapWizardPayload: jest.fn((req, res, next) => next()),
}));

const router = require('../../../src/routes/install.routes');

describe('install.routes', () => {
  test('exposes install routes', () => {
    const paths = router.stack
      .filter((layer) => layer.route)
      .map((layer) => `${Object.keys(layer.route.methods)[0]} ${layer.route.path}`);
    expect(paths).toEqual(
      expect.arrayContaining([
        'get /status',
        'get /catalog',
        'get /bootstrap-credentials',
        'post /wizard',
        'post /add',
        'post /',
        'post /cleanup',
      ])
    );
  });
});
