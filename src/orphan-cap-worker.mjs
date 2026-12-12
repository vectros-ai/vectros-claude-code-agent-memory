#!/usr/bin/env node
/**
 * Orphan-cap worker (detached) — the WRITE half of the orphan-cap backstop. `orphan-cap.mjs` is
 * pure classify/plan; this is the only thing that actually settles a capped candidate, and it needs
 * network (a records write), which is why it is a detached child rather than inline in
 * `capture.mjs`'s Stop path — the same reason `capture-worker.mjs`/`recall-eval-worker.mjs` are.
 *
 * Spawned fire-and-forget by capture.mjs once its own cheap, local, synchronous check (no network)
 * finds real breaching work AND the debounce/off-switch both allow it. Re-derives its OWN plan on
 * a fresh `collectOrphanCandidates()`/`planOrphanCap()` immediately before acting rather than
 * trusting whatever the parent saw — the gap between "cheap check" and "worker actually runs"
 * spans a process spawn, and another session may have settled the candidate in between. Same
 * reasoning as `reap.mjs`'s re-check immediately before unlinking.
 *
 * ⚠ THE RE-CHECK MUST NOT STOP AT THE PLAN:
 * `planOrphanCap`'s "pending" list is derived from the LOCAL FILE, which can lag the RECORD —
 * `dispose.mjs`'s own file backup is documented best-effort and can fail, and even when it
 * succeeds the record write always lands first. So a human genuinely disposing a candidate for
 * real (`stored`/`documented`) in the window between this worker's plan and its apply loop is
 * invisible to the plan, and `settleByExternalId`/`patch()` is an UNCONDITIONAL merge-PATCH with
 * no compare-and-swap — the auto-ignore would silently overwrite the correct verdict with no
 * conflict signal. So immediately before acting on a queue, re-fetch that queue's CURRENT
 * pending set from records (fresh `bySession`, not the file) and only settle a candidate that is
 * STILL `pending` there. Anything a human (or a concurrent run) already resolved is skipped, not
 * overwritten.
 *
 * THE OFF SWITCH IS CHECKED HERE TOO, NOT ONLY BY THE SPAWNING PARENT — same discipline
 * `reap.mjs`'s own header states for its kill switch ("checked before `force`, deliberately...
 * anything else makes the switch advisory"). `capture.mjs` already refuses to spawn this worker
 * while disabled, but an operator can run `node orphan-cap-worker.mjs` directly, and the one
 * component here that writes an unattended disposition must honour the switch on EVERY path that
 * reaches it, not just the common one.
 *
 * A LOCK IS CLAIMED HERE TOO, FOR THE SAME REASON — two
 * near-simultaneous Stop events from two live sessions could both read `orphanCapDue()` as true
 * before either restamps the debounce marker, and both spawn a worker). Rather than thread lock
 * ownership across a process spawn (the worker would have to trust a fact only the parent
 * observed), this worker claims its OWN machine-wide lock — `lock.mjs`'s same atomic `wx`-create
 * primitive `capture.mjs` uses per-session, keyed on a fixed, non-session string here since this
 * worker acts on the WHOLE corpus, not one session's queue. A second worker that loses the race
 * exits immediately, settling nothing — never a duplicate concurrent settle pass.
 *
 * DRY RUN IS THE DEFAULT — same reasoning as `reap.mjs`'s CLI ("an operator running this by hand
 * is inspecting; the one irreversible-ish action in this tree should not be what happens when you
 * type its name to see what it does"). `capture.mjs` passes `--apply` explicitly when it spawns
 * this for real; every other invocation (an operator checking live impact) reports the plan and
 * writes nothing. THE LOCK IS STILL CLAIMED ON A DRY RUN — cheap, and it means two concurrent dry
 * runs report a consistent plan rather than racing each other's reads (low stakes, but free).
 *
 * argv: [triggeringSessionId] [--apply] — sessionId is for hlog attribution only, this worker acts
 * on the WHOLE corpus of breaching queues, not one session's.
 */
import { hlog } from './hooklog.mjs';
import { append as appendQueue, read as readQueue } from './queue.mjs';
import { isHeld, claim, release } from './lock.mjs';
import { lockFor } from './paths.mjs';
import { settleByExternalId, bySession } from './candidates.mjs';
import { collectOrphanCandidates, planOrphanCap, markOrphanCapChecked, orphanCapDisabled } from './orphan-cap.mjs';
import { ORPHAN_CAP_DAYS, ORPHAN_CAP_MAX_PER_RUN } from './config.mjs';

