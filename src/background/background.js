// Background script entry
'use strict';
console.log('Background script loaded.');

import DiffMatchPatch from "../lib/diff_match_patch.js";
import { SCAN_DEFAULTS, SCAN_ENDPOINTS } from "../shared/scan-defaults.js";
import { UI_DEFAULTS, BADGE_STYLES, BADGE_DEFAULT } from "../shared/ui-defaults.js";
import ext from "../shared/ext-api.js";
import { buildIndex, rankMatches, compileTemplate, matchTemplate } from "../shared/matcher.js";
import { createLicenseTypeLookup } from "../shared/license-type.js";

const AUTO_REFRESH_ALARM = 'licensedb-auto-refresh';
const AUTO_REFRESH_DAYS = 14;

// configuration constants
const CONFIG = {
  scan: {
    maxResults: SCAN_DEFAULTS.maxResults,
    finalThresholdPct: SCAN_DEFAULTS.minSimilarityPct
  }
};

function updateBadge(color) {
  const style = BADGE_STYLES[color] || BADGE_STYLES[BADGE_DEFAULT];
  ext.action.setBadgeText({ text: style.text });
  ext.action.setBadgeBackgroundColor({ color: style.color });
}

const FILTER_OPTIONS = Object.freeze({ LICENSES: 'licenses', EXCEPTIONS: 'exceptions', BOTH: 'both' });
const SOURCES = Object.freeze({ LICENSEDB: 'licensedb', SPDX: 'spdx' });
const SPDX_URLS = Object.freeze({
  licenses: SCAN_ENDPOINTS.spdxLicensesJson,
  exceptions: SCAN_ENDPOINTS.spdxExceptionsJson
});
let currentScanFilter = FILTER_OPTIONS.BOTH;

function normalizeFilter(value) {
  return Object.values(FILTER_OPTIONS).includes(value) ? value : FILTER_OPTIONS.BOTH;
}

function normalizeSource(value) {
  return ['both', 'licensedb', 'spdx'].includes(value) ? value : 'both';
}

currentScanFilter = normalizeFilter(UI_DEFAULTS.scanFilter);

const dmp = new DiffMatchPatch();
// In-memory search index shared by every tab: Promise<{ index, texts }>
let searchIndexPromise = null;

// Track which tabs are currently running scans: tabId -> { cancelled, traceId }
const activeScans = new Map();
let scanTraceCounter = 0;

class ScanCancelledError extends Error {
  constructor(traceId) {
    super('Scan cancelled');
    this.name = 'ScanCancelledError';
    this.traceId = traceId;
  }
}

// Tab events are only watched while a scan is running. A permanent listener
// would wake the background script on every navigation in every tab.
function onScanTabRemoved(tabId) {
  cancelScanForTab(tabId, 'tab closed');
}

function onScanTabUpdated(tabId, changeInfo) {
  if (changeInfo.status === 'loading') cancelScanForTab(tabId, 'tab navigated');
}

function beginScan(tabId, controller) {
  if (!activeScans.size) {
    ext.tabs.onRemoved.addListener(onScanTabRemoved);
    ext.tabs.onUpdated.addListener(onScanTabUpdated);
  }
  activeScans.set(tabId, controller);
}

function endScan(tabId, controller) {
  // A cancelled scan may unwind after a replacement scan has registered.
  if (activeScans.get(tabId) !== controller) return;
  activeScans.delete(tabId);
  if (!activeScans.size) {
    ext.tabs.onRemoved.removeListener(onScanTabRemoved);
    ext.tabs.onUpdated.removeListener(onScanTabUpdated);
  }
}

function cancelScanForTab(tabId, reason = 'user closed panel') {
  const controller = activeScans.get(tabId);
  if (!controller) return false;
  controller.cancelled = true;
  // Free the slot now so a replacement scan can start before this one unwinds.
  endScan(tabId, controller);
  console.info(`[LicenseMatch][${controller.traceId}] scan cancelled (${reason})`, { tabId });
  return true;
}

