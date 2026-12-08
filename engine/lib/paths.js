'use strict';
// Path handling: global locations, project identification and reliable
// Windows-safe path comparison (case, slashes, trailing separators).
const os = require('os');
const path = require('path');
const fs = require('fs');

const IS_WIN = process.platform === 'win32';

/** Home directory. ORCH_HOME exists only so tests never touch the real one. */
function homeDir() {
  return process.env.ORCH_HOME || os.homedir();
}
function globalDir() {
  return path.join(homeDir(), '.claude', 'orchestrator');
}
function globalConfigPath() {
  return path.join(globalDir(), 'config.json');
}
function modelWindowsPath() {
  return path.join(globalDir(), 'model-windows.json');
}
function globalLogPath() {
  return path.join(globalDir(), 'logs', 'errors.log');
}
function claudeSettingsPath() {
  return path.join(homeDir(), '.claude', 'settings.json');
}

/** Absolute, resolved path without trailing separators. Accepts C:/x, C:\x\, /c/x (Git Bash). */
function normalizePath(p) {
  if (!p || typeof p !== 'string') return null;
  let s = p.trim().replace(/^"(.*)"$/, '$1');
  if (!s) return null;
  if (IS_WIN) {
    const m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(s);
    if (m) s = m[1] + ':\\' + (m[2] || '');
  }
  s = path.resolve(s);
  if (IS_WIN) s = s.replace(/\//g, '\\');
  const root = path.parse(s).root;
  while (s.length > root.length && /[\\/]$/.test(s)) s = s.slice(0, -1);
  if (IS_WIN && /^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  return s;
}

/** Comparison key: normalized, and case-insensitive on Windows. */
function pathKey(p) {
  const n = normalizePath(p);
  if (!n) return null;
  return IS_WIN ? n.toLowerCase() : n;
}

function samePath(a, b) {
  const ka = pathKey(a);
  return ka != null && ka === pathKey(b);
}

/** True when child is parent itself or inside it. C:\SHOP never matches C:\SHOP2. */
function isSameOrInside(child, parent) {
  const c = pathKey(child);
  const p = pathKey(parent);
  if (!c || !p) return false;
  if (c === p) return true;
  const pre = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(pre);
}

function projectStateDir(root) {
  return path.join(root, '.claude', 'orchestrator');
}

/**
 * Identify the project for a hook call. Claude Code sets CLAUDE_PROJECT_DIR to the
 * folder the session was opened in; cwd is the fallback.
 * Returns { managed, root, reason }.
 */
function resolveProject(input, env = process.env) {
  const raw = env.CLAUDE_PROJECT_DIR || (input && (input.cwd || (input.workspace && input.workspace.project_dir)));
  const root = normalizePath(raw);
  if (!root) return { managed: false, root: null, reason: 'no-project-dir' };
  return classifyRoot(root);
}

function classifyRoot(root) {
  let st;
  try {
    st = fs.statSync(root);
  } catch (e) {
    return { managed: false, root, reason: 'missing' };
  }
  if (!st.isDirectory()) return { managed: false, root, reason: 'not-a-directory' };
  if (path.parse(root).root.length >= root.length) return { managed: false, root, reason: 'drive-root' };
  if (samePath(root, homeDir())) return { managed: false, root, reason: 'home-folder' };
  if (isSameOrInside(root, path.join(homeDir(), '.claude'))) return { managed: false, root, reason: 'claude-config-folder' };
  return { managed: true, root, reason: 'ok' };
}

module.exports = {
  IS_WIN,
  homeDir,
  globalDir,
  globalConfigPath,
  modelWindowsPath,
  globalLogPath,
  claudeSettingsPath,
  normalizePath,
  pathKey,
  samePath,
  isSameOrInside,
  projectStateDir,
  resolveProject,
  classifyRoot,
};
