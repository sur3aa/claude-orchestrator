'use strict';
// The extension ships its own copy of the engine library (read-only use: it
// reads state and edits the global config), so it works from any install location.
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', '..', 'engine', 'lib');
const dst = path.join(__dirname, '..', 'engine', 'lib');
fs.rmSync(path.join(__dirname, '..', 'engine'), { recursive: true, force: true });
fs.mkdirSync(dst, { recursive: true });
for (const f of fs.readdirSync(src)) if (f.endsWith('.js')) fs.copyFileSync(path.join(src, f), path.join(dst, f));
console.log('engine library copied to extension/engine/lib');
