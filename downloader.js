import { getSettings, getFolderHandle } from './lib/settings.js';
import { Job, isComplete, cleanupLeftovers, MAX_CONNECTIONS } from './lib/job.js';

const $ = (s, root = document) => root.querySelector(s);
const jobs = [];

const fmtBytes = (n) => {
  if (n == null) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 100 ? 1 : 0)} ${units[i]}`;
};
const fmtTime = (s) => {
  if (!isFinite(s)) return '';
  s = Math.round(s);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

async function showDestination() {
  const s = await getSettings();
  if (s.saveMode === 'folder') {
    const dir = await getFolderHandle();
    $('#dest').textContent = dir ? `folder "${dir.name}"` : 'custom folder (not chosen yet)';
  } else {
    $('#dest').textContent = s.subfolder ? `Downloads/${s.subfolder}` : 'Downloads';
  }
}

function showError(msg) {
  const el = $('#formError');
  el.textContent = msg;
  el.hidden = !msg;
}

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  const btn = $('#start');
  btn.disabled = true;
  try {
    let u;
    try { u = new URL($('#url').value.trim()); } catch { throw new Error('Enter a valid URL.'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https links are supported.');

    // Both prompts below need the click that started this handler, so they come before any slow work.
    const settings = await getSettings();
    if (settings.saveMode === 'folder') {
      const dir = await getFolderHandle();
      if (!dir) throw new Error('No custom folder chosen. Pick one in Settings, or switch back to the Downloads folder.');
      if (await dir.queryPermission({ mode: 'readwrite' }) !== 'granted'
          && await dir.requestPermission({ mode: 'readwrite' }) !== 'granted') {
        throw new Error(`Access to the folder "${dir.name}" was not allowed.`);
      }
    }
    const origins = [`${u.protocol}//${u.hostname}/*`];
    if (!(await chrome.permissions.contains({ origins })) && !(await chrome.permissions.request({ origins }))) {
      throw new Error(`Permission to download from ${u.hostname} was not granted.`);
    }

    const pieces = Math.min(MAX_CONNECTIONS, Math.max(1, parseInt($('#pieces').value, 10) || settings.pieces));
    const job = new Job({ url: u.href, filename: $('#filename').value.trim(), pieces, settings });
    jobs.unshift(job);
    addCard(job);
    job.start();
    $('#url').value = '';
    $('#filename').value = '';
  } catch (err) {
    const needsClick = /gesture|activation/i.test(err.message);
    showError(needsClick ? 'Chrome needs one more click to show the permission prompt. Click Start again.' : err.message);
  } finally {
    btn.disabled = false;
  }
});

const actions = {
  pause: (j) => j.pause(),
  resume: (j) => j.resume(),
  stop: (j) => j.stop(),
  less: (j) => j.setConnections(j.connections - 1),
  more: (j) => j.setConnections(j.connections + 1),
  show: (j) => j.sink?.downloadId != null && chrome.downloads.show(j.sink.downloadId),
  remove: (j) => { jobs.splice(jobs.indexOf(j), 1); j.el.remove(); },
};

function addCard(job) {
  const el = $('#jobTpl').content.firstElementChild.cloneNode(true);
  $('.url', el).textContent = job.url;
  $('.url', el).title = job.url;
  el.addEventListener('click', async (e) => {
    const act = e.target.closest('button')?.dataset.act;
    if (!act) return;
    await actions[act](job);
    if (job.el.isConnected) render(job);
  });
  job.el = el;
  $('#jobs').prepend(el);
  render(job);
}

const STATUS = {
  new: 'Starting…',
  probing: 'Connecting…',
  downloading: 'Downloading',
  pausing: 'Pausing…',
  paused: 'Paused',
  halting: 'Stopping after an error…',
  finishing: 'Saving the file…',
  done: 'Saved',
  error: 'Error',
  stopped: 'Stopped. The partial file was deleted.',
};

