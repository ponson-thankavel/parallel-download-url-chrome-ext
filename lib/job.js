// One download: probes the server, splits the file into byte ranges, fetches them in
// parallel and writes each piece at its offset in the output file.
//
// States: probing → downloading ⇄ (pausing → paused) → finishing → done
//         any active state → stopped (partial file deleted) | error (resumable unless the file is broken)

import { getFolderHandle } from './settings.js';

const MIN_PIECE = 1 << 20;        // don't split into pieces smaller than 1 MiB
export const MAX_CONNECTIONS = 16;
const FLUSH_AT = 1 << 20;         // write to disk every 1 MiB received per piece
const MAX_PENDING = 64 << 20;     // wait for the disk if more than 64 MiB is queued
const MAX_RETRIES = 5;
const FETCH_OPTS = { credentials: 'include', cache: 'no-store', redirect: 'follow' };

class FatalError extends Error {}

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export const isComplete = (p) => (p.end != null ? p.done === p.end - p.start + 1 : !!p.finished);
const remaining = (p) => (p.end != null ? p.end - p.start + 1 - p.done : Infinity);

function httpError(resp) {
  const msg = `The server answered ${resp.status}${resp.statusText ? ' ' + resp.statusText : ''}.`;
  const retryable = resp.status === 408 || resp.status === 429 || resp.status >= 500;
  return retryable ? new Error(msg) : new FatalError(msg);
}

function explain(e) {
  if (e instanceof TypeError && /fetch/i.test(e.message)) {
    return new Error('Network error. If the link redirects to another site (common with file hosts and CDNs), ' +
      'turn on "Allow downloads from any site" in Settings.');
  }
  return e;
}

function parseContentRange(h) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((h || '').trim());
  return m ? { start: +m[1], end: +m[2], total: m[3] === '*' ? null : +m[3] } : null;
}

function nameFromDisposition(h) {
  if (!h) return null;
  let m = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(h);
  if (m) { try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ } }
  m = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(h);
  return m ? (m[1] ?? m[2]).trim() : null;
}

const extensionOf = (n) => /\.[A-Za-z0-9]{1,10}$/.exec(n)?.[0] ?? '';

function nameFromUrl(u) {
  try {
    const seg = new URL(u).pathname.split('/').filter(Boolean).pop();
    return seg ? decodeURIComponent(seg) : null;
  } catch { return null; }
}

export function sanitizeName(n) {
  n = String(n).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '');
  if (n.length > 200) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : '';
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n || 'download';
}

function cleanSubfolder(s) {
  return (s || '').split(/[\\/]+/).map((x) => x.trim()).filter((x) => x && x !== '.' && x !== '..')
    .map(sanitizeName).join('/');
}

async function uniqueName(dir, name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 0; i < 1000; i++) {
    const candidate = i ? `${base} (${i})${ext}` : name;
    try { await dir.getFileHandle(candidate); } catch (e) {
      if (e.name === 'NotFoundError') return candidate;
      if (e.name !== 'TypeMismatchError') throw e; // a folder has this name: try the next one
    }
  }
  throw new Error('Too many files with this name in the folder.');
}

function waitForDownload(id) {
  return new Promise((resolve, reject) => {
    const settle = (state, error) => {
      if (state === 'complete') { off(); resolve(); }
      else if (state === 'interrupted') { off(); reject(new Error(`Chrome could not save the file (${error || 'interrupted'}).`)); }
    };
    const listener = (d) => { if (d.id === id && d.state) settle(d.state.current, d.error?.current); };
    const off = () => chrome.downloads.onChanged.removeListener(listener);
    chrome.downloads.onChanged.addListener(listener);
    chrome.downloads.search({ id }).then(([d]) => d && settle(d.state, d.error));
  });
}

// Temporary pieces for "Downloads folder" mode live in the extension's private storage (OPFS).
// Each temp file is guarded by a Web Lock while in use, so cleanup never removes a live one.
const TEMP_DIR = 'parts';
const lockName = (n) => `parallel-downloader:${n}`;

export async function cleanupLeftovers() {
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(TEMP_DIR, { create: true });
    const names = [];
    for await (const name of dir.keys()) names.push(name);
    for (const name of names) {
      // Chrome keeps an in-progress write in "<name>.crswap": it belongs to the same download.
      const owner = name.replace(/\.crswap$/, '');
      await navigator.locks.request(lockName(owner), { ifAvailable: true }, async (lock) => {
        if (lock) await dir.removeEntry(name).catch(() => {});
      });
    }
  } catch { /* best effort */ }
}