const REF = `auto:orphan-cap-${ORPHAN_CAP_DAYS}d`;
// The reason a candidate reads in `--list` states ITS OWN offer days (`offeredDays`, the count the cap
// collected it on), not its queue's: a candidate that landed late was offered on fewer days than its
// siblings. `why` (the queue's verdict) stands in only for an entry that carries no count of its own.
const whyFor = (q, c) => (Number.isInteger(c.offeredDays)
  ? `offered on ${c.offeredDays} distinct days (>= ${ORPHAN_CAP_DAYS})`
  : q.why);
const reasonFor = (why) => `${why} — auto-ignored by the orphan-cap backstop; `
  + '`dispose.mjs <sessionId> --reopen <cN>` undoes this if it was wrong.';

/**
 * THE RECORD, NOT THE FILE, DECIDES WHO IS STILL PENDING AT ACT TIME. One `bySession` per
 * breaching queue (not per candidate; `run` bounds how many queues one run reads), returning a Map of externalId -> the record's CURRENT disposition/supersededBy. `null`
 * means unreachable this run — every candidate in the queue is treated as `failed` (retried next
 * debounced run), never as "still pending" by default: silence must never read as permission.
 *
 * A MAP, NOT A SET OF "STILL PENDING" IDS — a candidate absent from the map (no record at all: it
 * was proposed before candidates were written to records, so closing it needs a one-time migration
 * outside this worker's own reach) and a candidate PRESENT but already settled by someone else are
 * different facts and must be counted differently (`missing` vs `alreadySettled` below);
 * collapsing them to one boolean loses a diagnostic — both are safe (neither ever
 * gets overwritten), but only one of them means "this candidate needs that one-time migration".
 */
async function currentlyPending(sid) {
  const rows = await bySession(sid);
  if (rows === null) return null;
  return new Map(rows.map((r) => [r.externalId, r]));
}

/**
 * BACK UP THE SETTLEMENT TO THE LOCAL FILE — same shape as `dispose.mjs`'s own `backupToFile`
 * (record-first, file best-effort, never blocking): the record write is what determines success,
 * and this is what makes the local file agree with it afterward. Resolves the file's OWN
 * positional id by matching `externalId`, exactly like `dispose.mjs` does, so `report.mjs
 * --compare`'s existing fold sees the same shape it already expects from a human disposal.
 */
function backupToFile(sid, externalId, why) {
  const q = readQueue(sid);
  if (q.state !== 'ok') { hlog('orphan-cap', `${sid}: local queue unreadable — the record IS settled, no local backup written`); return; }
  let fileId = null;
  for (const [id, c] of q.all) { if (c.externalId === externalId) { fileId = id; break; } }
  if (!fileId) { hlog('orphan-cap', `${sid}: no local queue entry for externalId ${externalId} — record settled, nothing to back up`); return; }
  if (!appendQueue(sid, { op: 'dispose', id: fileId, disposition: 'ignored', ref: REF, resolved: reasonFor(why) })) {
    hlog('orphan-cap', `${sid} ${fileId}: local backup append FAILED — the record IS settled; only the local audit copy is missing`);
  }
}

// A FIXED, machine-wide lock key — deliberately not a session id, since this worker settles the
// WHOLE corpus, not one session's queue. `lockFor` just slugs whatever string it is given; a
// plain descriptive word can never collide with a real (UUID-shaped) session id.
const LOCK = lockFor('orphan-cap-worker');

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const triggeringSid = args.find((a) => a !== '--apply') || null;
  const off = orphanCapDisabled();
  if (off) { hlog('orphan-cap', `worker skip: disabled (${off}) — nothing settled`, triggeringSid); return; }

  // TWO-STEP, same as capture.mjs's own per-session lock: `isHeld` first (clears a STALE lock as
  // a side effect — a crashed prior worker must not wedge this forever), THEN the atomic `wx`
  // claim. Losing the race means another worker is genuinely running right now; exit quietly,
  // settling nothing — the next debounced tick tries again.
  if (isHeld(LOCK, 'orphan-cap', { tag: 'orphan-cap' })) {
    hlog('orphan-cap', 'worker skip: another instance is already running', triggeringSid);
    return;
  }
  const { proceed, owned } = claim(LOCK, 'orphan-cap', { tag: 'orphan-cap' });
  if (!proceed) { hlog('orphan-cap', 'worker skip: lost the lock race to a concurrent run', triggeringSid); return; }
  try {
    await run(apply, triggeringSid);
  } finally {
    release(LOCK, owned, 'orphan-cap', { tag: 'orphan-cap' });
  }
}

/** The actual body, unchanged in shape from before the lock was added — split out so the lock's
 * try/finally in `main()` wraps it cleanly rather than indenting the whole function one level. */
