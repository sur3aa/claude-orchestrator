'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const P = require('../engine/lib/paths');
const C = require('../engine/lib/config');
const store = require('../engine/lib/store');
const M = require('../engine/lib/monitor');
const H = require('../engine/lib/handoff');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-unit-'));
process.env.ORCH_HOME = path.join(tmp, 'home');
fs.mkdirSync(path.join(process.env.ORCH_HOME, '.claude'), { recursive: true });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('paths: Windows casing, slashes and trailing separators match', () => {
  assert.ok(P.samePath('C:\\SHOP', 'c:/shop/'));
  assert.ok(P.samePath('C:\\SHOP\\', 'C:\\shop'));
  assert.ok(P.samePath('/c/SHOP', 'C:\\SHOP'));
  assert.equal(P.normalizePath('c:/Foo/Bar///'), 'C:\\Foo\\Bar');
});

test('paths: similarly named folders never match, subfolders do', () => {
  assert.equal(P.isSameOrInside('C:\\SHOP2', 'C:\\SHOP'), false);
  assert.equal(P.isSameOrInside('C:\\SHOP-old\\x', 'C:\\SHOP'), false);
  assert.equal(P.isSameOrInside('C:\\SHOP\\shop-platform', 'C:\\shop'), true);
  assert.equal(P.isSameOrInside('C:\\SHOP', 'C:\\SHOP\\'), true);
});

test('paths: home, drive roots, missing folders and ~/.claude are not managed', () => {
  assert.equal(P.classifyRoot(P.normalizePath(process.env.ORCH_HOME)).reason, 'home-folder');
  assert.equal(P.classifyRoot('C:\\').reason, 'drive-root');
  assert.equal(P.classifyRoot(path.join(tmp, 'nope')).reason, 'missing');
  assert.equal(P.classifyRoot(path.join(process.env.ORCH_HOME, '.claude')).reason, 'claude-config-folder');
  assert.equal(P.classifyRoot(tmp).managed, true);
});

test('config: exclusions, inclusions and the most specific rule', () => {
  const cfg = C.defaults();
  cfg.excludedProjects = ['C:\\Experimental-Project\\'];
  assert.equal(C.projectStatus(cfg, 'c:\\experimental-project').enabled, false);
  assert.equal(C.projectStatus(cfg, 'C:\\Experimental-Project2').enabled, true);
  assert.equal(C.projectStatus(cfg, 'C:\\SHOP').reason, 'default');
  cfg.includedProjects = ['C:\\Experimental-Project\\keep'];
  assert.equal(C.projectStatus(cfg, 'C:\\Experimental-Project\\keep').enabled, true);
  cfg.enabled = false;
  assert.equal(C.projectStatus(cfg, 'C:\\SHOP').reason, 'global-disabled');
  const opt = C.defaults();
  opt.defaultProjectEnabled = false;
  assert.equal(C.projectStatus(opt, 'C:\\SHOP').enabled, false);
  C.applyProjectEnabled(opt, 'C:\\SHOP', true);
  assert.equal(C.projectStatus(opt, 'c:\\shop\\').enabled, true);
});

test('config: toggling a project off and on leaves clean lists and keeps unknown keys', () => {
  fs.mkdirSync(path.dirname(P.globalConfigPath()), { recursive: true });
  fs.writeFileSync(P.globalConfigPath(), JSON.stringify({ enabled: true, myNote: 'keep me' }));
  C.setProjectEnabled('C:\\Roblox-Games', false);
  let cfg = C.loadConfig().cfg;
  assert.deepEqual(cfg.excludedProjects, ['C:\\Roblox-Games']);
  assert.equal(C.projectStatus(cfg, 'c:/roblox-games/').enabled, false);
  C.setProjectEnabled('c:/roblox-games/', true);
  cfg = C.loadConfig().cfg;
  assert.deepEqual(cfg.excludedProjects, []);
  assert.deepEqual(cfg.includedProjects, []);
  assert.equal(cfg.myNote, 'keep me');
  C.setGlobalEnabled(false);
  assert.equal(C.loadConfig().cfg.enabled, false);
  C.setGlobalEnabled(true);
  C.setValue('subagents.contextHandoffPercent', 40);
  assert.equal(C.loadConfig().cfg.subagents.contextHandoffPercent, 40);
  assert.equal(C.loadConfig().cfg.subagents.runtimeLimitMinutes, 30);
  assert.throws(() => C.setValue('monitoring.externalServices', true));
});

