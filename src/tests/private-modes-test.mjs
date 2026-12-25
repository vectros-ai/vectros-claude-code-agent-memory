#!/usr/bin/env node
/**
 * Everything this runtime writes is readable by its owner only: files 0600, directories 0700.
 *
 * The runtime directory can hold the plaintext `credentials.json` fallback (an Anthropic token) and
 * the session queues, which carry excerpts of what an agent said. Node's own defaults (0666/0777
 * before the umask) made all of it world-readable under the usual umask of 022, so these cases pin
 * the mode at each kind of write, the replacement of an existing readable file, and the pass that
 * `init` and `set-token` run over a tree an earlier version left readable.
 *
 * POSIX modes only: on Windows a mode maps to the read-only bit and nothing else, so the file says so
 * and stops.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { check, eq, done } from './assert.mjs';
import './isolate.mjs';
import { writeFileAtomic } from '../atomic.mjs';
import { tightenEntries, tightenTree } from '../private-fs.mjs';
import { append as queueAppend, queuePath } from '../queue.mjs';
import { append as spoolAppend, spoolPath } from '../spool.mjs';
import { writeState, statePath } from '../state.mjs';
import { hlog } from '../hooklog.mjs';
import { claim } from '../lock.mjs';

const SRC = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const modeOf = (p) => fs.statSync(p).mode & 0o777;
const octal = (m) => `0${m.toString(8)}`;
const tmpRoot = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `vectros-mem-modes-${prefix}-`));

if (process.platform === 'win32') {
  console.log('SKIPPED: file modes are POSIX-only; on Windows the per-user profile directory protects these files');
  done();
  process.exit(0);
}

// Make the default umask's effect visible: a test run under umask 077 would pass without any fix.
process.umask(0o022);

console.log('=== 1. writeFileAtomic: a new file is 0600, and replacing a readable one makes it 0600 ===');
{
  const dir = tmpRoot('atomic');
  const fresh = path.join(dir, 'fresh.json');
  check('the write lands', writeFileAtomic(fresh, '{}'));
  eq('a new file is created owner-only', octal(modeOf(fresh)), '0600');

  const readable = path.join(dir, 'readable.json');
  fs.writeFileSync(readable, 'old', { mode: 0o644 });
  fs.chmodSync(readable, 0o644);
  writeFileAtomic(readable, 'new');
  eq('replacing a 0644 file leaves it 0600 (the rename carries the new mode)', octal(modeOf(readable)), '0600');
  eq('and the content is the new one', fs.readFileSync(readable, 'utf8'), 'new');

  // A stale temporary file of the same name (a crash between write and rename) already exists, so
  // the creation mode alone would not apply to it.
  const stale = path.join(dir, 'stale.json');
  fs.writeFileSync(`${stale}.${process.pid}.tmp`, 'leftover', { mode: 0o644 });
  fs.chmodSync(`${stale}.${process.pid}.tmp`, 0o644);
  writeFileAtomic(stale, 'new');
  eq('a stale readable temporary file does not carry its mode over', octal(modeOf(stale)), '0600');
}

console.log('\n=== 2. keepExistingMode: a file the user owns keeps its mode; a new one is still 0600 ===');
{
  const dir = tmpRoot('keep');
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, '{}', { mode: 0o644 });
  fs.chmodSync(settings, 0o644);
  writeFileAtomic(settings, '{"hooks":{}}', { keepExistingMode: true });
  eq("an existing file keeps the user's own mode", octal(modeOf(settings)), '0644');

  const created = path.join(dir, 'new-settings.json');
  writeFileAtomic(created, '{}', { keepExistingMode: true });
  eq('a file created through the same path is owner-only', octal(modeOf(created)), '0600');
}

console.log('\n=== 3. the runtime\'s own writers create 0700 directories and 0600 files ===');
{
  const parent = tmpRoot('home');
  const home = path.join(parent, 'vectros-memory'); // does not exist yet: the first write creates it
  const before = { home: process.env.VECTROS_MEMORY_HOME, log: process.env.VECTROS_HOOKLOG_PATH };
  process.env.VECTROS_MEMORY_HOME = home;
  delete process.env.VECTROS_HOOKLOG_PATH;
  try {
    const sid = 'modes-session';
    check('a queue append lands', queueAppend(sid, { kind: 'turn', text: 'an excerpt of the conversation' }));
    check('a spool append lands', spoolAppend(sid, { kind: 'proposal' }));
    check('a state write lands', writeState(sid, { injectedIds: [] }));
    hlog('modes', 'a log line', sid);
    const lockFile = path.join(home, 'locks', 'modes.lock');
    check('a lock claim lands', claim(lockFile, sid).proceed);
    eq('the lock file is 0600', octal(modeOf(lockFile)), '0600');

    eq('the runtime directory created by the first write is 0700', octal(modeOf(home)), '0700');
    for (const [what, file] of [
      ['queue', queuePath(sid)], ['spool', spoolPath(sid)], ['state', statePath(sid)],
      ['hooks.log', path.join(home, 'hooks.log')],
    ]) {
      eq(`the ${what} file is 0600`, octal(modeOf(file)), '0600');
      eq(`the ${what} file's directory is 0700`, octal(modeOf(path.dirname(file))), '0700');
    }
  } finally {
    if (before.home === undefined) delete process.env.VECTROS_MEMORY_HOME;
    else process.env.VECTROS_MEMORY_HOME = before.home;
    if (before.log === undefined) delete process.env.VECTROS_HOOKLOG_PATH;
    else process.env.VECTROS_HOOKLOG_PATH = before.log;
  }
}

console.log('\n=== 4. tightenTree removes group/other access, keeps the owner\'s bits, and follows no link ===');
{
  const root = tmpRoot('tighten');
  const sub = path.join(root, 'queue');
  fs.mkdirSync(sub, { mode: 0o755 });
  fs.chmodSync(root, 0o755);
  fs.chmodSync(sub, 0o755);
  const data = path.join(sub, 's.jsonl');
  fs.writeFileSync(data, '{}\n');
  fs.chmodSync(data, 0o644);
  const native = path.join(root, 'binding.node');
  fs.writeFileSync(native, 'x');
  fs.chmodSync(native, 0o755);
  const outside = path.join(tmpRoot('outside'), 'not-ours.txt');
  fs.writeFileSync(outside, 'x');
  fs.chmodSync(outside, 0o644);
  fs.symlinkSync(outside, path.join(root, 'link'));

  const r = tightenTree(root);
  eq('four entries were tightened', r.tightened, 4);
  eq('nothing failed', r.failed.length, 0);
  eq('the root directory is 0700', octal(modeOf(root)), '0700');
  eq('a subdirectory is 0700', octal(modeOf(sub)), '0700');
  eq('a data file is 0600', octal(modeOf(data)), '0600');
  eq("an owner-executable file keeps the owner's execute bit (0700)", octal(modeOf(native)), '0700');
  eq('the target of a link inside the tree is not changed', octal(modeOf(outside)), '0644');
  eq('a second pass finds nothing left to do', tightenTree(root).tightened, 0);
  eq('a missing root is not an error', tightenTree(path.join(root, 'absent')).failed.length, 0);
}

/**
 * The plaintext fallback, driven end to end. Running a COPY of the runtime from a directory with no
 * `node_modules` makes `@napi-rs/keyring` unresolvable, so `set-token` takes the file branch on every
 * platform without touching the machine's real credential store. Every child gets its own
 * `credentials.json`: `isolate.mjs` points VECTROS_HOOK_CREDENTIALS at the REAL one, and this test
 * must never be able to write there.
 */
