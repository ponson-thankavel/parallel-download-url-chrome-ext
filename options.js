import { getSettings, setSettings, getFolderHandle, setFolderHandle } from './lib/settings.js';

const $ = (s) => document.querySelector(s);
const ALL_SITES = { origins: ['http://*/*', 'https://*/*'] };

let savedTimer;
function saved() {
  $('#saved').textContent = 'Saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('#saved').textContent = ''; }, 1500);
}

async function load() {
  const s = await getSettings();
  document.querySelector(`input[name=mode][value=${s.saveMode}]`).checked = true;
  $('#subfolder').value = s.subfolder;
  $('#pieces').value = s.pieces;
  const dir = await getFolderHandle();
  $('#folderName').textContent = dir ? `Chosen folder: ${dir.name}` : 'No folder chosen';
  $('#allSites').checked = await chrome.permissions.contains(ALL_SITES);
}

async function pickFolder() {
  try {
    const dir = await showDirectoryPicker({ id: 'parallel-downloader', mode: 'readwrite' });
    await setFolderHandle(dir);
    await setSettings({ saveMode: 'folder' });
    await load();
    saved();
    return true;
  } catch (e) {
    if (e.name !== 'AbortError') alert(e.message);
    return false;
  }
}

for (const radio of document.querySelectorAll('input[name=mode]')) {
  radio.addEventListener('change', async () => {
    if (radio.value === 'folder' && !(await getFolderHandle())) {
      if (!(await pickFolder())) await load(); // cancelled: go back to the previous choice
      return;
    }
    await setSettings({ saveMode: radio.value });
    saved();
  });
}

$('#pick').addEventListener('click', pickFolder);

$('#subfolder').addEventListener('change', async () => {
  await setSettings({ subfolder: $('#subfolder').value.trim() });
  saved();
});

$('#pieces').addEventListener('change', async () => {
  const n = Math.min(16, Math.max(1, parseInt($('#pieces').value, 10) || 6));
  $('#pieces').value = n;
  await setSettings({ pieces: n });
  saved();
});

$('#allSites').addEventListener('change', async () => {
  if ($('#allSites').checked) await chrome.permissions.request(ALL_SITES);
  else await chrome.permissions.remove(ALL_SITES);
  $('#allSites').checked = await chrome.permissions.contains(ALL_SITES);
  saved();
});

load();
