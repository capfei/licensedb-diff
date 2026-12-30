import { UI_DEFAULTS } from "../../shared/ui-defaults.js";
import { MAX_TEXT_BYTES, decodeText } from "../../shared/read-text-file.js";
import ext from "../../shared/ext-api.js";

const byId = (id) => document.getElementById(id);
const textBox = byId('license-text');
const fileInput = byId('file-input');

function showMessage(text) {
  byId('compare-message').textContent = text;
}

async function runCompare() {
  const text = textBox.value;
  if (!text.trim()) {
    showMessage('Paste some license text first.');
    textBox.focus();
    return;
  }
  showMessage('');
  byId('compare-hint').hidden = true;
  // Replace a comparison that is still running instead of being refused.
  await ext.runtime.sendMessage({ action: 'cancelScan' });
  await ext.runtime.sendMessage({ action: 'checkLicense', text, filter: byId('scan-filter').value });
  // In a narrow window the results are below the form.
  byId('license-diff-ui')?.scrollIntoView({ block: 'nearest' });
}

async function useFile(file) {
  if (!file) return;
  if (file.size > MAX_TEXT_BYTES) {
    showMessage(`${file.name} is larger than 1 MB. Paste only the license part of it.`);
    return;
  }
  let text;
  try {
    text = decodeText(await file.arrayBuffer());
  } catch {
    showMessage(`${file.name} could not be read.`);
    return;
  }
  if (text === null) {
    showMessage(`${file.name} is not a plain text file. Open it, copy the license text and paste it here.`);
    return;
  }
  textBox.value = text;
  await runCompare();
}

const hasFiles = (e) => !!e.dataTransfer?.types.includes('Files');
const setDragging = (on) => document.body.classList.toggle('dragging', on);

document.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  setDragging(true);
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) setDragging(false);
});
document.addEventListener('drop', (e) => {
  setDragging(false);
  if (!hasFiles(e)) return; // dropped text goes into the box by itself
  e.preventDefault();
  useFile(e.dataTransfer.files[0]);
});

byId('run-compare').addEventListener('click', runCompare);
byId('choose-file').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', async () => {
  await useFile(fileInput.files[0]);
  fileInput.value = ''; // so the same file can be chosen again
});
byId('clear-text').addEventListener('click', () => {
  textBox.value = '';
  showMessage('');
  textBox.focus();
});
textBox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    runCompare();
  }
});

// The popup button and the keyboard shortcut, used while this page is open.
ext.runtime.onMessage.addListener((message) => {
  if (message?.action === 'comparePastedText') runCompare();
});

function applySettings({ scanFilter, scanSource, includeDeprecated, theme }) {
  if (scanFilter !== undefined) byId('scan-filter').value = scanFilter;
  if (scanSource !== undefined) byId('scan-source').value = scanSource;
  if (includeDeprecated !== undefined) byId('include-deprecated').checked = !!includeDeprecated;
  if (theme !== undefined) document.body.classList.toggle('theme-dark', theme === 'dark');
}

async function init() {
  ext.runtime.sendMessage({ action: 'warmUp' })?.catch?.(() => {});
  applySettings(await ext.storage.sync.get({
    scanFilter: UI_DEFAULTS.scanFilter,
    scanSource: UI_DEFAULTS.scanSource,
    includeDeprecated: UI_DEFAULTS.includeDeprecated,
    theme: UI_DEFAULTS.theme
  }));
  byId('scan-filter').addEventListener('change', (e) => ext.storage.sync.set({ scanFilter: e.target.value }));
  byId('scan-source').addEventListener('change', (e) => ext.storage.sync.set({ scanSource: e.target.value }));
  byId('include-deprecated').addEventListener('change', (e) => ext.storage.sync.set({ includeDeprecated: e.target.checked }));
  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    applySettings(Object.fromEntries(Object.entries(changes).map(([key, { newValue }]) => [key, newValue])));
  });

  // Set when the selection's own page could not show the results.
  const { pendingCompare } = await ext.storage.session.get('pendingCompare');
  if (!pendingCompare) return;
  await ext.storage.session.remove('pendingCompare');
  if (pendingCompare.text) {
    textBox.value = pendingCompare.text;
    await runCompare();
  } else {
    byId('compare-hint').textContent = 'The extension cannot read selected text on the page you were on. Copy the text there and paste it here.';
    byId('compare-hint').hidden = false;
  }
}

init();