console.log('\n=== 5. set-token\'s plaintext fallback writes a 0600 file and tightens a readable tree ===');
{
  const runtime = tmpRoot('runtime');
  for (const f of fs.readdirSync(SRC)) {
    if (f.endsWith('.mjs')) fs.copyFileSync(path.join(SRC, f), path.join(runtime, f));
  }
  const claudeConfig = tmpRoot('creds');
  const home = path.join(claudeConfig, 'vectros-memory'); // the dedicated default directory
  fs.mkdirSync(home, { mode: 0o755 });
  fs.chmodSync(home, 0o755);
  const creds = path.join(home, 'credentials.json');
  fs.writeFileSync(creds, '{"ANTHROPIC_API_KEY":"sk-ant-test-existing"}\n');
  fs.chmodSync(creds, 0o644);
  const leftover = path.join(home, 'queue');
  fs.mkdirSync(leftover, { mode: 0o755 });
  fs.chmodSync(leftover, 0o755);

  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeConfig, VECTROS_HOOKLOG_PATH: path.join(home, 'hooks.log') };
  delete env.VECTROS_MEMORY_HOME;
  delete env.VECTROS_HOOK_CREDENTIALS;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  const r = spawnSync(process.execPath, [path.join(runtime, 'cli.mjs'), 'set-token'], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true, input: 'sk-ant-oat01-modes-test\n', env,
  });
  check('set-token exits 0', r.status === 0, `${r.stdout}${r.stderr}`.slice(0, 600));
  check('it took the plaintext fallback (the precondition of this case)',
    /falling back to the plaintext credentials\.json tier/.test(r.stdout || ''), r.stdout);
  eq('credentials.json is 0600 after the write', octal(modeOf(creds)), '0600');
  const stored = JSON.parse(fs.readFileSync(creds, 'utf8'));
  eq('the token is stored', stored.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-modes-test');
  eq('the key already in the file is kept', stored.ANTHROPIC_API_KEY, 'sk-ant-test-existing');
  eq('the runtime directory is tightened to 0700', octal(modeOf(home)), '0700');
  eq('a directory an earlier version left readable is tightened too', octal(modeOf(leftover)), '0700');
}

