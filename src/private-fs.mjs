/**
 * Owner-only file modes for everything this runtime writes.
 *
 * The runtime directory holds the plaintext `credentials.json` fallback (an Anthropic OAuth token or
 * API key, and the pinned keyring alias), the session queues and spools (excerpts of what the agent
 * said), and per-session state. None of it is for another account on the same machine. Node creates
 * files 0666 and directories 0777 before the umask, so under the common umask of 022 every one of
 * them was world-readable. So every file is created 0600 and every directory 0700, and `init`
 * tightens a tree an earlier version left readable.
 *
 * On Windows a mode is close to meaningless (only the read-only bit maps), so the tightening pass
 * does nothing there; the per-user profile directory is what protects these files on that platform.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;

/** `mkdir -p` with owner-only access on every directory it creates. An existing directory is left as it is. */
export function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/** Append to `file`, creating it owner-only if it does not exist yet. */
export function appendPrivate(file, data) {
  fs.appendFileSync(file, data, { mode: PRIVATE_FILE_MODE });
}

/** Write `file` (truncating), creating it owner-only if it does not exist yet. */
export function writePrivate(file, data) {
  fs.writeFileSync(file, data, { mode: PRIVATE_FILE_MODE });
}

/**
 * Remove group and other access from ONE regular file or directory, keeping the owner's own bits
 * (so a deployed native module stays loadable). Symbolic links and special files are left alone. The
 * chmod goes through a descriptor opened with O_NOFOLLOW and is applied only if that descriptor is
 * still the entry `lstat` saw, so an entry swapped for a link in between is never followed.
 */
function tightenOne(p, st, result) {
  if (!(st.isFile() || st.isDirectory())) return;
  const wanted = st.mode & 0o700;
  if ((st.mode & 0o777) === wanted) return;
  let fd;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const now = fs.fstatSync(fd);
    if (now.ino !== st.ino || now.dev !== st.dev) {
      result.failed.push(`${p} (it changed while being restricted)`);
      return;
    }
    fs.fchmodSync(fd, wanted);
    result.tightened++;
  } catch (e) {
    result.failed.push(`${p} (${e.code || e.message})`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** `lstat` that reports anything but a missing entry as a failure, and returns null when there is nothing to do. */
function lstatOrReport(p, result) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (e.code !== 'ENOENT') result.failed.push(`${p} (${e.code || e.message})`);
    return null;
  }
}

/**
 * Remove group and other access from `root` and everything under it (see `tightenOne`). `root` itself
 * may be a symbolic link (a relocated runtime directory) and is followed; below it, links are neither
 * followed nor changed, so a link inside the runtime directory cannot become a way to re-permission a
 * file outside it.
 *
 * Returns how many entries were tightened and which ones could not be, so the caller can report
 * both. A missing `root` is not an error: there is nothing to tighten yet.
 */
export function tightenTree(root) {
  const result = { tightened: 0, failed: [] };
  if (process.platform === 'win32') return result;
  const visit = (p) => {
    const st = lstatOrReport(p, result);
    if (!st || st.isSymbolicLink()) return;
    tightenOne(p, st, result);
    if (!st.isDirectory()) return;
    let names = [];
    try {
      names = fs.readdirSync(p);
    } catch (e) {
      result.failed.push(`${p} (${e.code || e.message})`);
    }
    for (const name of names) visit(path.join(p, name));
  };
  let start;
  try {
    start = fs.realpathSync(root);
  } catch (e) {
    if (e.code !== 'ENOENT') result.failed.push(`${root} (${e.code || e.message})`);
    return result;
  }
  visit(start);
  return result;
}

/**
 * Remove group and other access from each listed entry ITSELF, without descending into a directory:
 * for a directory a user may share, where restricting the directory is enough to protect what is in
 * it and nothing else inside it should change. A listed path that is a symbolic link is followed.
 */
export function tightenEntries(paths) {
  const result = { tightened: 0, failed: [] };
  if (process.platform === 'win32') return result;
  for (const p of paths) {
    let real;
    try {
      real = fs.realpathSync(p);
    } catch (e) {
      if (e.code !== 'ENOENT') result.failed.push(`${p} (${e.code || e.message})`);
      continue;
    }
    const st = lstatOrReport(real, result);
    if (st) tightenOne(real, st, result);
  }
  return result;
}

/**
 * `file` and the generations a rotation left beside it (`<file>.<stamp>`), for the entries this
 * runtime owns at a known name. Only names that begin with the file's own name and a dot count.
 */
export function withGenerations(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return [file];
  }
  return [file, ...names.filter((n) => n.startsWith(`${base}.`)).map((n) => path.join(dir, n))];
}
