'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

/*
 * The pages load the vendored copy, while package.json already carries the
 * maintained jQuery dependency. Keeping those two the same is not cosmetic:
 * the obsolete 3.3.x selector engine registered a top-level unload listener,
 * which modern Chrome reports as a permissions-policy violation on every
 * page. The maintained copy only uses that legacy fallback inside framed
 * documents, so the ordinary POS shell stays quiet.
 */
test('the vendored jquery runtime is the maintained dependency copy', () => {
  const root = path.join(__dirname, '..');
  const vendored = fs.readFileSync(path.join(root, 'frontend/static/script/js/jquery.min.js'), 'utf8');
  const dependency = fs.readFileSync(path.join(root, 'node_modules/jquery/dist/jquery.min.js'), 'utf8');
  assert.match(vendored, /^\/\*! jQuery v3\.7\.1/);
  assert.equal(vendored, dependency);
});
