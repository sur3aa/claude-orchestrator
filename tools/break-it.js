'use strict';
// Puts one fault at a time into the code and runs the tests. A fault that no test notices is a gap in the tests.
//   node tools/break-it.js
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const FAULTS = [
  ['install/install.js', 'this copy is not recognised by its folder', "cmd.toLowerCase().includes(ENGINE.toLowerCase() + '/')", 'false'],
  ['install/install.js', 'another copy is not recognised by its name', '|| OTHER_COPY.test(cmd)', ''],
  ['install/install.js', 'hooks of a moved folder keep the old path', 'for (const h of old) h.command = hookCmd(ev);', ''],
  ['install/install.js', 'the status line of a moved folder keeps the old path', 'next.statusLine.command = line;', ''],
  ['install/uninstall.js', 'a whole group goes when one hook in it is ours', 'g.hooks = g.hooks.filter((h) => !isOurs(h))', 'g.hooks = []'],
  ['engine/lib/store.js', 'broken settings are read as empty', 'throw new Error(`${file} is not valid JSON; fix it first (nothing was changed).`);', 'return { data: {}, exists: true };'],
  ['engine/lib/config.js', 'a broken config is overwritten without a copy', 'if (r.error && r.exists)', 'if (false)'],
  ['engine/lib/config.js', 'the window of Opus 5.6 is unknown', "    'claude-opus-5-6': 1000000,\n", ''],
  ['engine/lib/config.js', 'the window of Sonnet 5.6 is unknown', "    'claude-sonnet-5-6': 1000000,\n", ''],
  ['engine/lib/picker.js', 'Opus 5.6 gets no effort setting', "  'claude-opus-5-6': EFFORTS,\n", ''],
  ['engine/lib/events.js', 'a task is replaced for ever', 'if (task.attempts >= c.cfg.subagents.maxAttemptsPerTask) {', 'if (false) {'],
  ['engine/lib/events.js', 'a refused launch counts as an agent', 'task.attempts = Math.max(0, (task.attempts || 0) - 1);', ''],
  ['engine/lib/events.js', 'duplicate launches are allowed', 'if (busy || st.pendingSpawns.some((s) => s.taskId === id)) {', 'if (false) {'],
  ['engine/lib/events.js', 'a checkpointed agent can carry on', 'if (!allowedWhileGated(c, a, tool)) decision =', 'if (false) decision ='],
  ['engine/lib/events.js', 'a handoff is loaded into every new session', 'm.consumedBy = c.sid;', ''],
];

let missed = 0;
for (const [name, what, from, to] of FAULTS) {
  const file = path.join(REPO, name);
  const good = fs.readFileSync(file, 'utf8');
  const text = good.replace(/\r\n/g, '\n');
  if (text.split(from).length !== 2) throw new Error(`"${what}" should match exactly one place in ${name}`);
  try {
    fs.writeFileSync(file, text.replace(from, () => to));
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/faults.test.js', 'test/install.test.js', 'test/flows.test.js'], { encoding: 'utf8', cwd: REPO, timeout: 300000 });
    // Some tests must still pass: code that can't load proves nothing.
    const noticed = /^# pass [1-9]/m.test(run.stdout) && /^# fail [1-9]/m.test(run.stdout);
    if (!noticed) missed++;
    console.log(noticed ? 'noticed' : 'MISSED ', what);
  } finally {
    fs.writeFileSync(file, good);
  }
}
console.log(`${FAULTS.length - missed} of ${FAULTS.length} faults noticed`);
process.exitCode = missed ? 1 : 0;