/** A fresh copy of the runtime in a directory with no node_modules (see case 5 for why), and its env. */
function runtimeCopy() {
  const runtime = tmpRoot('runtime');
  for (const f of fs.readdirSync(SRC)) {
    if (f.endsWith('.mjs')) fs.copyFileSync(path.join(SRC, f), path.join(runtime, f));
  }
  return runtime;
}
/** A readable 0755/0644 tree, as an earlier version left it. */
function readableTree(home) {
  fs.mkdirSync(path.join(home, 'queue'), { recursive: true });
  for (const d of [home, path.join(home, 'queue')]) fs.chmodSync(d, 0o755);
  const q = path.join(home, 'queue', 's.jsonl');
  fs.writeFileSync(q, '{}\n');
  fs.chmodSync(q, 0o644);
  return q;
}
function runCli(runtime, args, env, input) {
  const clean = { ...process.env, ...env, PATH: path.dirname(process.execPath) };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete clean[k];
  delete clean.CLAUDE_CODE_OAUTH_TOKEN;
  return spawnSync(process.execPath, [path.join(runtime, 'cli.mjs'), ...args], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true, input, env: clean,
  });
}

console.log('\n=== 6. init tightens the dedicated default runtime directory; --dry-run changes nothing ===');
{
  const runtime = runtimeCopy();
  const claudeConfig = tmpRoot('claude');
  const home = path.join(claudeConfig, 'vectros-memory');
  const q = readableTree(home);
  const env = { CLAUDE_CONFIG_DIR: claudeConfig, VECTROS_MEMORY_HOME: undefined, VECTROS_HOOK_CREDENTIALS: undefined,
    VECTROS_HOOKLOG_PATH: path.join(claudeConfig, 'hooks-test.log') };

  const dry = runCli(runtime, ['init', '--dry-run'], env);
  check('init --dry-run exits 0', dry.status === 0, `${dry.stdout}${dry.stderr}`.slice(0, 600));
  eq('--dry-run leaves the directory as it was', octal(modeOf(home)), '0755');
  eq('--dry-run leaves a data file as it was', octal(modeOf(q)), '0644');

  const r = runCli(runtime, ['init'], env);
  check('init exits 0', r.status === 0, `${r.stdout}${r.stderr}`.slice(0, 600));
  eq('the runtime directory is 0700', octal(modeOf(home)), '0700');
  eq('an old queue file is 0600', octal(modeOf(q)), '0600');
  eq('a deployed runtime file is owner-only', octal(modeOf(path.join(home, 'stop.mjs')) & 0o077), '00');
  const again = runCli(runtime, ['init'], env);
  check('a second init exits 0', again.status === 0, again.stderr);
  check('a second init has nothing left to restrict (re-deployed files are tightened as they are copied)',
    !/restricted \d+ file/.test(again.stdout || ''), again.stdout);
}

console.log('\n=== 7. with VECTROS_MEMORY_HOME, only this runtime\'s own entries are restricted, each one itself ===');
{
  const runtime = runtimeCopy();
  const claudeConfig = tmpRoot('claude-custom');
  const shared = tmpRoot('shared');
  const q = readableTree(shared);
  const readable = (p, data = 'x') => { fs.writeFileSync(p, data); fs.chmodSync(p, 0o644); return p; };
  const unrelated = readable(path.join(shared, 'team-notes.txt'), 'shared on purpose');
  fs.mkdirSync(path.join(shared, 'docs'), { mode: 0o755 });
  fs.chmodSync(path.join(shared, 'docs'), 0o755);
  const config = readable(path.join(shared, 'config.json'), '{}');
  const marker = readable(path.join(shared, 'last-swept'), '0');
  const rotated = readable(path.join(shared, 'hooks.log.2026-01-01T00-00-00-000Z'));
  const lookalike = readable(path.join(shared, 'hooks.logbook'));
  const credsDir = tmpRoot('creds-outside');
  const creds = readable(path.join(credsDir, 'credentials.json'), '{}\n');
  const logDir = tmpRoot('log-outside');
  const log = readable(path.join(logDir, 'hooks-test.log'));
  const logGen = readable(path.join(logDir, 'hooks-test.log.2026-01-01T00-00-00-000Z'));

  const r = runCli(runtime, ['init'], { CLAUDE_CONFIG_DIR: claudeConfig, VECTROS_MEMORY_HOME: shared,
    VECTROS_HOOK_CREDENTIALS: creds, VECTROS_HOOKLOG_PATH: log });
  check('init exits 0', r.status === 0, `${r.stdout}${r.stderr}`.slice(0, 600));
  eq("the runtime's queue directory is 0700", octal(modeOf(path.dirname(q))), '0700');
  eq('a file inside it is left as it was (the directory is what keeps others out)', octal(modeOf(q)), '0644');
  eq('config.json is 0600', octal(modeOf(config)), '0600');
  eq('a marker is 0600', octal(modeOf(marker)), '0600');
  eq('a rotated hooks.log generation is 0600', octal(modeOf(rotated)), '0600');
  eq('a file that only starts with the same letters is left as it was', octal(modeOf(lookalike)), '0644');
  eq('the named directory itself is left as it was', octal(modeOf(shared)), '0755');
  eq('a file the runtime did not write is left as it was', octal(modeOf(unrelated)), '0644');
  eq('a directory the runtime does not own is left as it was', octal(modeOf(path.join(shared, 'docs'))), '0755');
  eq('a credentials file outside the directory is 0600', octal(modeOf(creds)), '0600');
  eq('a VECTROS_HOOKLOG_PATH log is 0600', octal(modeOf(log)), '0600');
  eq("and so is that log's rotated generation", octal(modeOf(logGen)), '0600');
  check('init says it left the directory itself alone', /left .* itself as it is/.test(r.stdout || ''), r.stdout);
}

