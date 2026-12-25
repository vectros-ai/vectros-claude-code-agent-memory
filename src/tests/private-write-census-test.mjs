#!/usr/bin/env node
/**
 * THE OWNER-ONLY WRITE CENSUS — no runtime module creates a file or directory with Node's default mode.
 *
 * Every file this runtime writes is meant to be 0600 and every directory 0700 (see private-fs.mjs). A
 * rule like that comes undone the first time someone adds a marker file with a plain
 * `fs.writeFileSync`, and no other test would notice, because the file still works. So this file
 * reads the runtime sources and fails on any write or create call that neither passes a `mode` nor
 * carries a `private-fs-ok: <reason>` marker on the same line.
 *
 * `private-fs.mjs` itself is exempt: it is where the modes are applied.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, eq, done } from './assert.mjs';

const SRC = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WRITE_CALL = /\bfs\.(?:promises\.)?(writeFileSync|appendFileSync|mkdirSync|copyFileSync|cpSync|createWriteStream|openSync|writeFile|appendFile|mkdir|copyFile|cp|open)\(/;
const OWNER_ONLY_MODE = /\b(PRIVATE_FILE_MODE|PRIVATE_DIR_MODE)\b|\b0o600\b|\b0o700\b/;
// A write API reached any other way than `fs.<name>(` would slip past WRITE_CALL, so those are refused outright.
const OTHER_ROUTE = [
  /from\s+['"](node:)?fs\/promises['"]/,
  /import\s*\{[^}]*\b(writeFile|appendFile|mkdir|copyFile|cp|open|createWriteStream)(Sync)?\b[^}]*\}\s*from\s+['"](node:)?fs['"]/,
  /\{[^}]*\b(writeFile|appendFile|mkdir|copyFile|cp|createWriteStream)(Sync)?\b[^}]*\}\s*=\s*fs\b/,
];

/** The offending lines of one source text. Comment lines are skipped: prose about a call is not a call. */
function offenders(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    const code = line.trim();
    if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
    if (OTHER_ROUTE.some((re) => re.test(line))) { out.push(`${i + 1}: ${code}`); return; }
    if (!WRITE_CALL.test(line)) return;
    if (OWNER_ONLY_MODE.test(line) || /private-fs-ok:\s*\S/.test(line)) return;
    if (/fs\.openSync\(.*,\s*'r'\s*\);?\s*$/.test(line)) return; // a read
    out.push(`${i + 1}: ${code}`);
  });
  return out;
}

// RED-PROOF first: the scanner must see the shapes it exists to catch, or a clean result means nothing.
eq('a plain writeFileSync is caught', offenders("  fs.writeFileSync(file, data);").length, 1);
eq('a plain appendFileSync is caught', offenders("  fs.appendFileSync(file, line);").length, 1);
eq('a plain recursive mkdirSync is caught', offenders("  fs.mkdirSync(dir, { recursive: true });").length, 1);
eq('a copy is caught', offenders("  fs.copyFileSync(a, b);").length, 1);
eq('a write passing an owner-only mode is allowed', offenders("  fs.writeFileSync(f, d, { mode: 0o600 });").length, 0);
eq('a write passing PRIVATE_FILE_MODE is allowed', offenders("  fs.writeFileSync(f, d, { mode: PRIVATE_FILE_MODE });").length, 0);
eq('a write passing some other mode is caught', offenders("  fs.writeFileSync(f, d, { mode: 0o644 });").length, 1);
eq('a write passing a mode variable is caught', offenders("  fs.writeFileSync(f, d, { mode });").length, 1);
eq('fs.promises.writeFile is caught', offenders("  await fs.promises.writeFile(f, d);").length, 1);
eq('an import from node:fs/promises is caught', offenders("import { writeFile } from 'node:fs/promises';").length, 1);
eq('a destructured write import is caught', offenders("import { writeFileSync, readFileSync } from 'node:fs';").length, 1);
eq('a destructured write binding is caught', offenders("const { appendFileSync } = fs;").length, 1);
eq('a read-only destructured import is allowed', offenders("import { readFileSync } from 'node:fs';").length, 0);
eq('a marker with a reason is allowed', offenders("  fs.copyFileSync(a, b); // private-fs-ok: tightened next").length, 0);
eq('a marker with no reason is not', offenders("  fs.copyFileSync(a, b); // private-fs-ok:").length, 1);
eq('a read-only open is allowed', offenders("  const fd = fs.openSync(path.join(dir, f), 'r');").length, 0);
eq('an open for writing is caught', offenders("  const fd = fs.openSync(path.join(dir, f), 'w');").length, 1);
eq('a comment naming a call is not a call', offenders(" * truncate-then-write via `fs.writeFileSync(p, d)`").length, 0);

const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.mjs') && f !== 'private-fs.mjs');
check('the census read the runtime sources', files.length > 20, files.length);
for (const f of files) {
  const found = offenders(fs.readFileSync(path.join(SRC, f), 'utf8'));
  check(`${f} creates nothing with a default mode`, found.length === 0,
    `${found.join('\n')}\n→ use mkdirPrivate / writePrivate / appendPrivate (private-fs.mjs), pass a mode, or mark the line `
    + "'// private-fs-ok: <why>'");
}

done();