function nextScanTrace(prefix = 'scan') {
  scanTraceCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${scanTraceCounter}`;
}

// Database version - increment when structure changes
const DB_VERSION = 4;
let dbInstance = null;
let dbOpenPromise = null;
/**
 * Open (and create/upgrade) the IndexedDB database.
 * @returns {Promise<IDBDatabase>}
 */
function openDatabase() {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (dbOpenPromise) return dbOpenPromise;

  dbOpenPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open('LicenseDB', DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('licenses')) {
        db.createObjectStore('licenses', { keyPath: 'license_key' });
      }
      if (!db.objectStoreNames.contains('metadata')) {
        db.createObjectStore('metadata', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('vectors')) {
        db.createObjectStore('vectors', { keyPath: 'license_key' });
      }
      if (!db.objectStoreNames.contains('status')) {
        db.createObjectStore('status', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('spdx_entries')) {
        db.createObjectStore('spdx_entries', { keyPath: 'entry_key' });
      }
      if (!db.objectStoreNames.contains('spdx_vectors')) {
        db.createObjectStore('spdx_vectors', { keyPath: 'entry_key' });
      }
    };

    request.onsuccess = (event) => {
      dbInstance = event.target.result;
      dbInstance.onclose = () => { dbInstance = null; dbOpenPromise = null; };
      dbInstance.onversionchange = () => {
        dbInstance?.close();
        dbInstance = null;
        dbOpenPromise = null;
      };
      resolve(dbInstance);
    };

    request.onerror = (event) => {
      dbOpenPromise = null;
      reject(`IndexedDB error: ${event.target.errorCode}`);
    };
  });

  return dbOpenPromise;
}

/**
 * Promisify a standard IDB request.
 * @template T
 * @param {IDBRequest<T>} request
 * @returns {Promise<T>}
 */
function promisifyRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = e => resolve(e.target.result);
    request.onerror = () => reject(request.error);
  });
}

// Check if database is initialized
async function isDatabaseInitialized() {
  try {
    const db = await openDatabase();
    const tx = db.transaction(['status'], 'readonly');
    const store = tx.objectStore('status');
    try {
      const record = await promisifyRequest(store.get('initialization'));
      // Also check schema version so DB_VERSION bumps trigger a fresh re-init
      return !!(record && record.completed === true && record.schemaVersion === DB_VERSION);
    } catch {
      return false;
    }
  } catch (error) {
    console.error('Error checking database initialization:', error);
    return false;
  }
}

/**
 * Persist the initialization status flag.
 * @returns {Promise<boolean>}
 */
async function markDatabaseInitialized() {
  try {
    const db = await openDatabase();
    const tx = db.transaction(['status'], 'readwrite');
    const store = tx.objectStore('status');
    await promisifyRequest(store.put({
      id: 'initialization',
      completed: true,
      schemaVersion: DB_VERSION,
      timestamp: new Date().toISOString()
    }));
    return true;
  } catch (error) {
    console.error('Error marking database as initialized:', error);
    return false;
  }
}

function makeSpdxEntryKey(kind, id) {
  return `spdx:${kind}:${id}`;
}

function resolveSpdxDetailsUrl(detailsUrl) {
  try {
    return new URL(detailsUrl, `${SCAN_ENDPOINTS.spdxLicensesBase}/`).toString();
  } catch {
    return null;
  }
}

async function getStoreRecord(storeName, key) {
  try {
    const db = await openDatabase();
    const tx = db.transaction([storeName], 'readonly');
    const store = tx.objectStore(storeName);
    return await promisifyRequest(store.get(key));
  } catch {
    return null;
  }
}

async function putStoreRecord(storeName, record) {
  const db = await openDatabase();
  const tx = db.transaction([storeName], 'readwrite');
  const store = tx.objectStore(storeName);
  return promisifyRequest(store.put(record));
}

async function getMetadataEntry(id) {
  const record = await getStoreRecord('metadata', id);
  return record?.data || null;
}

async function setMetadataEntry(id, data) {
  await putStoreRecord('metadata', { id, data });
}

async function isSpdxInitialized() {
  const record = await getStoreRecord('status', 'spdx_initialization');
  return !!(record && record.completed === true);
}

async function markSpdxInitialized(versionInfo = {}) {
  await putStoreRecord('status', {
    id: 'spdx_initialization',
    completed: true,
    timestamp: new Date().toISOString(),
    ...versionInfo
  });
}

function extractSpdxText(kind, detail) {
  const text = kind === 'exception'
    ? (detail?.licenseExceptionText || detail?.licenseText || '')
    : (detail?.licenseText || detail?.standardLicenseTemplate || '');
  return normalizeLicenseText(text || '');
}

function extractSpdxTemplate(kind, detail) {
  if (!detail) return '';
  if (kind === 'exception') {
    return detail.licenseExceptionTemplate || detail.standardLicenseTemplate || '';
  }
  return detail.standardLicenseTemplate || '';
}

// Parse a standardLicenseTemplate into structured segments
function parseSpdxTemplate(templateStr) {
  if (!templateStr || typeof templateStr !== 'string') return null;

  const segments = [];
  const tagRegex = /<<(.*?)>>/gs;
  let lastIndex = 0;
  let match;

  while ((match = tagRegex.exec(templateStr)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: templateStr.slice(lastIndex, match.index) });
    }

    const tagContent = match[1];

    if (tagContent === 'beginOptional') {
      segments.push({ type: 'beginOptional' });
    } else if (tagContent === 'endOptional') {
      segments.push({ type: 'endOptional' });
    } else if (tagContent.startsWith('var;')) {
      const varContent = tagContent.slice(4);
      segments.push({ type: 'var', ...parseTemplateVarFields(varContent) });
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < templateStr.length) {
    segments.push({ type: 'text', value: templateStr.slice(lastIndex) });
  }

  return segments;
}

function parseTemplateVarFields(content) {
  const result = { name: '', original: '', match: '.+?' };

  const nameMatch = content.match(/name="([^"]*)"/);  
  if (nameMatch) result.name = nameMatch[1];

  // match is always the last field: match="..."
  const matchIdx = content.lastIndexOf('match="');
  if (matchIdx !== -1) {
    const matchStart = matchIdx + 7;
    const matchEnd = content.lastIndexOf('"');
    if (matchEnd > matchStart) {
      result.match = content.slice(matchStart, matchEnd).replace(/\\;/g, ';');
    }
  }

  // original is between original="..." and ";match="
  const origIdx = content.indexOf('original="');
  if (origIdx !== -1) {
    const origStart = origIdx + 10;
    const beforeMatch = content.indexOf('";match="');
    if (beforeMatch > origStart) {
      result.original = content.slice(origStart, beforeMatch);
    }
  }

  return result;
}

async function fetchSpdxIndexes(noCache = false) {
  const fetchOptions = noCache ? { cache: 'no-cache' } : undefined;
  const [licensesResp, exceptionsResp] = await Promise.all([
    fetch(SPDX_URLS.licenses, fetchOptions),
    fetch(SPDX_URLS.exceptions, fetchOptions)
  ]);

  if (!licensesResp.ok) throw new Error(`Failed to fetch SPDX licenses: ${licensesResp.statusText}`);
  if (!exceptionsResp.ok) throw new Error(`Failed to fetch SPDX exceptions: ${exceptionsResp.statusText}`);

  const [licensesJson, exceptionsJson] = await Promise.all([
    licensesResp.json(),
    exceptionsResp.json()
  ]);

  // Store all entries (including deprecated) so users can opt in to comparing against them
  const licenses = (licensesJson?.licenses || []);
  const exceptions = (exceptionsJson?.exceptions || []);

  return {
    licenses,
    exceptions,
    versionInfo: {
      licensesVersion: licensesJson?.licenseListVersion || null,
      exceptionsVersion: exceptionsJson?.licenseListVersion || null
    }
  };
}

async function syncSpdxDatabase({ noCache = false, progressStart = null, progressSpan = null } = {}) {
  const { licenses, exceptions, versionInfo } = await fetchSpdxIndexes(noCache);

  await setMetadataEntry('spdx_licenses_index', licenses);
  await setMetadataEntry('spdx_exceptions_index', exceptions);

  const entries = [
    ...licenses.map(item => ({ kind: 'license', item })),
    ...exceptions.map(item => ({ kind: 'exception', item }))
  ];

  const db = await openDatabase();
  let processed = 0;
  let failures = 0;
  const batchSize = 50;

  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, Math.min(i + batchSize, entries.length));
    await Promise.all(batch.map(async ({ kind, item }) => {
      const id = kind === 'exception' ? item.licenseExceptionId : item.licenseId;
      if (!id) return;

      try {
        const detailsUrl = resolveSpdxDetailsUrl(item.detailsUrl);
        if (!detailsUrl) throw new Error(`Invalid details URL for SPDX ${kind}: ${id}`);

        const detailResp = await fetch(detailsUrl, noCache ? { cache: 'no-cache' } : undefined);
        if (!detailResp.ok) throw new Error(`Failed to fetch SPDX ${kind} detail ${id}: ${detailResp.statusText}`);
        const detailJson = await detailResp.json();

        const text = extractSpdxText(kind, detailJson);
        const template = extractSpdxTemplate(kind, detailJson);
        const entryKey = makeSpdxEntryKey(kind, id);
        const data = {
          source: SOURCES.SPDX,
          kind,
          id,
          spdx: id,
          name: item.name || detailJson?.name || id,
          text,
          template,
          detailsUrl,
          reference: item.reference || detailJson?.reference || null,
          seeAlso: item.seeAlso || detailJson?.seeAlso || []
        };

        const entryStore = db.transaction(['spdx_entries'], 'readwrite').objectStore('spdx_entries');
        await promisifyRequest(entryStore.put({ entry_key: entryKey, data }));

        if (text) {
          const vector = createTextVector(text);
          const vectorStore = db.transaction(['spdx_vectors'], 'readwrite').objectStore('spdx_vectors');
          await promisifyRequest(vectorStore.put({ entry_key: entryKey, data: vector }));
        }
      } catch (error) {
        failures++;
        console.error(`Error processing SPDX ${kind} ${id}:`, error);
      }
    }));

    processed += batch.length;
    if (progressStart !== null && progressSpan !== null) {
      const pct = Math.round(progressStart + (processed / entries.length) * progressSpan);
      sendProgressUpdate(pct, `Processing SPDX entries: ${processed}/${entries.length} (${failures} failures)`);
      ext.action.setBadgeText({ text: `${Math.min(99, pct)}%` });
    }
  }

  // Invalidate the search index once after all entries are processed
  searchIndexPromise = null;

  await cacheSpdxListVersion(versionInfo);
  await markSpdxInitialized(versionInfo);

  console.log(`SPDX sync complete. Processed ${processed} entries with ${failures} failures.`);
}

async function ensureSpdxDataInitialized() {
  const initialized = await isSpdxInitialized();
  if (initialized) return true;

  console.log('SPDX data not initialized. Starting sync...');
  await syncSpdxDatabase({ noCache: false });
  return true;
}

// Startup, install and the first scan can all ask for the database at once;
// they share one download instead of each starting their own.
let databaseLoadPromise = null;
function preloadLicenseDatabase() {
  databaseLoadPromise ||= loadLicenseDatabase().finally(() => { databaseLoadPromise = null; });
  return databaseLoadPromise;
}

async function loadLicenseDatabase() {
  try {
    // Check if already initialized
    const isInitialized = await isDatabaseInitialized();
    if (isInitialized) {
      console.log('License database already initialized');
      await ensureSpdxDataInitialized();
      return true;
    }

    console.log('Starting license database initialization...');
    updateBadge('orange');

    // First, fetch the license index
    const indexResponse = await fetch(SCAN_ENDPOINTS.scancodeIndexJson);
    if (!indexResponse.ok) throw new Error(`Failed to fetch license index: ${indexResponse.status}`);
    const licenseList = await indexResponse.json();

    // Store all licenses (including deprecated) so users can choose to include them
    const licenses = licenseList;
    console.log(`Found ${licenses.length} licenses (including deprecated)`);

    // Store the index
    const db = await openDatabase();
    const metadataStore = db.transaction(['metadata'], 'readwrite')
      .objectStore('metadata');
    await promisifyRequest(metadataStore.put({ id: 'index', data: licenses }));

    // Process licenses in batches
    const batchSize = 50;
    const totalLicenses = licenses.length;
    let processed = 0;
    let failures = 0;

    for (let i = 0; i < totalLicenses; i += batchSize) {
      const batch = licenses.slice(i, Math.min(i + batchSize, totalLicenses));

      // Process this batch
      await Promise.all(batch.map(async (license) => {
        try {
          // Fetch and store the license details
          const licenseUrl = `${SCAN_ENDPOINTS.scancodeBase}/${license.json}`;
          const licenseData = await fetchWithCache(licenseUrl, license.license_key, 'licenses');
          // Normalize license text before storing vectors and diffs
          if (licenseData && licenseData.text) {
            licenseData.text = normalizeLicenseText(licenseData.text);
          }

          // Store in licenses store
          const licenseStore = db.transaction(['licenses'], 'readwrite')
            .objectStore('licenses');
          await promisifyRequest(licenseStore.put({ license_key: license.license_key, data: licenseData }));

          // Pre-calculate and store the license text vector
          if (licenseData.text) {
            const vector = createTextVector(licenseData.text);
            const vectorStore = db.transaction(['vectors'], 'readwrite')
              .objectStore('vectors');
            await promisifyRequest(vectorStore.put({ license_key: license.license_key, data: vector }));
          }
        } catch (error) {
          failures++;
          console.error(`Error processing license ${license.license_key}:`, error);
        }
      })); // correct closure: Promise.all( batch.map(fn )

      // Update progress
      processed += batch.length;
      const percentComplete = Math.round((processed / totalLicenses) * 100);

      // Update badge to show progress
      ext.action.setBadgeText({ text: `${percentComplete}%` });

      console.log(`License initialization progress: ${processed}/${totalLicenses} (${percentComplete}%)`);
    }

    // Mark database as initialized
    await markDatabaseInitialized();

    // Load SPDX licenses/exceptions as part of initial bootstrap
    await syncSpdxDatabase({ noCache: false });

    // Record the update timestamp when initializing
    await recordUpdateTimestamp();

    // Reset badge
    updateBadge('green');

    console.log(`License database initialization completed. Processed ${processed} licenses with ${failures} failures.`);
    return true;
  } catch (error) {
    console.error('Error initializing license database:', error);
    updateBadge('red');
    return false;
  }
}

// Correct cache write in fetchWithCache
async function fetchWithCache(url, cacheKey, storeName) {
  const db = await openDatabase();
  const transaction = db.transaction([storeName], 'readonly');
  const store = transaction.objectStore(storeName);
  try {
    const cached = await promisifyRequest(store.get(cacheKey));
    if (cached) return cached.data;
  } catch {/* ignore */}

  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.statusText}`);

  const contentType = response.headers.get('content-type');
  if (!contentType || !contentType.includes('application/json')) {
    console.warn(`Warning: ${url} returned non-JSON content type: ${contentType}`);
  }

  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    console.warn(`Warning: Failed to parse JSON from ${url}, returning raw text`);
    data = { text };
  }
  if (data && data.text) data.text = normalizeLicenseText(data.text);

  try {
    const writeTx = db.transaction([storeName], 'readwrite');
    const writeStore = writeTx.objectStore(storeName);
    // Use correct key field based on store keyPath
    let record;
    if (storeName === 'licenses') {
      record = { license_key: cacheKey, data };
    } else if (storeName === 'metadata') {
      record = { id: cacheKey, data };
    } else if (storeName === 'vectors') {
      record = { license_key: cacheKey, data };
    } else if (storeName === 'status') {
      record = { id: cacheKey, data };
    } else {
      // fallback generic
      record = { key: cacheKey, data };
    }
    await promisifyRequest(writeStore.put(record));
  } catch {
    /* non-fatal */
  }
  return data;
}

// Function to show a notification in the tab
function showNotification(tabId, message, type = 'info') {
  return sendMessageToTab(tabId, {
    action: 'showNotification',
    notification: {
      message,
      type // 'info', 'warning', 'error', 'success'
    }
  }).catch(err => console.error('Error sending notification:', err.message || err));
}

function sendMessageToTab(tabId, message) {
  return new Promise((resolve, reject) => {
    try {
      ext.tabs.sendMessage(tabId, message, (response) => {
        if (ext.runtime.lastError) {
          const msg = ext.runtime.lastError.message || 'Unknown error';
          // Attempt one-time dynamic injection if content script missing
          if (msg.includes('Could not establish connection. Receiving end does not exist')) {
            console.warn('Content script not found in tab ' + tabId + ', attempting dynamic injection...');
            Promise.all([
              ext.scripting.insertCSS({ target: { tabId }, files: ['src/content/content.css'] }).catch(() => { }),
              ext.scripting.executeScript({ target: { tabId }, files: ['src/content/content.js'] })
            ]).then(() => {
              ext.tabs.sendMessage(tabId, message, (secondResp) => {
                if (ext.runtime.lastError) {
                  console.error('Retry after injection failed:', ext.runtime.lastError.message);
                  reject(new Error(ext.runtime.lastError.message));
                } else {
                  resolve(secondResp);
                }
              });
            }).catch(injectErr => {
              console.error('Dynamic injection failed:', injectErr);
              reject(new Error(msg));
            });
          } else {
            console.error(`Error sending message to tab ${tabId}:`, msg);
            reject(new Error(msg));
          }
        } else {
          resolve(response);
        }
      });
    } catch (error) {
      console.error(`Exception sending message to tab ${tabId}:`, error.message || error);
      reject(new Error(error.message || 'Unknown error sending message'));
    }
  });
}

// Ensure content script is present in tab before messaging heavy workflow
async function ensureContentScript(tabId) {
  try {
    await sendMessageToTab(tabId, { action: 'ping' }); // cheap test
    return true; // already there
  } catch (e) {
    // Attempt injection
    try {
      await ext.scripting.insertCSS({ target: { tabId }, files: ['src/content/content.css'] }).catch(() => { });
      await ext.scripting.executeScript({ target: { tabId }, files: ['src/content/content.js'] });
      // Small delay to allow script init
      await new Promise(r => setTimeout(r, 50));
      return true;
    } catch (injErr) {
      console.error('ensureContentScript failed injection:', injErr);
      return false;
    }
  }
}

// Create a term frequency map for the text
function createTextVector(text) {
  // Normalize text: lowercase, remove punctuation, split into words
  const words = text.toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/).filter(word => word.length > 0);

  // Create term frequency map
  const vector = {};
  for (const word of words) {
    vector[word] = (vector[word] || 0) + 1;
  }

  return vector;
}

