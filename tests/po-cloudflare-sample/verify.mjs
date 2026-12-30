import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';

function bundleContains(pattern, text) {
  return globSync(pattern).some((file) => readFileSync(file, 'utf8').includes(text));
}
assert(bundleContains('dist/*.js', 'sample-worker-ready'), 'Missing sample route in Worker');
const { host } = JSON.parse(readFileSync('dist/assets/plugins/compositions.json', 'utf8'));
assert(
  Object.values(host.slotOwnership).some((slot) => slot.packageName === '@example/po-sample-status'),
  'Missing sample plugin in host composition',
);
assert(
  bundleContains('dist/assets/plugins/**/*.js', 'View sample Worker status'),
  'Missing sample settings panel in browser assets',
);
