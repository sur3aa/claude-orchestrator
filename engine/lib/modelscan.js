'use strict';
// One-off scan of Claude Code's own session logs for the models this account
// has actually used (real API responses). Used at install time and from the
// CLI / sidebar "Rescan" button; never in a hook.
const fs = require('fs');
const path = require('path');
const P = require('./paths');
const PK = require('./picker');

const MODEL_RE = /"model":"(claude-[a-z0-9.-]+)(?:\[[^\]]*\])?","id":"msg_/g;

function scan(maxFiles = 4000) {
  const root = path.join(P.homeDir(), '.claude', 'projects');
  const seen = {};
  let files = 0;
  const walk = (d) => {
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of ents) {
      if (files >= maxFiles) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) {
        files++;
        let txt;
        try {
          txt = fs.readFileSync(p, 'utf8');
        } catch (err) {
          continue;
        }
        let m;
        MODEL_RE.lastIndex = 0;
        while ((m = MODEL_RE.exec(txt))) seen[m[1]] = (seen[m[1]] || 0) + 1;
      }
    }
  };
  walk(root);
  for (const id of Object.keys(seen)) {
    const alias = PK.aliasForModelId(id);
    const cat = PK.CATALOG.find((c) => c.alias === alias);
    // Tie an alias to an id only when it is the id the catalog expects.
    PK.noteObserved(id, cat && cat.id === id ? alias : null);
  }
  return { files, models: seen };
}

module.exports = { scan };