// Normalize license text before storing
function normalizeLicenseText(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(/\u00a0/g, ' ')        // replace non-breaking spaces
    .replace(/[ \t]{2,}/g, ' ')     // collapse multiple spaces/tabs
    .trim();                        // trim ends
}

function canonicalizeForDiff(text) {
  if (!text) return '';
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[“”«»„]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')          // en/em dash -> hyphen
    .replace(/\u00a0/g, ' ')                  // non-breaking space
    .replace(/[ \t]+/g, ' ')                  // collapse spaces/tabs
    .trim()
}

// Prepare text for visual diff display
function prepareDisplayText(text) {
  if (!text) return '';
  return String(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ');
}

function computeDiffSimilarities(diff, lenA, lenB) {
  let same = 0;
  for (const tuple of diff) {
    if (tuple[0] === 0 && tuple[1]) same += tuple[1].length;
  }
  const avgDenom = (lenA + lenB) / 2 || 1;
  const containmentDenom = Math.min(lenA, lenB) || 1;
  const unionDenom = (lenA + lenB - same) || 1;
  return {
    avgPct: (same / avgDenom) * 100,
    containmentPct: (same / containmentDenom) * 100,
    jaccardPct: (same / unionDenom) * 100
  };
}

async function loadSearchIndex() {
  const db = await openDatabase();
  const readAll = (storeName) => promisifyRequest(
    db.transaction([storeName], 'readonly').objectStore(storeName).getAll()
  );
  const [licenseRecords, spdxRecords, entries] = await Promise.all([
    readAll('licenses'),
    readAll('spdx_entries'),
    getCombinedScanIndex(FILTER_OPTIONS.BOTH, { includeDeprecated: true })
  ]);

  const texts = new Map();
  for (const { license_key: key, data } of licenseRecords) {
    texts.set(key, { name: data?.name, text: data?.text || '' });
  }
  for (const { entry_key: key, data } of spdxRecords) {
    texts.set(key, { name: data?.name, text: data?.text || '', template: data?.template || '' });
  }

  // Entries whose download failed earlier get another attempt here.
  const missing = entries.filter((entry) => !texts.has(entry.storeKey));
  await Promise.all(missing.map(async (entry) => {
    const data = await loadScanEntryData(entry).catch(() => null);
    if (data) texts.set(entry.storeKey, data);
  }));

  const docs = [];
  for (const [key, { text }] of texts) if (text) docs.push({ key, text });
  return { index: buildIndex(docs), texts };
}

// Concurrent scans await the same promise, so none can see a half-built index.
function getSearchIndex() {
  if (!searchIndexPromise) {
    const pending = loadSearchIndex();
    searchIndexPromise = pending;
    pending.catch(() => { if (searchIndexPromise === pending) searchIndexPromise = null; });
  }
  return searchIndexPromise;
}

// Load user settings (with defaults from CONFIG)
async function loadUserSettings() {
  const defaults = {
    maxResults: CONFIG.scan.maxResults,
    minSimilarityPct: CONFIG.scan.finalThresholdPct,
    scanFilter: normalizeFilter(UI_DEFAULTS.scanFilter),
    includeDeprecated: UI_DEFAULTS.includeDeprecated ?? false,
    scanSource: normalizeSource(UI_DEFAULTS.scanSource ?? 'both')
  };
  return new Promise((resolve) => {
    try {
      ext.storage?.sync?.get(defaults, (items) => {
        currentScanFilter = normalizeFilter(items?.scanFilter);
        resolve(items || defaults);
      });
    } catch {
      currentScanFilter = defaults.scanFilter;
      resolve(defaults);
    }
  });
}

async function getCombinedScanIndex(scanFilter, { includeDeprecated = false, scanSource = 'both' } = {}) {
  const licenseDbIndex = await fetchWithCache(
    SCAN_ENDPOINTS.scancodeIndexJson,
    'index',
    'metadata'
  );

  let spdxLicenses = await getMetadataEntry('spdx_licenses_index');
  let spdxExceptions = await getMetadataEntry('spdx_exceptions_index');

  if (!Array.isArray(spdxLicenses) || !Array.isArray(spdxExceptions)) {
    await ensureSpdxDataInitialized().catch(err => console.warn('SPDX init during scan failed:', err));
    spdxLicenses = await getMetadataEntry('spdx_licenses_index');
    spdxExceptions = await getMetadataEntry('spdx_exceptions_index');
  }

  const fromLicenseDb = scanSource === 'spdx' ? [] : (Array.isArray(licenseDbIndex) ? licenseDbIndex : [])
    .filter(l => includeDeprecated || !l?.is_deprecated)
    .filter(l => {
      if (scanFilter === FILTER_OPTIONS.LICENSES) return !l.is_exception;
      if (scanFilter === FILTER_OPTIONS.EXCEPTIONS) return l.is_exception === true;
      return true;
    })
    .map(l => ({
      source: SOURCES.LICENSEDB,
      key: l.license_key,
      storeKey: l.license_key,
      isException: !!l.is_exception,
      spdx: l.spdx_license_key || l.license_key,
      detailUrl: `${SCAN_ENDPOINTS.scancodeBase}/${l.json}`,
      raw: l
    }));

  const fromSpdxLicenses = scanSource === 'licensedb' ? [] : (Array.isArray(spdxLicenses) ? spdxLicenses : [])
    .filter(l => includeDeprecated || !l?.isDeprecatedLicenseId)
    .filter(() => scanFilter !== FILTER_OPTIONS.EXCEPTIONS)
    .map(l => {
      const id = l.licenseId;
      return {
        source: SOURCES.SPDX,
        key: id,
        storeKey: makeSpdxEntryKey('license', id),
        isException: false,
        spdx: id,
        detailUrl: resolveSpdxDetailsUrl(l.detailsUrl),
        raw: l
      };
    });

  const fromSpdxExceptions = scanSource === 'licensedb' ? [] : (Array.isArray(spdxExceptions) ? spdxExceptions : [])
    .filter(e => includeDeprecated || !e?.isDeprecatedLicenseId)
    .filter(() => scanFilter !== FILTER_OPTIONS.LICENSES)
    .map(e => {
      const id = e.licenseExceptionId;
      return {
        source: SOURCES.SPDX,
        key: id,
        storeKey: makeSpdxEntryKey('exception', id),
        isException: true,
        spdx: id,
        detailUrl: resolveSpdxDetailsUrl(e.detailsUrl),
        raw: e
      };
    });

  const licenseType = createLicenseTypeLookup(licenseDbIndex, spdxLicenses);
  return [...fromLicenseDb, ...fromSpdxLicenses, ...fromSpdxExceptions]
    .filter(item => item.key)
    .map(item => ({ ...item, ...licenseType(item) }));
}

async function loadScanEntryData(entry) {
  if (entry.source === SOURCES.LICENSEDB) {
    const data = await fetchWithCache(entry.detailUrl, entry.storeKey, 'licenses').catch(() => null);
    if (!data) return null;
    if (data.text) data.text = normalizeLicenseText(data.text);
    return {
      key: entry.storeKey,
      license: entry.key,
      name: data.name || entry.key,
      spdx: entry.spdx || entry.key,
      text: data.text || ''
    };
  }

  const existing = await getStoreRecord('spdx_entries', entry.storeKey);
  if (existing?.data?.text) {
    return {
      key: entry.storeKey,
      license: entry.key,
      name: existing.data.name || entry.key,
      spdx: existing.data.spdx || entry.key,
      text: normalizeLicenseText(existing.data.text),
      template: existing.data.template || ''
    };
  }

  const detailsUrl = entry.detailUrl;
  if (!detailsUrl) return null;
  const response = await fetch(detailsUrl);
  if (!response.ok) return null;
  const detailJson = await response.json();
  const text = extractSpdxText(entry.isException ? 'exception' : 'license', detailJson);
  const template = extractSpdxTemplate(entry.isException ? 'exception' : 'license', detailJson);
  const data = {
    source: SOURCES.SPDX,
    kind: entry.isException ? 'exception' : 'license',
    id: entry.key,
    spdx: entry.spdx || entry.key,
    name: entry.raw?.name || detailJson?.name || entry.key,
    text,
    template,
    detailsUrl
  };
  await putStoreRecord('spdx_entries', { entry_key: entry.storeKey, data });
  if (text) {
    const vector = createTextVector(text);
    await putStoreRecord('spdx_vectors', { entry_key: entry.storeKey, data: vector });
  }

  return {
    key: entry.storeKey,
    license: entry.key,
    name: data.name,
    spdx: data.spdx,
    text,
    template: template || ''
  };
}

/**
 * Find the closest licenses and exceptions for a selection.
 * @param {string} text Raw user-selected text
 * @param {(progress: {checked:number,total:number,message:string})=>void} sendProgress
 * @returns {Promise<{matches: Array<object>, closest: object|null, minScore: number}>}
 *   matches: best first, at or above the user's minimum match percentage and at
 *   most the user's maximum. closest: the best entry whether or not it qualified.
 */
async function fetchLicenses(text, sendProgress, options = {}) {
  const throwIfCancelled = options.throwIfCancelled || (() => {});
  if (!(await isDatabaseInitialized())) {
    await sendProgress({ checked: 0, total: 1, message: 'Initializing license database...' });
    await preloadLicenseDatabase();
  }

  const settings = await loadUserSettings();
  const maxResults = Math.max(1, Math.min(100, parseInt(settings.maxResults, 10) || CONFIG.scan.maxResults));
  const minScoreSetting = Number(settings.minSimilarityPct ?? CONFIG.scan.finalThresholdPct);
  const minScore = Math.max(0, Math.min(100, Number.isFinite(minScoreSetting) ? minScoreSetting : 0));
  const entries = await getCombinedScanIndex(normalizeFilter(options.filter || currentScanFilter), {
    includeDeprecated: !!(options.includeDeprecated ?? settings.includeDeprecated),
    scanSource: normalizeSource(options.scanSource ?? settings.scanSource)
  });
  if (!entries.length) return { matches: [], closest: null, minScore };

  await sendProgress({ checked: 0, total: entries.length, message: 'Loading licenses...' });
  const { index, texts } = await getSearchIndex();
  throwIfCancelled();
  await sendProgress({ checked: entries.length, total: entries.length, message: `Comparing ${entries.length} licenses...` });
  throwIfCancelled();

  const byKey = new Map(entries.map((entry) => [entry.storeKey, entry]));
  // Rank a few extra so a template match just below the cut can still surface.
  const ranked = rankMatches(index, text, [...byKey.keys()], maxResults + 20);

  for (const match of ranked) {
    const template = texts.get(match.key)?.template;
    // Variable and optional sections must not lower the score (SPDX matching
    // guidelines B.3.4 and B.3.5), so a template match is a full match.
    match.templateMatch = !!template &&
      matchTemplate(compileTemplate(parseSpdxTemplate(template)), text);
    if (match.templateMatch) match.score = 100;
  }
  ranked.sort((a, b) => b.score - a.score || b.overlap - a.overlap);

  const best = ranked[0];
  const closest = best
    ? { name: texts.get(best.key).name || byKey.get(best.key).key, score: best.score }
    : null;
  const matches = ranked
    .filter((match) => match.score >= minScore)
    .slice(0, maxResults)
    .map((match) => {
      const entry = byKey.get(match.key);
      const { name, text: licenseText } = texts.get(match.key);
      const score = match.score.toFixed(2);
      const base = entry.source === SOURCES.SPDX ? SCAN_ENDPOINTS.spdxLicensesBase : SCAN_ENDPOINTS.scancodeBase;
      return {
        license: entry.key,
        name: name || entry.key,
        spdx: entry.spdx,
        source: entry.source,
        category: entry.category,
        osiApproved: entry.osiApproved,
        deprecated: !!(entry.raw?.is_deprecated || entry.raw?.isDeprecatedLicenseId),
        charSimilarity: score,
        score,
        diff: null,
        _licenseText: licenseText,
        templateMatch: match.templateMatch,
        diffMetrics: {
          containment: match.containment.toFixed(2),
          cosine: match.cosine.toFixed(2),
          tokenLevenshtein: match.tokenLevenshtein.toFixed(2)
        },
        link: `${base}/${entry.key}.html`
      };
    });
  return { matches, closest, minScore };
}

// Process a license check request
async function processLicenseCheck(tabId, selectedText, scanFilter = FILTER_OPTIONS.BOTH, traceId = nextScanTrace('scan')) {
  const startedAt = performance.now();
  console.info(`[LicenseMatch][${traceId}] processLicenseCheck begin`, {
    tabId,
    filter: scanFilter,
    textLength: selectedText?.length || 0
  });

  if (!tabId) {
    console.error(`[LicenseMatch][${traceId}] processLicenseCheck called without a tab ID.`);
    return;
  }

  if (!selectedText || selectedText.trim().length === 0) {
    showNotification(tabId, 'Please select some text to compare with licenses.', 'warning');
    return;
  }

  if (activeScans.has(tabId)) {
    console.info(`[LicenseMatch][${traceId}] Tab ${tabId} already has an active scan; ignoring duplicate request.`);
    showNotification(tabId, 'A scan is already in progress. Please wait.', 'warning');
    return;
  }

  const controller = { cancelled: false, traceId };
  beginScan(tabId, controller);
  const throwIfCancelled = () => {
    if (controller.cancelled) throw new ScanCancelledError(traceId);
  };

  try {
    // Make sure content script is available
    const ready = await ensureContentScript(tabId);
    if (!ready) {
      console.error(`[LicenseMatch][${traceId}] Content script not available after injection attempts.`);
      return;
    }
    // Show UI and clear previous results with retry
    for (const m of ['showUI', 'clearResults']) {
      try {
        await sendMessageToTab(tabId, { action: m });
      } catch (msgErr) {
        console.warn('Retrying message', m, 'after brief delay due to', msgErr.message);
        await new Promise(r => setTimeout(r, 100));
        await sendMessageToTab(tabId, { action: m });
      }
    }

    // Progress callback for reporting scan progress
    const sendProgress = async (progress) => {
      try {
        await sendMessageToTab(tabId, {
          action: 'progressUpdate',
          progress
        });
      } catch (error) {
        console.error('Error sending progress update:', error);
      }
    };

    // Fetch and compare licenses
    const { matches, closest, minScore } = await fetchLicenses(selectedText, sendProgress, {
      filter: normalizeFilter(scanFilter),
      throwIfCancelled
    });

    throwIfCancelled();

    if (matches.length > 0) {
      console.info(`[LicenseMatch][${traceId}] sending showResults`, {
        matches: matches.length,
        top: matches[0]?.license
      });
      // Send preliminary results immediately (without diffs) so the UI can show
      // ranked matches without waiting for all diffs to be generated.
      await sendMessageToTab(tabId, {
        action: 'showResults',
        matches: matches.map(({ _licenseText, ...match }) => match)
      });

      // Generate and stream display diffs one at a time
      for (const result of matches) {
        throwIfCancelled();
        if (!result._licenseText) continue;
        const matchKey = `${result.source || 'licensedb'}:${result.license}`;
        let diff;
        try {
          diff = generateStableDisplayDiff(result._licenseText, selectedText, 4000);
        } catch {
          diff = '(diff error)';
        }
        delete result._licenseText;
        try {
          await sendMessageToTab(tabId, {
            action: 'updateMatchDiff',
            matchKey,
            diff
          });
        } catch (sendErr) {
          console.warn(`[LicenseMatch][${traceId}] Could not stream diff for ${matchKey}:`, sendErr.message);
        }
        // Yield to keep the service worker responsive between diffs
        await new Promise(r => setTimeout(r, 0));
      }
    } else {
      await sendMessageToTab(tabId, {
        action: 'showNoMatch',
        closest,
        minScore
      });
    }
  } catch (error) {
    if (error instanceof ScanCancelledError) {
      console.info(`[LicenseMatch][${traceId}] scan stopped after cancellation`, { tabId });
    } else {
      console.error(`[LicenseMatch][${traceId}] Error processing license check:`, error);
      try {
        await sendMessageToTab(tabId, {
          action: 'showError',
          error: error.message || 'An unknown error occurred'
        });
      } catch (err) {
        console.error('Error showing error notification:', err);
      }
    }
  } finally {
    const durationMs = (performance.now() - startedAt).toFixed(1);
    console.info(`[LicenseMatch][${traceId}] processLicenseCheck end`, { tabId, durationMs });
    endScan(tabId, controller);
  }
}

// Message listener
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'cancelScan') {
    const tabId = sender?.tab?.id;
    if (tabId) {
      sendResponse({ cancelled: cancelScanForTab(tabId) });
    } else {
      ext.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const activeId = tabs?.[0]?.id;
        sendResponse({ cancelled: activeId ? cancelScanForTab(activeId) : false });
      });
      return true;
    }
    return false;
  }
  if (message?.action === 'warmUp') {
    // Sent when the popup opens, so the index is ready by the time a scan starts.
    isDatabaseInitialized().then((ready) => ready && getSearchIndex()).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message?.action === 'openExternal' && typeof message.url === 'string') {
    ext.tabs.create({ url: message.url }).then(() => {
      sendResponse({ ok: true });
    }).catch(err => {
      console.error('openExternal failed:', err);
      sendResponse({ ok: false, error: String(err) });
    });
    return true; // keep the message channel open for async response
  }
  if (message.action === 'checkLicense') {
    const selectedText = message.text;
    const scanFilter = normalizeFilter(message.filter || currentScanFilter);
    const traceId = nextScanTrace('msg');
    console.info(`[LicenseMatch][${traceId}] checkLicense received`, {
      hasSenderTab: !!sender?.tab?.id,
      textLength: selectedText?.length || 0,
      filter: scanFilter
    });

    const startProcessing = (tabId) => {
      console.info(`[LicenseMatch][${traceId}] starting processLicenseCheck`, { tabId, filter: scanFilter });
      processLicenseCheck(tabId, selectedText, scanFilter, traceId)
        .catch((error) => {
          console.error(`[LicenseMatch][${traceId}] processLicenseCheck failed:`, error);
        });
    };

    // Store the tab ID that initiated the request
    const senderTabId = sender.tab ? sender.tab.id : null;

    // Acknowledge immediately; scanning progress/results are delivered separately
    // via tab messages and do not require keeping this response channel open.
    sendResponse({ status: 'started' });

    if (!senderTabId) {
      // If no tab ID is available (e.g., sent from popup), get the current active tab
      ext.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (ext.runtime.lastError || !tabs || tabs.length === 0) {
          const errMsg = ext.runtime.lastError ? ext.runtime.lastError.message : 'No active tabs found';
          console.error('Error getting active tab:', errMsg);
          return;
        }

        startProcessing(tabs[0].id);
      });
    } else {
      startProcessing(senderTabId);
    }

    return false;
  } else if (message.action === 'noTextSelected') {
    // Handle no text selected
    ext.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs.length > 0) {
        showNotification(tabs[0].id, "Please select text before running license check.", "warning");
      }
    });
    sendResponse({ status: 'received' });
    return false;
  } else if (message.action === 'getDatabaseInfo') {
    // Handle request for database information
    getDatabaseInfo()
      .then(info => sendResponse(info))
      .catch(error => sendResponse({ error: error.message || 'Unknown error' }));
    return true; // Keep port open for async response
  } else if (message.action === 'refreshDatabase') {
    // Handle manual database refresh
    forceUpdateDatabase()
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ error: error.message || 'Unknown error' }));
    return true; // Keep port open for async response
  } else if (message.action === 'resetDatabase') {
    // Handle database reset
    resetDatabase()
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ error: error.message || 'Unknown error' }));
    return true; // Keep port open for async response
  } else if (message.action === 'startScanWithFilter') {
    // If filter is omitted, preserve the current stored filter
    const chosenFilter = normalizeFilter(message.filter != null ? message.filter : currentScanFilter);
    const traceId = nextScanTrace('popup');
    currentScanFilter = chosenFilter;
    console.info(`[LicenseMatch][${traceId}] startScanWithFilter received`, { filter: chosenFilter });

    (async () => {
      try {
        const storageUpdate = { scanFilter: chosenFilter };
        if ('includeDeprecated' in message) {
          storageUpdate.includeDeprecated = !!message.includeDeprecated;
        }
        if ('scanSource' in message) {
          storageUpdate.scanSource = normalizeSource(message.scanSource);
        }
        await new Promise((resolve) => {
          try {
            ext.storage?.sync?.set(storageUpdate, () => resolve(true));
          } catch {
            resolve(true);
          }
        });

        await initiateScanForActiveTab(chosenFilter, traceId);
        console.info(`[LicenseMatch][${traceId}] scan initiation requested`);
        sendResponse({ started: true });
      } catch (error) {
        console.error(`[LicenseMatch][${traceId}] startScanWithFilter failed:`, error);
        sendResponse({ started: false, error: error?.message || 'Failed to start scan' });
      }
    })();

    return true;
  }

  // Default response for other messages
  sendResponse({ status: 'received' });
  return false;
});

