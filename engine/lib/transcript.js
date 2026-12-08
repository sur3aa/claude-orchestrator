'use strict';
// Reads token usage from Claude Code's own session logs. Only the tail of the
// file is read, so cost does not grow with session length.
const fs = require('fs');
const path = require('path');

function readTailLines(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return { lines, size };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Context occupied by the latest model request, as reported by the API:
 * input + cache-read + cache-creation tokens (the same basis Claude Code uses).
 * Returns { tokens, model, at } or null.
 */
function lastUsage(file) {
  if (!file) return null;
  for (const bytes of [262144, 4194304]) {
    let r;
    try {
      r = readTailLines(file, bytes);
    } catch (e) {
      return null;
    }
    for (let i = r.lines.length - 1; i >= 0; i--) {
      const l = r.lines[i];
      if (!l.includes('"usage"') || !l.includes('"assistant"')) continue;
      let o;
      try {
        o = JSON.parse(l);
      } catch (e) {
        continue;
      }
      const m = o && o.message;
      if (o.type !== 'assistant' || !m || !m.usage || m.model === '<synthetic>') continue;
      const u = m.usage;
      const tokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (tokens <= 0) continue;
      return { tokens, model: m.model || null, at: o.timestamp || null };
    }
    if (r.size <= bytes) break;
  }
  return null;
}

function fileSize(f) {
  try {
    return fs.statSync(f).size;
  } catch (e) {
    return null;
  }
}

function fileMtime(f) {
  try {
    return fs.statSync(f).mtimeMs;
  } catch (e) {
    return null;
  }
}

/** Claude Code stores subagent logs at <session>/subagents/agent-<id>.jsonl next to the main log. */
function subagentTranscript(input, agentId) {
  if (input.agent_transcript_path) return input.agent_transcript_path;
  if (!input.transcript_path || !input.session_id || !agentId) return null;
  return path.join(path.dirname(input.transcript_path), input.session_id, 'subagents', `agent-${agentId}.jsonl`);
}

function subagentMeta(input, agentId) {
  const t = subagentTranscript(input, agentId);
  if (!t) return null;
  try {
    return JSON.parse(fs.readFileSync(t.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

module.exports = { lastUsage, fileSize, fileMtime, subagentTranscript, subagentMeta };
