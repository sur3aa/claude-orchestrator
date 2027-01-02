'use strict';
// Crash-safe file primitives: atomic JSON writes with a .bak copy, corruption
// recovery, a cross-process lock, and size-capped append-only logs.
const fs = require('fs');
const path = require('path');
const { sleep } = require('./util');

function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
}

function parse(txt) {
  return JSON.parse(txt.charCodeAt(0) === 0xfeff ? txt.slice(1) : txt);
}

/**
 * Read JSON. Falls back to file.bak when the main file is corrupt.
 * Returns { data, exists, recovered, error }.
 */
function readJson(file) {
  let exists = false;
  let error = null;
  try {
    const txt = fs.readFileSync(file, 'utf8');
    exists = true;
    return { data: parse(txt), exists, recovered: false, error: null };
  } catch (e) {
    error = e.code || e.message;
    if (e.code === 'ENOENT' && !fs.existsSync(file + '.bak')) return { data: null, exists: false, recovered: false, error: null };
  }
  try {
    const b = parse(fs.readFileSync(file + '.bak', 'utf8'));
    return { data: b, exists, recovered: true, error };
  } catch (e2) {
    return { data: null, exists, recovered: false, error };
  }
}

/**
 * Read a file that belongs to the user, such as Claude Code's settings.json.
 * Never falls back to a .bak: writing old settings back would undo the user's own changes.
 */
function readUserJson(file) {
  let txt;
  try {
    txt = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { data: null, exists: false };
    throw e;
  }
  try {
    return { data: txt.trim() ? parse(txt) : {}, exists: true };
  } catch (e) {
    throw new Error(`${file} is not valid JSON; fix it first (nothing was changed).`);
  }
}

function renameWithRetry(from, to) {
  for (let i = 0; i < 40; i++) {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      sleep(15 + i * 5);
    }
  }
  return false;
}

/** Write text atomically: temp file in the same folder, then rename over the target. */
function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, text);
  try {
    if (!renameWithRetry(tmp, file)) fs.writeFileSync(file, text);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (e) {
      /* already renamed */
    }
  }
}

/** Atomic JSON write. With backup, the previous valid version is kept as file.bak. */
function writeJsonAtomic(file, data, { backup = true } = {}) {
  if (backup) {
    try {
      const cur = fs.readFileSync(file, 'utf8');
      parse(cur);
      fs.writeFileSync(file + '.bak', cur);
    } catch (e) {
      /* no valid previous version */
    }
  }
  writeTextAtomic(file, JSON.stringify(data, null, 1));
}

/**
 * Cross-process lock using mkdir (atomic on every filesystem). Stale locks
 * (crashed writer) are broken after staleMs. If the lock cannot be taken in
 * timeoutMs the function still runs: a hook must never hang Claude Code.
 */
function withLock(lockPath, fn, { timeoutMs = 4000, staleMs = 15000 } = {}) {
  ensureDir(path.dirname(lockPath));
  const start = Date.now();
  let got = false;
  let deniedSince = 0;
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      got = true;
      break;
    } catch (e) {
      if (['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        // Windows reports these while another process is still removing the lock.
        // A folder that really is read-only keeps failing, so stop waiting after 1 s.
        deniedSince = deniedSince || Date.now();
        if (Date.now() - deniedSince > Math.min(1000, timeoutMs)) break;
        sleep(5 + Math.random() * 15);
        continue;
      }
      if (e.code !== 'EEXIST') break;
      deniedSince = 0;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmdirSync(lockPath);
          continue;
        }
      } catch (e2) {
        continue;
      }
      if (Date.now() - start > timeoutMs) break;
      sleep(5 + Math.random() * 15);
    }
  }
  try {
    return fn(got);
  } finally {
    if (got) {
      try {
        fs.rmdirSync(lockPath);
      } catch (e) {
        /* ignore */
      }
    }
  }
}

/** Append one JSON line; the file is rotated to file.1 when it passes maxBytes. */
function appendLine(file, obj, maxBytes = 2 * 1024 * 1024) {
  ensureDir(path.dirname(file));
  try {
    if (fs.statSync(file).size > maxBytes) renameWithRetry(file, file + '.1');
  } catch (e) {
    /* new file */
  }
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

/** Read the last n JSON lines of a JSONL file (bounded read from the end). */
function readJsonlTail(file, maxLines = 2000, maxBytes = 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const out = [];
    for (const l of lines.slice(-maxLines)) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l));
      } catch (e) {
        /* skip partial line */
      }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { ensureDir, readJson, readUserJson, writeJsonAtomic, writeTextAtomic, withLock, appendLine, readJsonlTail };
