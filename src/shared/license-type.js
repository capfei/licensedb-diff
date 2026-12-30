/**
 * Look up the license type and OSI approval of an entry from the two stored
 * license lists. ScanCode publishes the type and SPDX the approval, so each
 * list fills in what the other lacks, joined on the SPDX identifier.
 * @param {Array<object>} scancodeIndex ScanCode LicenseDB index.json
 * @param {Array<object>} spdxLicenses licenses from the SPDX licenses.json
 * @returns {(entry: {source: string, key: string, spdx: string}) => {category: string, osiApproved: boolean}}
 *   category is '' when neither list has one.
 */
export function createLicenseTypeLookup(scancodeIndex, spdxLicenses) {
  const byKey = new Map();
  const bySpdx = new Map();
  const byOtherSpdx = new Map();
  for (const item of scancodeIndex || []) {
    if (!item?.category) continue;
    byKey.set(item.license_key, item.category);
    if (item.spdx_license_key) bySpdx.set(item.spdx_license_key, item.category);
    // Mostly retired identifiers, such as GPL-2.0 for GPL-2.0-only.
    for (const id of item.other_spdx_license_keys || []) byOtherSpdx.set(id, item.category);
  }
  const osiApproved = new Set();
  for (const item of spdxLicenses || []) {
    if (item?.isOsiApproved === true) osiApproved.add(item.licenseId);
  }

  return ({ source, key, spdx }) => ({
    category: (source === 'spdx'
      ? bySpdx.get(spdx) || byOtherSpdx.get(spdx)
      : byKey.get(key)) || '',
    osiApproved: osiApproved.has(spdx)
  });
}