// Get database information for the options page
async function getDatabaseInfo() {
  try {
    const db = await openDatabase();

    // Get initialization status
    const isInitialized = await isDatabaseInitialized();

    // Get last update timestamp
    let lastUpdate = null;
    try {
      const transaction = db.transaction(['status'], 'readonly');
      const store = transaction.objectStore('status');
      const request = store.get('last_update');
      lastUpdate = await new Promise((resolve) => {
        request.onsuccess = (event) => {
          const result = event.target.result;
          resolve(result && result.timestamp ? result.timestamp : null);
        };
        request.onerror = () => resolve(null);
      });
    } catch (error) {
      console.error('Error getting last update:', error);
    }

    // Get license count
    let licenseCount = 0;
    try {
      const transaction = db.transaction(['licenses'], 'readonly');
      const store = transaction.objectStore('licenses');
      const countRequest = store.count();
      const licenseDbCount = await new Promise((resolve) => {
        countRequest.onsuccess = () => resolve(countRequest.result);
        countRequest.onerror = () => resolve(0);
      });

      let spdxCount = 0;
      if (db.objectStoreNames.contains('spdx_entries')) {
        const spdxTx = db.transaction(['spdx_entries'], 'readonly');
        const spdxStore = spdxTx.objectStore('spdx_entries');
        const spdxCountRequest = spdxStore.count();
        spdxCount = await new Promise((resolve) => {
          spdxCountRequest.onsuccess = () => resolve(spdxCountRequest.result);
          spdxCountRequest.onerror = () => resolve(0);
        });
      }

      licenseCount = licenseDbCount + spdxCount;
    } catch (error) {
      console.error('Error getting license count:', error);
    }

    // Get license list versions
    let licenseDbVersion = await getLicenseDbVersion();
    let spdxListVersion = await getSpdxListVersion();

    return {
      isInitialized,
      lastUpdate,
      licenseCount,
      licenseDbVersion,
      spdxListVersion
    };
  } catch (error) {
    console.error('Error getting database info:', error);
    throw error;
  }
}