async function run(apply, triggeringSid) {
  const queues = collectOrphanCandidates();
  const plan = planOrphanCap({ queues });
  if (!plan.breach.length) {
    hlog('orphan-cap', `nothing to settle (scanned ${plan.stats.scanned}, ${plan.stats.breaching} breaching but already cleared since the parent's check)`, triggeringSid);
    markOrphanCapChecked();
    return;
  }
  if (!apply) {
    // DRY RUN: report the plan, write nothing, do NOT stamp the debounce marker (a real spawn from
    // capture.mjs always passes --apply, so an un-stamped marker after a dry run costs nothing —
    // the next real spawn still finds the same breach and acts on it).
    hlog('orphan-cap', `DRY RUN — would auto-ignore ${plan.stats.candidatesToSettle} candidate(s) `
      + `across ${plan.breach.length} queue(s); re-run with --apply to actually settle`, triggeringSid);
    // "Up to": the apply run reads each candidate's record and skips one with none, or one already settled.
    console.log(`DRY RUN — would auto-ignore up to ${plan.stats.candidatesToSettle} candidate(s) across ${plan.breach.length} queue(s):`);
    for (const q of plan.breach) console.log(`  ${q.sid}: ${q.why}`);
    if (plan.deferred.length) console.log(`  ${plan.stats.candidatesDeferred} candidate(s) across ${plan.deferred.length} queue(s) deferred past the per-run cap`);
    console.log('\nre-run with --apply to actually settle.');
    return;
  }

  /**
   * THE PER-RUN CAP COUNTS WRITES, NOT CANDIDATES TRIED. `plan.breach` is cut to the cap assuming every
   * candidate in it can be settled. One that turns out to have no record (`missing`) writes nothing,
   * and the plan takes candidates in the same order every run, so a run that spent its budget on
   * missing ones would spend it on the same ones next run, and the settleable candidates behind them
   * would never be reached. So the worker walks the breaching candidates in plan order and stops
   * when it has made `ORPHAN_CAP_MAX_PER_RUN` writes: the blast-radius rail still bounds what one run
   * can write. `collectOrphanCandidates` already drops the candidates the spool says have no record;
   * this covers the ones it cannot see.
   *
   * READS ARE BOUNDED TOO. One `bySession` per queue read, at most `ORPHAN_CAP_MAX_PER_RUN` queues a
   * run, and the run stops at the first unreachable read: a store that is down for one queue is down
   * for the next, and N sequential failures would only delay the same retry.
   */
  const max = ORPHAN_CAP_MAX_PER_RUN;
  const all = planOrphanCap({ queues, opts: { maxPerRun: Number.POSITIVE_INFINITY } }).breach;
  let settled = 0;
  let missing = 0;
  let failed = 0;
  let alreadySettled = 0;
  let deferred = 0;
  let touched = 0;
  let unreachable = false;
  for (const q of all) {
    if (settled >= max || touched >= max || unreachable) { deferred += q.pending.length; continue; }
    touched++;
    const fresh = await currentlyPending(q.sid);
    if (fresh === null) { failed += q.pending.length; unreachable = true; continue; } // unreachable — retried next debounced run
    for (const [i, c] of q.pending.entries()) {
      if (settled >= max) { deferred += q.pending.length - i; break; }
      if (!c.externalId) { missing++; continue; } // predates dual-write — needs a one-time migration, outside this worker's reach
      const rec = fresh.get(c.externalId);
      if (!rec) { missing++; continue; } // no record at all for this externalId — same pre-dual-write population, not this worker's
      if (rec.disposition !== 'pending' || rec.supersededBy) { alreadySettled++; continue; } // a human (or a concurrent run) already resolved this — never overwrite
      const r = await settleByExternalId(c.externalId, 'ignored', { ref: REF, resolved: reasonFor(whyFor(q, c)) });
      if (r === null) { failed++; continue; } // unreachable — retried next debounced run, nothing lost
      if (r.missing) { missing++; continue; } // no matching record for this externalId — nothing to settle
      backupToFile(q.sid, c.externalId, whyFor(q, c));
      settled++;
    }
  }
  hlog('orphan-cap', `${settled} candidate(s) auto-ignored, ${touched} queue(s) read${unreachable ? ' (stopped at the first unreachable read)' : ''} `
    + `(${missing} missing/no-record, ${failed} unreachable, ${alreadySettled} already resolved by someone else — retried/skipped, never overwritten), `
    + `${deferred} deferred past the per-run cap`, triggeringSid);
  // Stamped on completion (not on spawn, unlike capture.mjs's markSwept pattern) — this worker,
  // unlike the distiller, does the network work itself rather than farming it out further, so
  // there is no asymmetric-cost argument for marking early; a crash before this line simply means
  // the next debounce window retries the same, still-accurate plan.
  markOrphanCapChecked();
}

main().catch((e) => {
  try { hlog('orphan-cap', `worker CRASHED (${e?.code || e?.name || 'error'}) — this run settled nothing new: ${e?.message || e}`); }
  catch { /* silence-ok: same as capture-worker.mjs's own crash guard — the log IS the last resort. */ }
});