console.log('\n=== 7b. tightenTree: a symlinked root is followed, a single file works, a failure is reported ===');
{
  const real = tmpRoot('real-root');
  fs.chmodSync(real, 0o755);
  const inside = path.join(real, 'f');
  fs.writeFileSync(inside, 'x');
  fs.chmodSync(inside, 0o644);
  const link = path.join(tmpRoot('link-parent'), 'vectros-memory');
  fs.symlinkSync(real, link);
  eq('both entries behind a symlinked root are tightened', tightenTree(link).tightened, 2);
  eq('the real root is 0700', octal(modeOf(real)), '0700');
  eq('the file behind it is 0600', octal(modeOf(inside)), '0600');

  const single = path.join(tmpRoot('single'), 'credentials.json');
  fs.writeFileSync(single, '{}');
  fs.chmodSync(single, 0o644);
  eq('a single-file root is tightened', tightenTree(single).tightened, 1);
  eq('to 0600', octal(modeOf(single)), '0600');

  const underFile = path.join(single, 'cannot-exist');
  const r = tightenTree(underFile);
  eq('a root that cannot be resolved is reported, not ignored', r.failed.length, 1);
  check('with the reason', /ENOTDIR/.test(r.failed[0] || ''), r.failed);
  const e = tightenEntries([underFile]);
  eq('tightenEntries reports it the same way', e.failed.length, 1);
}

console.log('\n=== 7c. keepExistingMode writes THROUGH a symlinked file and keeps the link; a write that cannot land says so ===');
{
  const dir = tmpRoot('link-settings');
  const target = path.join(dir, 'real-settings.json');
  fs.writeFileSync(target, '{}');
  fs.chmodSync(target, 0o644);
  const link = path.join(dir, 'settings.json');
  fs.symlinkSync(target, link);
  check('the write lands', writeFileAtomic(link, '{"hooks":{}}', { keepExistingMode: true }));
  check('settings.json is still a symbolic link', fs.lstatSync(link).isSymbolicLink());
  eq('the file it points at has the new content', fs.readFileSync(target, 'utf8'), '{"hooks":{}}');
  eq('and keeps its mode', octal(modeOf(target)), '0644');

  const blocker = path.join(dir, 'a-file');
  fs.writeFileSync(blocker, 'x');
  eq('a target that cannot be stat\'ed or written returns false', writeFileAtomic(path.join(blocker, 'x.json'), '{}', { keepExistingMode: true }), false);
}

console.log('\n=== 8. set-token says so and exits non-zero when credentials.json cannot be written ===');
{
  const runtime = runtimeCopy();
  const home = path.join(tmpRoot('creds-fail'), 'vectros-memory');
  fs.mkdirSync(path.join(home, 'credentials.json'), { recursive: true }); // a directory: the rename onto it fails
  const r = runCli(runtime, ['set-token'], { VECTROS_MEMORY_HOME: home, VECTROS_HOOK_CREDENTIALS: undefined,
    VECTROS_HOOKLOG_PATH: path.join(home, 'hooks.log') }, 'sk-ant-oat01-modes-fail\n');
  check('set-token exits non-zero', r.status !== 0, `exit=${r.status}`);
  check('it says the token was not stored', /NOT stored/.test(r.stderr || ''), r.stderr);
  check('it does not claim the token was stored in the file', !/stored CLAUDE_CODE_OAUTH_TOKEN in .*credentials\.json/.test(r.stdout || ''), r.stdout);
}

done();