// Function to get LicenseDB list version
async function getLicenseDbVersion(force = false) {
  try {
    if (!force) {
      const cached = await getCachedLicenseDbVersion();
      // A cached fingerprint means the footer parse failed last time; retry it.
      if (cached && cached.timestamp && !String(cached.version || '').startsWith('idx-')) {
        const ageMs = Date.now() - new Date(cached.timestamp).getTime();
        if (ageMs < 24 * 60 * 60 * 1000) return cached.version || null; // cache < 1 day
      }
    }
    // Preferred: parse the user-facing footer text from index.html,
    // e.g. "Generated with ScanCode toolkit 33.0.0rc1 on 2026-09-14."
    try {
      const htmlResp = await fetch(SCAN_ENDPOINTS.scancodeIndexHtml, { cache: 'no-cache' });
      if (htmlResp.ok) {
        const html = await htmlResp.text();
        // Strip HTML tags and collapse whitespace before matching, so inline
        // elements (e.g. <a>, <b>) around the version or date don't break the regex
        const plainText = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        // Version starts with a digit and may carry a pre-release suffix (33.0.0rc1).
        const match = plainText.match(/Generated\s+with\s+ScanCode\s+toolkit\s+([0-9][^\s]*?)\s+on\s+(\d{4}-\d{2}-\d{2})/i);
        if (match) {
          const toolkitVersion = match[1];
          const generatedDate = match[2];
          const version = `${toolkitVersion} (${generatedDate})`;
          await cacheLicenseDbVersion(version);
          return version;
        }
      }
    } catch (footerErr) {
      console.warn('Could not parse ScanCode footer version:', footerErr?.message || footerErr);
    }

    // Fallback: derive a pseudo version from index.json content fingerprint
    const resp = await fetch(SCAN_ENDPOINTS.scancodeIndexJson, { cache: 'no-cache' });
    if (!resp.ok) throw new Error('Failed to fetch license index for version');
    const text = await resp.text();
    let hash = 0; for (let i = 0; i < text.length; i++) { hash = (hash * 31 + text.charCodeAt(i)) >>> 0; }
    const fallbackVersion = `idx-${hash}-${text.length}`;
    await cacheLicenseDbVersion(fallbackVersion);
    return fallbackVersion;
  } catch (e) {
    console.warn('Could not determine LicenseDB version:', e.message || e);
    return null;
  }
}

// Get the cached LicenseDB version
async function getCachedLicenseDbVersion() {
  try {
    const db = await openDatabase();
    const tx = db.transaction(['status'], 'readonly');
    const store = tx.objectStore('status');
    try {
      return await promisifyRequest(store.get('licensedb_version'));
    } catch { return null; }
  } catch (error) {
    console.error('Error getting cached LicenseDB version:', error);
    return null;
  }
}

async function cacheLicenseDbVersion(version) {
  try {
    const db = await openDatabase();
    const tx = db.transaction(['status'], 'readwrite');
    const store = tx.objectStore('status');
    await promisifyRequest(store.put({ id: 'licensedb_version', version, timestamp: new Date().toISOString() }));
  } catch (e) {
    // non-fatal
  }
}

// Function to get SPDX list version
async function getSpdxListVersion(force = false) {
  try {
    if (!force) {
      const cached = await getCachedSpdxListVersion();
      if (cached?.timestamp) {
        const ageMs = Date.now() - new Date(cached.timestamp).getTime();
        if (ageMs < 24 * 60 * 60 * 1000) return cached.version || null;
      }
    }

    const { versionInfo } = await fetchSpdxIndexes(true);
    await cacheSpdxListVersion(versionInfo);
    const licensesVersion = versionInfo?.licensesVersion || null;
    const exceptionsVersion = versionInfo?.exceptionsVersion || null;
    if (licensesVersion && exceptionsVersion && licensesVersion !== exceptionsVersion) {
      return `licenses:${licensesVersion} / exceptions:${exceptionsVersion}`;
    }
    return licensesVersion || exceptionsVersion || null;
  } catch (e) {
    console.warn('Could not determine SPDX list version:', e.message || e);
    return null;
  }
}

// Get the cached SPDX list version
async function getCachedSpdxListVersion() {
  try {
    const db = await openDatabase();
    const tx = db.transaction(['status'], 'readonly');
    const store = tx.objectStore('status');
    try {
      return await promisifyRequest(store.get('spdx_list_version'));
    } catch {
      return null;
    }
  } catch (error) {
    console.error('Error getting cached SPDX list version:', error);
    return null;
  }
}

async function cacheSpdxListVersion(versionInfo) {
  try {
    const db = await openDatabase();
    const tx = db.transaction(['status'], 'readwrite');
    const store = tx.objectStore('status');
    const licensesVersion = versionInfo?.licensesVersion || null;
    const exceptionsVersion = versionInfo?.exceptionsVersion || null;
    const combined = licensesVersion && exceptionsVersion && licensesVersion !== exceptionsVersion
      ? `licenses:${licensesVersion} / exceptions:${exceptionsVersion}`
      : (licensesVersion || exceptionsVersion || null);
    await promisifyRequest(store.put({
      id: 'spdx_list_version',
      version: combined,
      licensesVersion,
      exceptionsVersion,
      timestamp: new Date().toISOString()
    }));
  } catch (e) {
    // non-fatal
  }
}