test('store: atomic write keeps the previous version as .bak and recovers from a corrupt file', () => {
  const f = path.join(tmp, 's', 'x.json');
  store.writeJsonAtomic(f, { v: 1 });
  store.writeJsonAtomic(f, { v: 2 });
  fs.writeFileSync(f, '{"v": 3, broken');
  const r = store.readJson(f);
  assert.equal(r.recovered, true);
  assert.deepEqual(r.data, { v: 1 }, '.bak holds the last version before the corrupted one');
  assert.equal(store.readJson(path.join(tmp, 'none.json')).exists, false);
});

test('store: the lock serialises concurrent processes (no lost updates)', async () => {
  const f = path.join(tmp, 'counter.json');
  store.writeJsonAtomic(f, { n: 0 });
  const script = `
    const s=require(${JSON.stringify(path.join(__dirname, '..', 'engine', 'lib', 'store.js'))});
    const f=${JSON.stringify(f)};
    for(let i=0;i<25;i++) s.withLock(f+'.lock',()=>{const d=s.readJson(f).data; d.n++; s.writeJsonAtomic(f,d);});`;
  await Promise.all(
    Array.from({ length: 8 }, () => new Promise((res, rej) => {
      const p = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
      p.on('exit', (code) => (code === 0 ? res() : rej(new Error('child failed ' + code))));
    }))
  );
  assert.equal(store.readJson(f).data.n, 200);
});

test('monitor: window sources and levels', () => {
  const cfg = C.defaults();
  assert.deepEqual(M.windowFor('claude-opus-5-5', cfg, 100000, null), { window: 1000000, source: 'config' });
  // Documented 1M models.
  for (const m of ['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-fable-5-2[1m]']) {
    assert.deepEqual(M.windowFor(m, cfg, 100000, null), { window: 1000000, source: 'config' }, m);
  }
  // Haiku 4.5 stays 200k; unknown models use the conservative fallback, not 1M.
  assert.deepEqual(M.windowFor('claude-haiku-4-5', cfg, 100000, null), { window: 200000, source: 'config' });
  assert.deepEqual(M.windowFor('claude-future-9', cfg, 100000, null), { window: 200000, source: 'config' });
  assert.deepEqual(M.windowFor(null, cfg, 100000, null), { window: 200000, source: 'config' });
  // Evidence beats the fallback: more tokens than the window proves a bigger window.
  assert.deepEqual(M.windowFor('claude-future-9', cfg, 250000, null), { window: 1000000, source: 'inferred' });
  assert.deepEqual(M.windowFor('claude-opus-5-5', cfg, 1, { size: 500000, model: 'claude-opus-5-5[1m]' }), { window: 500000, source: 'statusline' });
  // Main thresholds 20 / 25 / 30.
  assert.deepEqual([cfg.mainAgent.warningPercent, cfg.mainAgent.prepareHandoffPercent, cfg.mainAgent.criticalHandoffPercent], [20, 25, 30]);
  assert.equal(M.mainLevel(19.9, cfg.mainAgent), 'ok');
  assert.equal(M.mainLevel(20, cfg.mainAgent), 'warning');
  assert.equal(M.mainLevel(25, cfg.mainAgent), 'prepare');
  assert.equal(M.mainLevel(29.9, cfg.mainAgent), 'prepare');
  assert.equal(M.mainLevel(30, cfg.mainAgent), 'critical');
  // 1M window: 250k tokens = prepare, before the earliest auto-compaction seen (306k).
  assert.equal(M.mainLevel((100 * 250000) / 1000000, cfg.mainAgent), 'prepare');
  // Subagent limits.
  assert.equal(cfg.subagents.contextHandoffPercent, 30);
  assert.equal(cfg.subagents.runtimeLimitMinutes, 30);
  assert.equal(M.mainLevel(null, cfg.mainAgent), 'unknown');
});

test('handoff: section parser', () => {
  const s = H.parseSections('# T\n## Completed work\n- a\n## Outstanding work\n- b\n- c\n');
  assert.equal(s['Completed work'], '- a');
  assert.equal(s['Outstanding work'], '- b\n- c');
});
