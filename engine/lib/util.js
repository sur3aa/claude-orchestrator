'use strict';
// Small shared helpers. No dependencies.

/** Current time in ms. Tests may pin the clock with ORCH_TEST_NOW. */
function now() {
  const t = process.env.ORCH_TEST_NOW;
  return t ? Number(t) : Date.now();
}

function iso(t) {
  return new Date(t == null ? now() : t).toISOString();
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
/** Synchronous sleep (hooks are short-lived synchronous scripts). */
function sleep(ms) {
  Atomics.wait(sleepBuf, 0, 0, Math.max(1, Math.round(ms)));
}

function trunc(s, n) {
  if (s == null) return '';
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function round1(x) {
  return x == null ? null : Math.round(x * 10) / 10;
}

function firstLine(s, n = 80) {
  const l = String(s || '').split(/\r?\n/).find((x) => x.trim()) || '';
  return trunc(l.trim(), n);
}

function minutesSince(isoStr, t = now()) {
  const s = Date.parse(isoStr || '');
  return Number.isFinite(s) ? (t - s) / 60000 : 0;
}

module.exports = { now, iso, sleep, trunc, round1, firstLine, minutesSince };