async function createSink(name, settings) {
  if (settings.saveMode === 'folder') {
    const dir = await getFolderHandle();
    if (!dir) throw new FatalError('No custom folder chosen in Settings.');
    if (await dir.queryPermission({ mode: 'readwrite' }) !== 'granted') {
      throw new FatalError(`No access to the folder "${dir.name}". Click Start again and allow access.`);
    }
    const finalName = await uniqueName(dir, name);
    const fh = await dir.getFileHandle(finalName, { create: true });
    const writable = await fh.createWritable();
    return {
      kind: 'folder', name: finalName, writable,
      async finalize() { await writable.close(); this.savedPath = `${dir.name}/${finalName}`; },
      async discard() {
        await writable.abort().catch(() => {});
        await dir.removeEntry(finalName).catch(() => {});
      },
    };
  }

  const root = await navigator.storage.getDirectory();
  const tmp = await root.getDirectoryHandle(TEMP_DIR, { create: true });
  const tmpName = crypto.randomUUID();
  let release;
  await new Promise((granted) => navigator.locks.request(lockName(tmpName), () => {
    granted();
    return new Promise((r) => { release = r; });
  }));
  const cleanup = async () => { await tmp.removeEntry(tmpName).catch(() => {}); release(); };
  try {
    const fh = await tmp.getFileHandle(tmpName, { create: true });
    const writable = await fh.createWritable();
    return {
      kind: 'downloads', name, writable,
      async finalize() {
        await writable.close();
        // Mark it as plain binary data: with no type, Chrome guesses one and may rename the file to .txt.
        const url = URL.createObjectURL(new Blob([await fh.getFile()], { type: 'application/octet-stream' }));
        try {
          const sub = cleanSubfolder(settings.subfolder);
          this.downloadId = await chrome.downloads.download({
            url, filename: sub ? `${sub}/${name}` : name, conflictAction: 'uniquify', saveAs: false,
          });
          await waitForDownload(this.downloadId);
          const [item] = await chrome.downloads.search({ id: this.downloadId });
          this.savedPath = item?.filename || name;
        } finally {
          URL.revokeObjectURL(url);
          await cleanup();
        }
      },
      async discard() { await writable.abort().catch(() => {}); await cleanup(); },
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

export class Job {
  constructor({ url, filename, pieces, settings }) {
    this.url = url;
    this.requestedName = filename;
    this.connections = pieces;  // how many pieces may download at once; changeable any time
    this.workers = 0;           // pieces downloading right now
    this.settings = settings;
    this.state = 'new';
    this.name = null;
    this.total = null;
    this.rangeOk = false;
    this.validator = null;
    this.pieces = [];
    this.sink = null;
    this.sinkBroken = false;
    this.error = null;
    this.controllers = new Set();
    this.writeChain = Promise.resolve();
    this.pending = 0;
    this.speed = 0;
    this.tickBytes = 0;
    this.lastTick = performance.now();
  }

  get received() { return this.pieces.reduce((a, p) => a + p.done, 0); }
  get canPause() { return this.state === 'downloading'; }
  get canResume() { return this.state === 'paused' || (this.state === 'error' && !this.sinkBroken); }
  get canSetConnections() {
    return this.rangeOk && ['downloading', 'pausing', 'paused', 'error'].includes(this.state) && !this.sinkBroken;
  }
  get canStop() { return ['probing', 'downloading', 'pausing', 'paused', 'halting', 'error'].includes(this.state); }
  get active() { return ['probing', 'downloading', 'pausing', 'paused', 'halting', 'finishing'].includes(this.state); }

  start() { this.runPromise = this.#start(); }

  pause() {
    if (!this.canPause) return;
    this.state = 'pausing';
    this.#abortAll();
  }

  resume() {
    if (!this.canResume) return;
    // An error before the file was created (e.g. while connecting) means starting over.
    this.runPromise = this.sink ? this.#run() : this.#start();
  }

  setConnections(n) {
    this.connections = Math.min(MAX_CONNECTIONS, Math.max(1, Math.round(n)));
    if (this.state === 'downloading') this.#pump();
  }

  async stop() {
    if (!this.canStop) return;
    this.state = 'stopped';
    this.#abortAll();
    await this.runPromise;
    await this.writeChain;
    await this.sink?.discard();
  }

  tick(now) {
    const dt = (now - this.lastTick) / 1000;
    this.lastTick = now;
    const inst = dt > 0 ? this.tickBytes / dt : 0;
    this.tickBytes = 0;
    this.speed = this.state === 'downloading' ? (this.speed ? this.speed * 0.7 + inst * 0.3 : inst) : 0;
  }

  #abortAll() { for (const c of this.controllers) c.abort(); }

  #fail(e) {
    this.error ??= explain(e);
    if (this.state === 'downloading') { this.state = 'halting'; this.#abortAll(); }
  }

  #enqueue(fn) {
    this.writeChain = this.writeChain
      .then(() => (this.sinkBroken ? undefined : fn(this.sink.writable)))
      .catch((e) => { this.sinkBroken = true; this.#fail(new Error(`Could not write to disk: ${e.message}`)); });
  }

  async #start() {
    this.state = 'probing';
    this.error = null;
    this.pieces = [];
    try {
      await this.#probe();
      if (this.state !== 'probing') return;
      this.sink = await createSink(this.name, this.settings);
      this.name = this.sink.name;
    } catch (e) {
      this.#abortAll();
      if (this.state === 'probing') { this.error = explain(e); this.state = 'error'; }
      return;
    }
    if (this.state === 'probing') await this.#run();
  }

  async #probe() {
    const ctrl = new AbortController();
    this.controllers.add(ctrl);
    const get = (headers) => fetch(this.url, { ...FETCH_OPTS, headers, signal: ctrl.signal });
    let resp = await get({ Range: 'bytes=0-0' });
    let cr = resp.status === 206 ? parseContentRange(resp.headers.get('Content-Range')) : null;
    if (resp.status === 416 || (resp.status === 206 && cr?.total == null)) {
      // Empty file, or a range answer without a total size: fetch it plainly instead.
      resp.body?.cancel();
      resp = await get({});
      cr = null;
    }
    if (!resp.ok) { resp.body?.cancel(); this.controllers.delete(ctrl); throw httpError(resp); }

    this.finalUrl = resp.url || this.url;
    const serverName = nameFromDisposition(resp.headers.get('Content-Disposition')) || nameFromUrl(this.finalUrl);
    let name = this.requestedName || serverName || 'download';
    // A typed name without an extension gets the server's one (e.g. "setup-new" → "setup-new.dmg").
    if (this.requestedName && !extensionOf(name) && serverName) name += extensionOf(serverName);
    this.name = sanitizeName(name);

    if (cr) {
      resp.body?.cancel();
      this.controllers.delete(ctrl);
      this.rangeOk = true;
      this.total = cr.total;
      const etag = resp.headers.get('ETag');
      this.validator = etag && !etag.startsWith('W/') ? etag : resp.headers.get('Last-Modified');
      const n = Math.max(1, Math.min(this.connections, Math.ceil(this.total / MIN_PIECE)));
      const size = Math.ceil(this.total / n);
      for (let s = 0; s < this.total; s += size) {
        this.pieces.push({ start: s, end: Math.min(s + size, this.total) - 1, done: 0 });
      }
    } else {
      // No range support: stream this response over a single connection.
      this.rangeOk = false;
      const len = resp.headers.get('Content-Length');
      const enc = resp.headers.get('Content-Encoding');
      this.total = len != null && (!enc || enc === 'identity') ? Number(len) : null;
      const piece = { start: 0, end: this.total != null ? this.total - 1 : null, done: 0 };
      if (this.total === 0) { resp.body?.cancel(); this.controllers.delete(ctrl); }
      else piece.initial = { resp, ctrl };
      this.pieces.push(piece);
    }
  }

  async #run() {
    this.state = 'downloading';
    this.error = null;
    this.speed = 0;
    this.tickBytes = 0;
    this.lastTick = performance.now();
    await new Promise((resolve) => { this.idle = resolve; this.#pump(); });
    this.idle = null;
    await this.writeChain;

    if (this.state === 'stopped') return;
    if (this.error) { this.state = 'error'; return; }
    if (this.state === 'pausing') { this.state = 'paused'; return; }

    this.state = 'finishing';
    try {
      await this.sink.finalize();
      this.savedPath = this.sink.savedPath;
      this.state = 'done';
    } catch (e) {
      this.error = e;
      this.sinkBroken = true;
      this.state = 'error';
    }
  }

  // Keeps the number of downloading pieces equal to this.connections: parks extra ones
  // (they keep their progress), starts waiting ones, and splits the biggest remaining
  // piece when a connection is free and nothing is waiting. Runs whenever anything changes.
  #pump() {
    if (this.state === 'downloading') {
      const running = this.pieces.filter((p) => p.running && !p.parked);
      // Park the pieces with the most left, so nearly finished ones can finish.
      running.sort((a, b) => remaining(a) - remaining(b));
      for (const p of running.slice(this.connections)) { p.parked = true; p.ctrl?.abort(); }

      let free = this.connections - Math.min(running.length, this.connections);
      while (free > 0) {
        const next = this.pieces.find((p) => !p.running && !isComplete(p)) ?? (this.rangeOk ? this.#split() : null);
        if (!next) break;
        this.#startWorker(next);
        free--;
      }
    }
    if (this.workers === 0) this.idle?.();
  }

  #split() {
    let big = null;
    for (const p of this.pieces) if (p.end != null && (!big || remaining(p) > remaining(big))) big = p;
    if (!big || remaining(big) < 2 * MIN_PIECE) return null;
    const mid = big.start + big.done + Math.ceil(remaining(big) / 2);
    // A running piece stops at its new end on its own (see the read loop in #fetchPiece).
    const piece = { start: mid, end: big.end, done: 0 };
    big.end = mid - 1;
    this.pieces.splice(this.pieces.indexOf(big) + 1, 0, piece);
    return piece;
  }

  #startWorker(p) {
    p.running = true;
    this.workers++;
    this.#runPiece(p)
      .catch((e) => this.#fail(e))
      .finally(() => {
        p.running = false;
        p.parked = false;
        p.ctrl = null;
        this.workers--;
        this.#pump();
      });
  }

  async #runPiece(p) {
    let attempt = 0;
    p.note = '';
    const stopped = () => this.state !== 'downloading' || p.parked;
    while (!stopped() && !isComplete(p)) {
      const init = p.initial;
      p.initial = null;
      const ctrl = init?.ctrl ?? new AbortController();
      p.ctrl = ctrl;
      this.controllers.add(ctrl);
      const before = p.done;
      try {
        await this.#fetchPiece(p, ctrl, init?.resp);
        p.note = '';
      } catch (e) {
        if (stopped()) { p.note = ''; return; } // paused, stopped or parked: not an error
        if (p.done > before) attempt = 0;         // it made progress, so the connection is just flaky
        if (e instanceof FatalError || ++attempt > MAX_RETRIES) throw e;
        p.note = `retrying (${attempt}/${MAX_RETRIES})`;
        const wait = new AbortController();
        p.ctrl = wait;
        this.controllers.add(wait);
        await sleep(1000 * 2 ** (attempt - 1), wait.signal);
        this.controllers.delete(wait);
      } finally {
        this.controllers.delete(ctrl);
      }
    }
  }

  async #fetchPiece(p, ctrl, resp) {
    if (!resp) {
      const headers = {};
      if (this.rangeOk) {
        headers.Range = `bytes=${p.start + p.done}-${p.end}`;
        if (this.validator) headers['If-Range'] = this.validator;
      } else if (p.done > 0) {
        // The server can't continue from the middle, so start this file over.
        p.done = 0;
        this.#enqueue((w) => w.truncate(0));
      }
      resp = await fetch(this.finalUrl, { ...FETCH_OPTS, headers, signal: ctrl.signal });
      if (this.rangeOk) {
        if (resp.status === 200) {
          resp.body?.cancel();
          throw new FatalError('The file changed on the server since the download began. Stop and download it again.');
        }
        if (resp.status !== 206) { resp.body?.cancel(); throw httpError(resp); }
        const cr = parseContentRange(resp.headers.get('Content-Range'));
        if (!cr || cr.start !== p.start + p.done || (cr.total != null && cr.total !== this.total)) {
          resp.body?.cancel();
          throw new FatalError('The server returned a different part of the file than requested.');
        }
      } else if (!resp.ok) {
        resp.body?.cancel();
        throw httpError(resp);
      }
    }

    const reader = resp.body.getReader();
    let buf = [];
    let bufLen = 0;
    const flush = () => {
      if (!bufLen) return;
      const position = p.start + p.done - bufLen;
      const data = new Blob(buf);
      const size = bufLen;
      buf = [];
      bufLen = 0;
      this.pending += size;
      this.#enqueue(async (w) => {
        try { await w.write({ type: 'write', position, data }); } finally { this.pending -= size; }
      });
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = value;
        if (p.end != null) {
          const left = p.end + 1 - (p.start + p.done);
          if (left <= 0) { await reader.cancel().catch(() => {}); break; }
          if (chunk.length > left) chunk = chunk.subarray(0, left);
        }
        buf.push(chunk);
        bufLen += chunk.length;
        p.done += chunk.length;
        this.tickBytes += chunk.length;
        if (bufLen >= FLUSH_AT) {
          flush();
          if (this.pending > MAX_PENDING) await this.writeChain;
        }
      }
    } finally {
      flush(); // keep what was received even when paused mid-piece
    }

    if (p.end != null) {
      if (p.start + p.done < p.end + 1) throw new Error('The connection closed before the piece finished.');
    } else {
      p.finished = true;
    }
  }
}
