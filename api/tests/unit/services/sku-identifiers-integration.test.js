const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

/* The Mongo-backed suites use node's native test runner because the driver
   serializes Map-based handshake metadata poorly inside Jest's VM. They are
   still acceptance regression tests for this vertical slice, so the normal
   API suite executes them through these child-process wrappers. */
const suites = [
  '../../sku-schemes.integration.cjs',
  '../../sku-scheme-migration.integration.cjs',
  '../../internal-identifier-settings.integration.cjs',
  '../../identifier-repair.integration.cjs',
  '../../sku-schemes-route.cjs',
];

for (const suite of suites) {
  test(`${path.basename(suite)} against its executable harness`, async () => {
    try {
      await promisify(execFile)(
        process.execPath,
        ['--test', path.join(__dirname, suite)],
        { timeout: 120000, maxBuffer: 2 * 1024 * 1024 }
      );
    } catch (error) {
      throw new Error(`${error.stdout || ''}\n${error.stderr || error.message}`, { cause: error });
    }
  }, 130000);
}