function render(j) {
  const el = j.el;
  el.dataset.state = j.state;
  $('.name', el).textContent = j.name || j.url;

  // One bar segment per piece, sized by the piece's length.
  const bar = $('.bar', el);
  if (bar.childElementCount !== j.pieces.length) {
    bar.replaceChildren(...j.pieces.map((p) => {
      const seg = document.createElement('div');
      seg.className = 'seg';
      seg.style.flexGrow = p.end != null ? Math.max(1, p.end - p.start + 1) : 1;
      seg.append(document.createElement('i'));
      return seg;
    }));
  }
  j.pieces.forEach((p, i) => {
    const size = p.end != null ? p.end - p.start + 1 : null;
    const pct = size ? (p.done / size) * 100 : isComplete(p) ? 100 : 0;
    bar.children[i].firstChild.style.width = `${pct.toFixed(2)}%`;
  });
  bar.classList.toggle('indeterminate', j.total == null && j.state === 'downloading');

  let status = STATUS[j.state] ?? j.state;
  if (j.state === 'downloading') {
    const finished = j.pieces.filter(isComplete).length;
    status += j.rangeOk
      ? ` · ${j.workers} connection${j.workers === 1 ? '' : 's'} · ${finished} of ${j.pieces.length} pieces finished`
      : ' · one connection (this server does not support pieces)';
    const retry = j.pieces.find((p) => p.note);
    if (retry) status += ` · a piece is ${retry.note}`;
  }
  if (j.state === 'paused' && !j.rangeOk) status += ' · this server can’t resume, so Resume starts over';
  if (j.state === 'error') status += `: ${j.error?.message || j.error}`;
  if (j.state === 'done' && j.savedPath) status += ` to ${j.savedPath}`;
  $('.status', el).textContent = status;

  const got = j.received;
  let stats = j.total != null
    ? `${fmtBytes(got)} of ${fmtBytes(j.total)} (${j.total ? Math.floor((got / j.total) * 100) : 100}%)`
    : fmtBytes(got);
  if (j.state === 'downloading' && j.speed > 0) {
    stats += ` · ${fmtBytes(j.speed)}/s`;
    if (j.total != null) stats += ` · ${fmtTime((j.total - got) / j.speed)} left`;
  }
  $('.stats', el).textContent = stats;

  const btn = (act) => $(`[data-act=${act}]`, el);
  btn('pause').hidden = !j.canPause;
  btn('resume').hidden = !j.canResume;
  btn('resume').textContent = j.state === 'error' ? 'Retry' : 'Resume';
  btn('stop').hidden = !j.canStop;
  btn('show').hidden = !(j.state === 'done' && j.sink?.downloadId != null);
  btn('remove').hidden = !(j.state === 'done' || j.state === 'stopped');

  $('.conn', el).hidden = !j.canSetConnections;
  $('.connN', el).textContent = j.connections;
  btn('less').disabled = j.connections <= 1;
  btn('more').disabled = j.connections >= MAX_CONNECTIONS;
  $('.connNote', el).textContent = j.connections > 6
    ? 'Chrome opens at most 6 at once to one server over HTTP/1.1; the rest wait.' : '';
}

setInterval(() => {
  const now = performance.now();
  for (const j of jobs) { j.tick(now); render(j); }
}, 500);

window.addEventListener('beforeunload', (e) => {
  if (jobs.some((j) => j.active)) { e.preventDefault(); e.returnValue = ''; }
});

$('#openSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#changeDest').addEventListener('click', () => chrome.runtime.openOptionsPage());
chrome.storage.onChanged.addListener(() => showDestination());
window.addEventListener('focus', () => showDestination()); // folder changes are stored outside chrome.storage

(async () => {
  const s = await getSettings();
  $('#pieces').value = s.pieces;
  const prefill = new URLSearchParams(location.search).get('url');
  if (prefill) $('#url').value = prefill;
  await showDestination();
  cleanupLeftovers();
})();