// Force update the database (manual trigger from options page)
async function forceUpdateDatabase() {
  try {
    // Set badge to indicate update in progress
    updateBadge('orange');

    // Send initial progress to options page
    sendProgressUpdate(0, 'Starting database update...');

    // Fetch the license index to check for changes
    sendProgressUpdate(5, 'Fetching license index...');
    const response = await fetch(SCAN_ENDPOINTS.scancodeIndexJson, {
      cache: 'no-cache' // Force fresh content
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch license index: ${response.statusText}`);
    }

    const licenseList = await response.json();

    // Store all licenses (including deprecated) so users can choose to include them
    const licenses = licenseList;
    console.log(`Found ${licenses.length} licenses (including deprecated)`);

    // Store the updated index
    const db = await openDatabase();
    const metadataStore = db.transaction(['metadata'], 'readwrite').objectStore('metadata');
    await new Promise((resolve, reject) => {
      const request = metadataStore.put({ id: 'index', data: licenses });
      request.onsuccess = () => resolve();
      request.onerror = (error) => reject(error);
    });

    // Process licenses in batches (similar to checkForDatabaseUpdates but with progress updates)
    const batchSize = 50;
    const totalLicenses = licenses.length;
    let processed = 0;
    let failures = 0;

    for (let i = 0; i < totalLicenses; i += batchSize) {
      const batch = licenses.slice(i, Math.min(i + batchSize, totalLicenses));

      // Process this batch
      await Promise.all(batch.map(async (license) => {
        try {
          // Fetch with no-cache to get fresh content
          const licenseUrl = `${SCAN_ENDPOINTS.scancodeBase}/${license.json}`;
          const response = await fetch(licenseUrl, { cache: 'no-cache' });

          if (!response.ok) {
            throw new Error(`Failed to fetch ${licenseUrl}: ${response.statusText}`);
          }

          const licenseData = await response.json();
          if (licenseData && licenseData.text) {
            licenseData.text = normalizeLicenseText(licenseData.text);
          }

          // Store in licenses store
          const licenseStore = db.transaction(['licenses'], 'readwrite').objectStore('licenses');
          await new Promise((resolve, reject) => {
            const request = licenseStore.put({ license_key: license.license_key, data: licenseData });
            request.onsuccess = () => resolve();
            request.onerror = (error) => reject(error);
          });

          // Pre-calculate and store the license text vector
          if (licenseData.text) {
            const vector = createTextVector(licenseData.text);
            const vectorStore = db.transaction(['vectors'], 'readwrite').objectStore('vectors');
            await new Promise((resolve, reject) => {
              const request = vectorStore.put({ license_key: license.license_key, data: vector });
              request.onsuccess = () => resolve();
              request.onerror = (error) => reject(error);
            });
          }
        } catch (error) {
          failures++;
          console.error(`Error processing license ${license.license_key} during update:`, error);
        }
      }));

      // Update progress
      processed += batch.length;
      const percentComplete = Math.round((10 + (processed / totalLicenses) * 85)); // Scale to 10-95%

      // Send progress update
      sendProgressUpdate(
        percentComplete,
        `Processing licenses: ${processed}/${totalLicenses} (${failures} failures)`
      );

      // Update badge to show progress
      ext.action.setBadgeText({ text: `${Math.round(percentComplete)}%` });
    }

    // Update SPDX data as part of refresh
    sendProgressUpdate(92, 'Updating SPDX lists...');
    await syncSpdxDatabase({ noCache: true, progressStart: 92, progressSpan: 6 });

    // Record the update timestamp
    sendProgressUpdate(98, 'Finalizing update...');
    await recordUpdateTimestamp();

    // Set flag to indicate database is initialized
    await markDatabaseInitialized();

    // Also update the license list versions when forcing an update
    await getLicenseDbVersion(true);
    await getSpdxListVersion(true);

    // Final success
    sendProgressUpdate(100, 'Database update complete', true);

    console.log(`License database update completed. Processed ${processed} licenses with ${failures} failures.`);

    // Reset badge
    updateBadge('green');

    return true;
  } catch (error) {
    console.error('Error updating database:', error);

    // Send error progress update
    sendProgressUpdate(0, `Error: ${error.message || 'Unknown error'}`, true);

    // Error badge and then reset
    updateBadge('red');

    setTimeout(() => {
      updateBadge('green');
    }, 5000);

    throw error;
  }
}

// Reset database (completely delete and reinitialize)
async function resetDatabase() {
  try {
    // Set badge to indicate reset in progress
    updateBadge('orange');

    // Send initial progress to options page
    sendProgressUpdate(0, 'Deleting database...');

    // Close any open handles from this service worker before deletion.
    // If a connection is left open, deleteDatabase can remain blocked.
    try {
      if (dbInstance) {
        dbInstance.close();
      }
    } catch (closeErr) {
      console.warn('Error while closing existing DB connection before reset:', closeErr);
    } finally {
      dbInstance = null;
      dbOpenPromise = null;
      searchIndexPromise = null;
    }

    // Delete the database
    await new Promise((resolve, reject) => {
      const deleteRequest = indexedDB.deleteDatabase('LicenseDB');
      deleteRequest.onsuccess = () => {
        console.log('Database deleted successfully');
        resolve();
      };
      deleteRequest.onblocked = () => {
        const error = new Error('Failed to delete database: deletion is blocked by another open tab or extension context.');
        console.error(error);
        reject(error);
      };
      deleteRequest.onerror = () => {
        const reason = deleteRequest.error?.message || 'unknown error';
        const error = new Error(`Failed to delete database: ${reason}`);
        console.error(error);
        reject(error);
      };
    });

    sendProgressUpdate(20, 'Database deleted. Initializing new database...');

    // Reinitialize database
    await preloadLicenseDatabase();

    // Final update
    sendProgressUpdate(100, 'Database reset and reinitialized successfully', true);

    // Reset badge
    updateBadge('green');

    return true;
  } catch (error) {
    console.error('Error resetting database:', error);

    // Send error progress update
    sendProgressUpdate(0, `Error: ${error.message || 'Unknown error'}`, true);

    // Reset badge
    updateBadge('red');

    setTimeout(() => {
      updateBadge('green');
    }, 5000);

    throw error;
  }
}

// Record the timestamp of the current update
async function recordUpdateTimestamp() {
  try {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['status'], 'readwrite');
      const store = tx.objectStore('status');
      const req = store.put({ id: 'last_update', timestamp: new Date().toISOString() });
      req.onsuccess = () => resolve(true);
      req.onerror = (error) => reject(error);
    });
  } catch (error) {
    console.error('Error recording update timestamp:', error);
    return false;
  }
}

// Function to send progress updates to the options page
function sendProgressUpdate(progress, message, complete = false) {
  try {
    ext.runtime.sendMessage({
      action: 'updateProgress',
      progress,
      message,
      complete
    });
  } catch (err) {
    console.warn('sendProgressUpdate failed:', err);
  }
}

// Update the action click handler to ensure connection before execution
ext.action.onClicked.addListener(async (tab) => {
  const traceId = nextScanTrace('action');
  console.info(`[LicenseMatch][${traceId}] action icon clicked`, { tabId: tab?.id, filter: currentScanFilter });
  await handleActionClick(tab, currentScanFilter, traceId);
});

async function initiateScanForActiveTab(filterChoice, traceId = nextScanTrace('start')) {
  try {
    console.info(`[LicenseMatch][${traceId}] resolving active tab`, { filter: filterChoice });
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      console.info(`[LicenseMatch][${traceId}] active tab resolved`, { tabId: tab.id, url: tab.url || '' });
      await handleActionClick(tab, filterChoice, traceId);
    } else {
      console.warn(`[LicenseMatch][${traceId}] No active tab for scan.`);
    }
  } catch (err) {
    console.error(`[LicenseMatch][${traceId}] initiateScanForActiveTab failed:`, err);
  }
}

// Chrome and Edge show PDFs in a page of their own, where the selection cannot be
// read and the panel would cover a viewer it cannot scroll. Browser and store
// pages allow no scripts at all. Text from those is compared on this page.
const COMPARE_PAGE = 'src/ui/compare/compare.html';

async function openComparePage(text = '') {
  await ext.storage.session.set({ pendingCompare: { text } });
  await ext.tabs.create({ url: ext.runtime.getURL(COMPARE_PAGE) });
}

/**
 * Compare the text selected in a tab.
 * @param {string} menuText the selection as the browser reported it with a
 *   right-click. It can lack line breaks, so the page's own copy is preferred.
 */
async function handleActionClick(tab, filterChoice, traceId = nextScanTrace('handle'), menuText = '') {
  try {
    console.info(`[LicenseMatch][${traceId}] handleActionClick begin`, { tabId: tab?.id, filter: filterChoice });
    const url = tab.url || '';
    if (url.startsWith(ext.runtime.getURL(COMPARE_PAGE))) {
      await sendMessageToTab(tab.id, { action: 'comparePastedText' }).catch(() => {});
      return;
    }
    if (url.startsWith('chrome://') || url.startsWith('chrome-extension://') || url.startsWith('about:') || url.startsWith('edge://') || url.startsWith('moz-extension://')) {
      console.info(`[LicenseMatch][${traceId}] Cannot run on this page type:`, url);
      await openComparePage(menuText);
      return;
    }
    const results = await ext.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        try {
          const sel = window.getSelection();
          // Leave the results panel out of a selection that started on the page.
          const panel = document.getElementById('license-diff-ui');
          if (panel && !(panel.contains(sel?.anchorNode) && panel.contains(sel?.focusNode))) {
            panel.classList.remove('ld-selectable');
          }
          if (sel && sel.toString().trim()) {
            return {
              text: sel.toString(),
              inIframe: window.top !== window,
              frameUrl: location.href
            };
          }
        } catch {
          /* ignore frame errors */
        }
        return { isPdf: window.top === window && document.contentType === 'application/pdf' };
      }
    });
    // Pick longest non-null selection
    const candidates = results.map(r => r.result).filter(r => r && r.text && r.text.trim());
    if (results.some(r => r.result?.isPdf)) {
      await openComparePage(menuText);
      return;
    }
    // Text selected in an input box is not part of the page's selection.
    if (candidates.length === 0 && menuText.trim()) candidates.push({ text: menuText });
    if (candidates.length === 0) {
      console.info(`[LicenseMatch][${traceId}] no selected text found in frames`);
      showNotification(tab.id, 'Please select text before running license check.', 'warning');
      return;
    }
    const best = candidates.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    console.info(`[LicenseMatch][${traceId}] selection captured`, {
      candidates: candidates.length,
      selectedLength: best.text.length,
      inIframe: !!best.inIframe,
      frameUrl: best.frameUrl || ''
    });

    // Send single message to existing handler (adds iframe metadata for future use)
    // Directly initiate processing instead of round-trip messaging
    sendMessageToTab(tab.id, { action: 'showUI' })
      .catch(() => Promise.resolve())
      .finally(() => {
        processLicenseCheck(tab.id, best.text, filterChoice, traceId);
      });
  } catch (err) {
    console.error(`[LicenseMatch][${traceId}] Selection collection error:`, err);
    if (menuText.trim() || !(await ensureContentScript(tab.id))) {
      await openComparePage(menuText);
      return;
    }
    showNotification(tab.id, 'Error gathering selection: ' + (err.message || 'Unknown error'), 'error');
  }
}

const COMPARE_MENU_ID = 'compare-selection';

ext.runtime.onInstalled.addListener(() => {
  // The browser remembers menu items, so an update has to replace the old one.
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create({ id: COMPARE_MENU_ID, title: 'Compare license', contexts: ['selection'] });
  });
});

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== COMPARE_MENU_ID) return;
  const { scanFilter } = await loadUserSettings();
  // Some built-in viewers report no usable tab.
  if (!(tab?.id >= 0)) await openComparePage(info.selectionText);
  else await handleActionClick(tab, scanFilter, nextScanTrace('menu'), info.selectionText || '');
});

ext.commands.onCommand.addListener(async (command) => {
  if (command !== 'compare-selection') return;
  const { scanFilter } = await loadUserSettings();
  await initiateScanForActiveTab(scanFilter, nextScanTrace('shortcut'));
});

// prime current filter from stored settings
loadUserSettings().catch(err => console.warn('Settings preload failed:', err));

async function ensureDatabaseReady(context = 'startup') {
  try {
    if (!(await isDatabaseInitialized())) {
      console.log(`[LicenseMatch] Database missing (${context}); initializing.`);
      await preloadLicenseDatabase();
    } else {
      updateBadge('green');
      await ensureSpdxDataInitialized();
    }
  } catch (err) {
    console.error(`ensureDatabaseReady (${context}) failed:`, err);
  }
}

ensureDatabaseReady('background-load');

ext.runtime.onInstalled.addListener(async (details) => {
  console.log('[LicenseMatch] onInstalled:', details.reason);
  if (details.reason === 'update') {
    // Reset badge
    updateBadge('green');
  }
  await ensureDatabaseReady('onInstalled');
  // Register periodic auto-refresh alarm (only if not already set)
  const existing = await ext.alarms.get(AUTO_REFRESH_ALARM);
  if (!existing) {
    ext.alarms.create(AUTO_REFRESH_ALARM, { periodInMinutes: AUTO_REFRESH_DAYS * 24 * 60 });
    console.log(`[LicenseMatch] Auto-refresh alarm registered (every ${AUTO_REFRESH_DAYS} days)`);
  }
});

ext.runtime.onStartup.addListener(async () => {
  await ensureDatabaseReady('onStartup');
  // Re-register alarm in case it was cleared (e.g. browser profile reset)
  const existing = await ext.alarms.get(AUTO_REFRESH_ALARM);
  if (!existing) {
    ext.alarms.create(AUTO_REFRESH_ALARM, { periodInMinutes: AUTO_REFRESH_DAYS * 24 * 60 });
    console.log(`[LicenseMatch] Auto-refresh alarm re-registered (every ${AUTO_REFRESH_DAYS} days)`);
  }
});

ext.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== AUTO_REFRESH_ALARM) return;
  console.log('[LicenseMatch] Auto-refresh alarm fired — updating database');
  try {
    await forceUpdateDatabase();
  } catch (err) {
    console.error('[LicenseMatch] Auto-refresh failed:', err);
  }
});

function generateStableDisplayDiff(licenseText, selectionText, maxMs = 5000) {
  const originalTimeout = dmp.Diff_Timeout;
  const wallStart = performance.now();
  const displayA = prepareDisplayText(licenseText);
  const displayB = prepareDisplayText(selectionText);

  const normalizeForParagraphDiff = (value) => String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/([^\n])[ \t]*\n[ \t]*(?=[^\n])/g, '$1 ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const paraA = normalizeForParagraphDiff(displayA);
  const paraB = normalizeForParagraphDiff(displayB);

  // Keep canonical only for "do we have overlap" checks; do NOT use it as a display-diff source.
  const canonA = canonicalizeForDiff(displayA);
  const canonB = canonicalizeForDiff(displayB);

  const isDegenerate = (diff, aLen, bLen) =>
    Array.isArray(diff) &&
    diff.length === 2 &&
    (Array.isArray(diff[0]) ? diff[0][0] : diff[0]?.op ?? diff[0]?.operation ?? diff[0]?.type ?? diff[0]?.[0]) === -1 &&
    (Array.isArray(diff[1]) ? diff[1][0] : diff[1]?.op ?? diff[1]?.operation ?? diff[1]?.type ?? diff[1]?.[0]) === 1 &&
    (Array.isArray(diff[0]) ? diff[0][1] : diff[0]?.text ?? diff[0]?.data ?? '')?.length === aLen &&
    (Array.isArray(diff[1]) ? diff[1][1] : diff[1]?.text ?? diff[1]?.data ?? '')?.length === bLen;

  const hasEqual = (diff) => Array.isArray(diff) && diff.some((d) => {
    const op = Array.isArray(d) ? d[0] : d?.op ?? d?.operation ?? d?.type ?? d?.[0];
    return op === 0;
  });

  const hasMeaningfulOverlap = (diff, lenA, lenB) => {
    if (!Array.isArray(diff) || !diff.length) return false;
    const sims = computeDiffSimilarities(diff, lenA, lenB);
    return sims.containmentPct >= 3 || sims.avgPct >= 3;
  };

  // Rewards matched text while penalising fragmentation: char-level diffs can
  // match more raw characters than word-level ones yet read as unusable noise.
  const evaluateDiffQuality = (diff) => {
    if (!Array.isArray(diff) || !diff.length) return -Infinity;
    let equalChars = 0;
    let editChars = 0;
    let editChunks = 0;
    let noiseEqualities = 0;
    let brokenWordEdits = 0;
    let largeReplacementPairs = 0;

    const toTuple = (entry) => {
      if (!entry) return null;
      if (Array.isArray(entry)) return [entry[0], String(entry[1] ?? '')];
      if (typeof entry === 'object') {
        const op = entry.op ?? entry.operation ?? entry.type ?? entry[0];
        const data = entry.text ?? entry.data ?? entry[1];
        if (op === undefined) return null;
        return [op, String(data ?? '')];
      }
      return null;
    };

    const isWordChar = (ch) => !!ch && /[A-Za-z0-9]/.test(ch);

    for (let i = 0; i < diff.length; i++) {
      const current = toTuple(diff[i]);
      if (!current) continue;
      const [op, data] = current;

      if (op === 0) {
        equalChars += data.length;
        const trimmed = data.trim();
        if (i > 0 && i < diff.length - 1 && trimmed.length > 0 && trimmed.length <= 3) noiseEqualities++;
      } else {
        editChars += data.length;
        editChunks++;
        const prev = toTuple(diff[i - 1]);
        const next = toTuple(diff[i + 1]);
        const prevChar = prev && prev[0] === 0 ? prev[1].slice(-1) : '';
        const nextChar = next && next[0] === 0 ? next[1].charAt(0) : '';
        // An edit that starts/ends mid-word is a sub-word split (e.g. "Lic|ence").
        if (isWordChar(prevChar) && isWordChar(data.charAt(0))) brokenWordEdits++;
        if (isWordChar(nextChar) && isWordChar(data.slice(-1))) brokenWordEdits++;
      }

      const next = toTuple(diff[i + 1]);
      if (!next) continue;
      const [nextOp, nextData] = next;
      const isReplacement =
        (op === -1 && nextOp === 1) ||
        (op === 1 && nextOp === -1);
      if (!isReplacement) continue;
      if ((data.length + nextData.length) > 800) largeReplacementPairs++;
    }

    return equalChars
      - (editChars * 0.25)
      - (editChunks * 20)
      - (noiseEqualities * 60)
      - (brokenWordEdits * 80)
      - (largeReplacementPairs * 200);
  };

  const attemptDiff = () => {
    // Word mode is tried first: it collapses each text to one code unit per
    // token, so it is both fast and aligned to word boundaries the way online
    // diff tools behave. Line/char modes remain as fallbacks.
    const isLongText = (paraA.length > 15000 || paraB.length > 15000);
    // Seconds. Never 0: that means no limit, which would block every tab's scan.
    const timeouts = [1, 3];
    const attempts = [
      { a: paraA, b: paraB, mode: 'words' },
      { a: displayA, b: displayB, mode: 'words' },
      { a: canonA, b: canonB, mode: 'words' },
      { a: paraA, b: paraB, mode: 'lines' },
      { a: displayA, b: displayB, mode: 'lines' },
      { a: canonA, b: canonB, mode: 'lines' },
      { a: paraA, b: paraB, mode: 'chars' },
      { a: displayA, b: displayB, mode: 'chars' },
      { a: canonA, b: canonB, mode: 'chars' }
    ];

    let fallback = null;
    let fallbackScore = -Infinity;

    for (const { a, b, mode } of attempts) {
      if ((performance.now() - wallStart) > maxMs) {
        console.warn(`[LicenseMatch][DisplayDiff] Wall-clock cap (${maxMs}ms) reached; stopping attempts early`);
        break;
      }

      let best = null;
      let bestScore = -Infinity;
      let finished = false;

      for (const timeout of timeouts) {
        // A diff that finished in time is already optimal; retrying repeats it.
        if (finished) break;
        // For long-text char-level, cap timeout at 3s to prevent runaway diff
        const effectiveTimeout = (isLongText && mode === 'chars')
          ? Math.min(timeout, 3)
          : timeout;
        try {
          const attemptStart = performance.now();
          const diff = runDisplayDiff(a, b, effectiveTimeout, mode);
          finished = (performance.now() - attemptStart) < effectiveTimeout * 1000;
          const degenerate = isDegenerate(diff, a.length, b.length);
          const hasEq = hasEqual(diff);
          if (degenerate || !hasEq) continue;

          const score = evaluateDiffQuality(diff);
          if (score > fallbackScore) {
            fallback = diff;
            fallbackScore = score;
          }

          if (!hasMeaningfulOverlap(diff, a.length, b.length)) continue;
          if (score > bestScore) {
            best = diff;
            bestScore = score;
          }
        } catch (err) {
          console.warn(`[LicenseMatch][DisplayDiff] mode=${mode} timeout=${timeout} failed`, err);
        }
      }

      // Prefer the highest-priority mode that produced a usable diff instead of
      // letting char-level noise outscore a clean word-level result.
      if (best) return best;
    }

    if (fallback) {
      console.info('[LicenseMatch][DisplayDiff] Using fallback diff (did not pass strict quality checks)');
      return fallback;
    }

    // Last resort: simple word-level diff with no quality gates
    try {
      const lastResort = runDisplayDiff(paraA, paraB, 3, 'words');
      if (hasEqual(lastResort)) {
        console.info('[LicenseMatch][DisplayDiff] Using last-resort word diff');
        return lastResort;
      }
    } catch { /* ignore */ }

    throw new Error('Diff attempts exhausted');
  };

  try {
    const diffResult = attemptDiff();
    return renderDiffHtml(diffResult);
  } catch (err) {
    console.warn('[LicenseMatch][DisplayDiff] Falling back to raw text:', err);
    return (
      '<div class="ldiff-error">Diff rendering failed. Showing full texts.</div>' +
      `<div class="ldiff-preview"><strong>Selected text:</strong><pre>${escapeHtmlFragment(displayB)}</pre></div>` +
      `<div class="ldiff-preview"><strong>Reference text:</strong><pre>${escapeHtmlFragment(displayA)}</pre></div>`
    );
  } finally {
    dmp.Diff_Timeout = originalTimeout;
  }
}

function runDisplayDiff(a, b, timeout, mode = 'lines') {
  const previous = dmp.Diff_Timeout;
  const previousEditCost = dmp.Diff_EditCost;
  try {
    dmp.Diff_Timeout = timeout;
    let diff;
    if (mode === 'words') {
      const { chars1, chars2, tokens1, tokens2 } = diffWordsToChars(a, b);
      // Cleaned up while still token-encoded so boundaries stay on whole words.
      diff = diffAroundSharedRuns(chars1, chars2);
      // Edit cost is counted in tokens here, so keep it low.
      dmp.Diff_EditCost = 2;
      dmp.diff_cleanupEfficiency(diff);
      diffCharsToWords(diff, tokens1, tokens2);
      diff = mergeAdjacentDiffs(diff);
      diff = hoistSharedWhitespaceAffixes(diff);
      diff = collapseWhitespaceOnlyReplacements(diff);
      return mergeAdjacentDiffs(diff);
    }
    if (mode === 'lines') {
      const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(a, b);
      diff = dmp.diff_main(chars1, chars2, false);
      dmp.diff_charsToLines_(diff, lineArray);
    } else {
      diff = dmp.diff_main(a, b, false);
    }
    dmp.diff_cleanupSemantic(diff);
    dmp.diff_cleanupEfficiency(diff);
    diff = snapDiffToWordBoundaries(diff);
    diff = hoistSharedWhitespaceAffixes(diff);
    diff = collapseWhitespaceOnlyReplacements(diff);
    return mergeAdjacentDiffs(diff);
  } finally {
    dmp.Diff_Timeout = previous;
    dmp.Diff_EditCost = previousEditCost;
  }
}

// Unchanged runs of this many tokens (about five words) are matched up first and
// always kept. A plain diff of a short license against a very long selection
// picks scattered single words instead of the passage they came from, and the
// cleanup then drops those as noise, so the license would show as missing.
const DIFF_ANCHOR_TOKENS = 10;
const DIFF_MAX_RUNS = 4000;

/**
 * Diff two token-encoded strings around their longest shared runs.
 * @returns {Array<[number, string]>} cleaned-up diff, still token-encoded
 */
function diffAroundSharedRuns(a, b) {
  const size = DIFF_ANCHOR_TOKENS;
  const positions = new Map();
  for (let i = 0; i + size <= a.length; i++) {
    const gram = a.substr(i, size);
    const list = positions.get(gram);
    if (list) list.push(i);
    else positions.set(gram, [i]);
  }

  // Every maximal shared run of at least that size.
  let runs = [];
  for (let j = 0; j + size <= b.length; j++) {
    for (const i of positions.get(b.substr(j, size)) || []) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) continue;
      let length = size;
      while (i + length < a.length && j + length < b.length && a[i + length] === b[j + length]) length++;
      runs.push({ a: i, b: j, length });
    }
  }
  if (runs.length > DIFF_MAX_RUNS) {
    runs = runs.sort((x, y) => y.length - x.length).slice(0, DIFF_MAX_RUNS);
  }
  runs.sort((x, y) => x.a - y.a || x.b - y.b);

  // Chain the runs, in order in both texts, that keep the most tokens. A small
  // charge for jumping ahead keeps the chain within one copy of a repeated text.
  let last = null;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    run.total = run.length;
    run.before = null;
    run.trim = 0;
    for (let j = 0; j < i; j++) {
      const prior = runs[j];
      if (prior.a >= run.a || prior.b >= run.b) continue;
      const gapA = run.a - prior.a - prior.length;
      const gapB = run.b - prior.b - prior.length;
      const trim = Math.max(0, -gapA, -gapB);
      if (trim >= run.length) continue;
      const total = prior.total + run.length - trim - Math.log2(1 + Math.abs(gapA - gapB)) / 2;
      if (total > run.total) {
        run.total = total;
        run.before = prior;
        run.trim = trim;
      }
    }
    if (!last || run.total > last.total) last = run;
  }
  const chain = [];
  for (let run = last; run; run = run.before) {
    chain.unshift({ a: run.a + run.trim, b: run.b + run.trim, length: run.length - run.trim });
  }

  const out = [];
  let atA = 0;
  let atB = 0;
  for (const run of [...chain, { a: a.length, b: b.length, length: 0 }]) {
    const gap = dmp.diff_main(a.slice(atA, run.a), b.slice(atB, run.b), false);
    dmp.diff_cleanupSemantic(gap);
    out.push(...gap);
    if (run.length) out.push([0, a.substr(run.a, run.length)]);
    atA = run.a + run.length;
    atB = run.b + run.length;
  }
  return out;
}

// Words, whitespace runs and standalone punctuation are each one token.
const DIFF_WORD_TOKEN_RE = /[A-Za-z0-9]+(?:['\u2019_-][A-Za-z0-9]+)*|\s+|[^\sA-Za-z0-9]/g;
const DIFF_WORD_TOKEN_LIMIT = 60000;

function tokenizeForWordDiff(text) {
  return String(text ?? '').match(DIFF_WORD_TOKEN_RE) || [];
}

// Letter case is ignored, as it is in scoring and in the SPDX matching guidelines.
function diffWordsToChars(text1, text2) {
  const tokenHash = new Map();
  const tokens1 = tokenizeForWordDiff(text1);
  const tokens2 = tokenizeForWordDiff(text2);

  const encode = (tokens) => {
    const codes = [];
    for (const token of tokens) {
      const key = token.toLowerCase();
      let index = tokenHash.get(key);
      if (index === undefined) {
        index = tokenHash.size;
        if (index >= DIFF_WORD_TOKEN_LIMIT) {
          throw new Error('Word diff token limit exceeded');
        }
        tokenHash.set(key, index);
      }
      codes.push(index);
    }
    let out = '';
    for (let i = 0; i < codes.length; i += 4096) {
      out += String.fromCharCode.apply(null, codes.slice(i, i + 4096));
    }
    return out;
  };

  return { chars1: encode(tokens1), chars2: encode(tokens2), tokens1, tokens2 };
}

// Unchanged text is taken from the reference, so that unchanged plus removed
// text still adds up to the reference exactly.
function diffCharsToWords(diffs, tokens1, tokens2) {
  let at1 = 0;
  let at2 = 0;
  for (const entry of diffs) {
    const op = entry[0];
    const length = entry[1].length;
    entry[1] = (op === 1 ? tokens2.slice(at2, at2 + length) : tokens1.slice(at1, at1 + length)).join('');
    if (op !== 1) at1 += length;
    if (op !== -1) at2 += length;
  }
}

function normalizeDiffEntry(entry) {
  if (!entry) return null;
  if (Array.isArray(entry)) return { op: entry[0], data: String(entry[1] ?? '') };
  if (typeof entry === 'object') {
    const op = entry.op ?? entry.operation ?? entry.type ?? entry[0];
    const data = entry.text ?? entry.data ?? entry[1];
    if (op === undefined) return null;
    return { op, data: String(data ?? '') };
  }
  return null;
}

function mergeAdjacentDiffs(diff) {
  if (!Array.isArray(diff)) return diff;
  const out = [];
  for (const entry of diff) {
    const normalized = normalizeDiffEntry(entry);
    if (!normalized || normalized.data === '') continue;
    const last = out[out.length - 1];
    if (last && last[0] === normalized.op) {
      last[1] += normalized.data;
      continue;
    }
    out.push([normalized.op, normalized.data]);
  }
  return out;
}

// Moves whitespace shared by a delete/insert pair out of the highlight so the
// markers sit on the changed words rather than on the surrounding spacing.
function hoistSharedWhitespaceAffixes(diff) {
  if (!Array.isArray(diff) || diff.length < 2) return diff;
  const entries = diff.map(normalizeDiffEntry).filter(Boolean).map(({ op, data }) => [op, data]);
  const out = [];

  for (let i = 0; i < entries.length; i++) {
    const [op, data] = entries[i];
    const next = entries[i + 1];
    const isPair = next && ((op === -1 && next[0] === 1) || (op === 1 && next[0] === -1));
    if (!isPair) {
      out.push([op, data]);
      continue;
    }

    let a = data;
    let b = next[1];
    const leadA = (a.match(/^\s+/) || [''])[0];
    const leadB = (b.match(/^\s+/) || [''])[0];
    let lead = '';
    if (leadA && leadB) {
      lead = leadA.length <= leadB.length ? leadA : leadB;
      a = a.slice(lead.length);
      b = b.slice(lead.length);
    }

    const tailA = (a.match(/\s+$/) || [''])[0];
    const tailB = (b.match(/\s+$/) || [''])[0];
    let tail = '';
    if (tailA && tailB) {
      tail = tailA.length <= tailB.length ? tailA : tailB;
      a = a.slice(0, a.length - tail.length);
      b = b.slice(0, b.length - tail.length);
    }

    if (!a && !b) {
      out.push([0, lead + tail]);
      i++;
      continue;
    }

    if (lead) out.push([0, lead]);
    out.push([op, a]);
    out.push([next[0], b]);
    if (tail) out.push([0, tail]);
    i++;
  }

  return out.filter(([, text]) => text !== '');
}

// Expands char-level edits outward so they never start or end mid-word.
function snapDiffToWordBoundaries(diff) {
  if (!Array.isArray(diff) || diff.length < 2) return diff;
  const entries = diff.map(normalizeDiffEntry).filter(Boolean).map(({ op, data }) => [op, data]);
  const isWordChar = (ch) => !!ch && /[A-Za-z0-9]/.test(ch);

  // A fragment may only be pushed into an edit run that has both a delete and
  // an insert; otherwise one of the two source texts would be altered.
  const runIsBalanced = (start, step) => {
    let hasDelete = false;
    let hasInsert = false;
    for (let j = start; j >= 0 && j < entries.length; j += step) {
      const op = entries[j][0];
      if (op === 0) break;
      if (op === -1) hasDelete = true;
      if (op === 1) hasInsert = true;
    }
    return hasDelete && hasInsert;
  };

  for (let i = 0; i < entries.length; i++) {
    const [op, data] = entries[i];
    if (op !== 0 || !data) continue;

    const prevOps = runIsBalanced(i - 1, -1);
    const nextOps = runIsBalanced(i + 1, 1);

    // Trailing partial word of an equality that is followed by an edit.
    if (nextOps && isWordChar(data.slice(-1))) {
      const match = data.match(/[A-Za-z0-9]+(?:['\u2019_-][A-Za-z0-9]+)*$/);
      const fragment = match ? match[0] : '';
      if (fragment && fragment.length < data.length) {
        entries[i][1] = data.slice(0, data.length - fragment.length);
        for (let j = i + 1; j < entries.length; j++) {
          if (entries[j][0] === 0) break;
          entries[j][1] = fragment + entries[j][1];
        }
      }
    }

    const current = entries[i][1];
    // Leading partial word of an equality that is preceded by an edit.
    if (prevOps && current && isWordChar(current.charAt(0))) {
      const match = current.match(/^[A-Za-z0-9]+(?:['\u2019_-][A-Za-z0-9]+)*/);
      const fragment = match ? match[0] : '';
      if (fragment && fragment.length < current.length) {
        entries[i][1] = current.slice(fragment.length);
        for (let j = i - 1; j >= 0; j--) {
          if (entries[j][0] === 0) break;
          entries[j][1] = entries[j][1] + fragment;
        }
      }
    }
  }

  return entries.filter(([, text]) => text !== '');
}

function collapseWhitespaceOnlyReplacements(diff) {
  if (!Array.isArray(diff) || diff.length < 2) return diff;

  const normalizeEntry = (entry) => {
    if (!entry) return null;
    if (Array.isArray(entry)) return { op: entry[0], data: String(entry[1] ?? '') };
    if (typeof entry === 'object') {
      const op = entry.op ?? entry.operation ?? entry.type ?? entry[0];
      const data = entry.text ?? entry.data ?? entry[1];
      if (op === undefined) return null;
      return { op, data: String(data ?? '') };
    }
    return null;
  };

  const normalizeWs = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const output = [];

  for (let i = 0; i < diff.length; i++) {
    const current = normalizeEntry(diff[i]);
    if (!current) continue;
    const { op, data = '' } = current;
    const next = normalizeEntry(diff[i + 1]);

    if (next) {
      const { op: nextOp, data: nextData = '' } = next;
      const replacementPair =
        (op === -1 && nextOp === 1) ||
        (op === 1 && nextOp === -1);

      if (replacementPair && normalizeWs(data) === normalizeWs(nextData)) {
        const baseline = op === -1 ? data : nextData;
        output.push([0, baseline]);
        i++;
        continue;
      }
    }

    output.push([op, data]);
  }

  return output;
}

function escapeHtmlFragment(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\t/g, '    ');
}

function renderDiffHtml(diff) {
  if (!Array.isArray(diff)) throw new Error('Invalid diff payload');
  const normalizeEntry = (entry) => {
    if (!entry) return null;
    if (Array.isArray(entry)) return { op: entry[0], data: String(entry[1] ?? '') };
    if (typeof entry === 'object') {
      const op = entry.op ?? entry.operation ?? entry.type ?? entry[0];
      const data = entry.text ?? entry.data ?? entry[1];
      if (op === undefined || data === undefined) return null;
      return { op, data: String(data) };
    }
    return null;
  };
  const sanitized = diff.map(normalizeEntry).filter(Boolean).map(({ op, data }) => [op, data]);
  if (!sanitized.length) throw new Error('Empty diff after normalization');

  const countWords = (text) => (String(text).match(/[A-Za-z0-9]+(?:['\u2019_-][A-Za-z0-9]+)*/g) || []).length;

  let sameWords = 0;
  let addedWords = 0;
  let removedWords = 0;
  for (const [op, data] of sanitized) {
    if (op === 0) sameWords += countWords(data);
    else if (op === 1) addedWords += countWords(data);
    else removedWords += countWords(data);
  }

  const referenceWords = sameWords + removedWords;
  const selectionWords = sameWords + addedWords;
  const totalWords = sameWords + addedWords + removedWords;
  const matchPct = totalWords ? (sameWords / totalWords) * 100 : 0;
  // Asymmetric: how much of the reference license is present, ignoring any extra
  // text the selection wraps around it.
  const coveragePct = referenceWords ? (sameWords / referenceWords) * 100 : 0;

  // Long unchanged runs are split so the UI can fold the middle away.
  const CONTEXT_FOLD_MIN = 240;
  const CONTEXT_KEEP = 110;

  const renderEqual = (chunk) => {
    if (chunk.length < CONTEXT_FOLD_MIN) {
      return `<span class="ldiff-equal">${escapeHtmlFragment(chunk)}</span>`;
    }
    const head = chunk.slice(0, CONTEXT_KEEP);
    const mid = chunk.slice(CONTEXT_KEEP, chunk.length - CONTEXT_KEEP);
    const tail = chunk.slice(chunk.length - CONTEXT_KEEP);
    const foldedWords = countWords(mid);
    return '<span class="ldiff-equal">' +
      `<span class="ldiff-ctx-edge">${escapeHtmlFragment(head)}</span>` +
      `<span class="ldiff-ctx-fold" aria-hidden="true"> \u2026 ${foldedWords} unchanged words \u2026 </span>` +
      `<span class="ldiff-ctx-mid">${escapeHtmlFragment(mid)}</span>` +
      `<span class="ldiff-ctx-edge">${escapeHtmlFragment(tail)}</span>` +
      '</span>';
  };

  let changeIndex = 0;
  let inChangeRun = false;
  const body = sanitized.map(([op, data]) => {
    if (op === 0) {
      inChangeRun = false;
      return renderEqual(data);
    }
    // A delete immediately followed by an insert counts as one navigable change.
    if (!inChangeRun) {
      changeIndex++;
      inChangeRun = true;
    }
    const tag = op === 1 ? 'ins' : 'del';
    const label = op === 1 ? 'in selection only' : 'in reference only';
    return `<${tag} class="ldiff-change" data-ldiff-change="${changeIndex}" title="${label}">${escapeHtmlFragment(data)}</${tag}>`;
  }).join('');

  const fmt = (n) => n.toLocaleString('en-US');
  // Chip colors double as the legend, so no separate legend row is emitted.
  // Percentages live in the meta panel; these chips carry the raw counts.
  const summary =
    '<div class="ldiff-summary">' +
      `<span class="ldiff-chip ldiff-chip-same" title="Words present in both texts, ignoring letter case. Selection has ${fmt(selectionWords)} words, reference has ${fmt(referenceWords)}.">${fmt(sameWords)} unchanged</span>` +
      `<span class="ldiff-chip ldiff-chip-ins" title="Words only in the selected text">+${fmt(addedWords)} only in selection</span>` +
      `<span class="ldiff-chip ldiff-chip-del" title="Words only in the reference license">\u2212${fmt(removedWords)} only in reference</span>` +
    '</div>';

  return '<div class="ldiff-wrap" data-ldiff-changes="' + changeIndex + '"' +
    ` data-ldiff-coverage="${coveragePct.toFixed(1)}" data-ldiff-overlap="${matchPct.toFixed(1)}">` +
    summary +
    `<pre class="ldiff-output" tabindex="0">${body}</pre>` +
  '</div>';
}
