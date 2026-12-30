import test from 'node:test';
import assert from 'node:assert/strict';
import { createLicenseTypeLookup } from '../src/shared/license-type.js';
import { decodeText } from '../src/shared/read-text-file.js';

const lookup = createLicenseTypeLookup([
  { license_key: 'mit', category: 'Permissive', spdx_license_key: 'MIT', other_spdx_license_keys: [] },
  { license_key: 'gpl-2.0', category: 'Copyleft', spdx_license_key: 'GPL-2.0-only', other_spdx_license_keys: ['GPL-2.0'] },
  { license_key: 'old', category: 'Commercial', spdx_license_key: null }
], [
  { licenseId: 'MIT', isOsiApproved: true },
  { licenseId: 'GPL-2.0', isOsiApproved: true },
  { licenseId: 'Other', isOsiApproved: false }
]);

test('each source gets the field it lacks from the other', () => {
  const expected = { category: 'Permissive', osiApproved: true };
  assert.deepEqual(lookup({ source: 'licensedb', key: 'mit', spdx: 'MIT' }), expected);
  assert.deepEqual(lookup({ source: 'spdx', key: 'MIT', spdx: 'MIT' }), expected);
});

test('a retired SPDX identifier still finds its type', () => {
  assert.equal(lookup({ source: 'spdx', key: 'GPL-2.0', spdx: 'GPL-2.0' }).category, 'Copyleft');
});

test('unknown entries and missing lists give no labels', () => {
  const none = { category: '', osiApproved: false };
  assert.deepEqual(lookup({ source: 'spdx', key: 'Other', spdx: 'Other' }), none);
  assert.deepEqual(createLicenseTypeLookup(null, undefined)({ source: 'spdx', key: 'MIT', spdx: 'MIT' }), none);
  assert.deepEqual(lookup({ source: 'licensedb', key: 'old', spdx: 'old' }), { category: 'Commercial', osiApproved: false });
});

test('text files are decoded and other files refused', () => {
  const decode = (...bytes) => decodeText(new Uint8Array(bytes).buffer);
  assert.equal(decode(0xef, 0xbb, 0xbf, 0x41), 'A');
  assert.equal(decode(0xc2, 0xa9), '©');
  assert.equal(decode(0xa9), '©');
  assert.equal(decode(0xff, 0xfe, 0x41, 0x00), 'A');
  assert.equal(decode(0xfe, 0xff, 0x00, 0x41), 'A');
  assert.equal(decode(...Buffer.from('%PDF-1.7')), null);
  assert.equal(decode(0x50, 0x4b, 0x03, 0x04, 0x00), null);
});
