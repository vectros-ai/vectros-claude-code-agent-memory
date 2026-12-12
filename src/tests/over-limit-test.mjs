#!/usr/bin/env node
/**
 * The pause after a 402: its tunable, its wait, the marker that cannot be written, and the line
 * `report.mjs` prints while it lasts (plain and `--compare`). → candidates.mjs § overLimited.
 *
 * The wait is read once, when config.mjs loads, so every case that changes it runs in a child process
 * with its own runtime root. No case reaches the network: `--compare` points at a closed local port.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check, eq, done } from './assert.mjs';
import './isolate.mjs';
import { resolveConfig, SPEC } from '../config.mjs';
import { markOverLimit, overLimitFile, overLimited } from '../candidates.mjs';

const SRC = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ENVK = 'VECTROS_MEM_SPOOL_OVER_LIMIT_RECHECK_MS';
const DEF = 60 * 60_000;

console.log('\n=== 1. VECTROS_MEM_SPOOL_OVER_LIMIT_RECHECK_MS: default, both bounds inclusive, out of range falls back ===');
{
  const missing = path.join(os.tmpdir(), `over-limit-test-no-config-${process.pid}.json`);
  const at = (v) => resolveConfig({ file: missing, env: v === undefined ? {} : { [ENVK]: v } }).values.SPOOL_OVER_LIMIT_RECHECK_MS;
  eq('the env name is the documented one', SPEC.SPOOL_OVER_LIMIT_RECHECK_MS.env, ENVK);
  eq('default: one hour', at(undefined), DEF);
  eq('60000 accepted (the floor)', at('60000'), 60_000);
  eq('86400000 accepted (the ceiling)', at('86400000'), 86_400_000);
  eq('59999 refused: the default stands', at('59999'), DEF);
  eq('86400001 refused: the default stands', at('86400001'), DEF);
  eq('not an integer: the default stands', at('soon'), DEF);
}

/** Run a snippet in a child with its own runtime root and the given wait; it prints one JSON line. */
function child(code, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'over-limit-child-'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, VECTROS_MEMORY_HOME: root, VECTROS_HOOKLOG_PATH: path.join(root, 'hooks.log'), ...env },
  });
  return { ...r, root };
}
const candidatesUrl = pathToFileURL(path.join(SRC, 'candidates.mjs')).href;
const probe = `
  const c = await import(${JSON.stringify(candidatesUrl)});
  const now = Date.now();
  const wrote = c.markOverLimit('over-limit-test');
  console.log(JSON.stringify({ wrote, at30s: c.overLimited(now + 30_000), at61s: c.overLimited(now + 61_000), at59m: c.overLimited(now + 59 * 60_000), at61m: c.overLimited(now + 61 * 60_000) }));
`;

console.log('\n=== 2. the wait the variable sets is the wait the spool keeps ===');
{
  const dflt = child(probe, { [ENVK]: '' });
  const d = JSON.parse(dflt.stdout.trim().split('\n').pop() || '{}');
  eq('default: the marker is written', d.wrote, true);
  eq('default: still paused after 59 minutes', d.at59m, true);
  eq('default: no longer paused after 61 minutes', d.at61m, false);

  const short = child(probe, { [ENVK]: '60000' });
  const s = JSON.parse(short.stdout.trim().split('\n').pop() || '{}');
  eq('60000: paused 30 seconds later', s.at30s, true);
  eq('60000: no longer paused 61 seconds later', s.at61s, false);
}

console.log('\n=== 3. a marker that cannot be written: no pause, and the log says why ===');
{
  // A directory where the marker file goes makes the write fail on every platform.
  const f = overLimitFile();
  fs.mkdirSync(f, { recursive: true });
  eq('markOverLimit reports the failure', markOverLimit('over-limit-test'), false);
  const log = fs.readFileSync(process.env.VECTROS_HOOKLOG_PATH, 'utf8');
  check('the log says the pause marker could not be written', log.includes('the pause marker could not be written'));
  check('...and that writes will be retried on every Stop', log.includes('retried on every Stop until the limit lifts'));
  fs.rmdirSync(f);
  eq('with no marker, nothing is paused', overLimited(), false);
}

console.log('\n=== 4. report.mjs prints the pause line while it lasts, plain and --compare ===');
{
  const reportJs = path.join(SRC, 'report.mjs');
  const run = (root, args) => spawnSync(process.execPath, [reportJs, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, VECTROS_MEMORY_HOME: root, VECTROS_HOOKLOG_PATH: path.join(root, 'hooks.log'),
      VECTROS_API_KEY: 'ssk_test_fake_for_unit_tests', VECTROS_API_BASE_URL: 'http://127.0.0.1:9', VECTROS_ALLOW_INSECURE_BASE_URL: '1',
    },
  });
  const LINE = 'spooled writes paused: account at a usage or credit limit (402)';
  for (const paused of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'over-limit-report-'));
    // The plain report needs a hook log to read; one line is enough.
    fs.writeFileSync(path.join(root, 'hooks.log'), `${new Date().toISOString()} [recall] over-limit-test\n`);
    if (paused) {
      const m = child(`const c = await import(${JSON.stringify(candidatesUrl)}); console.log(c.markOverLimit('over-limit-test'));`, { VECTROS_API_BASE_URL: 'http://127.0.0.1:9', VECTROS_ALLOW_INSECURE_BASE_URL: '1' });
      // the child used its own root: copy its marker into this one
      const marker = fs.readdirSync(m.root).find((n) => n.startsWith('over-limit'));
      check('the marker was written for the report root', !!marker);
      if (marker) fs.copyFileSync(path.join(m.root, marker), path.join(root, marker));
    }
    const plain = run(root, []);
    const cmp = run(root, ['--compare']);
    eq(`plain report ${paused ? 'prints' : 'does not print'} the pause line`, plain.stdout.includes(LINE), paused);
    eq(`--compare ${paused ? 'prints' : 'does not print'} the pause line`, cmp.stdout.includes(LINE), paused);
  }
}

done();
