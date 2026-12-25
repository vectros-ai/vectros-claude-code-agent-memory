/**
 * The candidate WRITE-AHEAD SPOOL — what keeps an outage from costing a lesson.
 *
 * A distilled candidate is expensive: it is the product of a billed inference pass over a
 * transcript that will not be re-read (the watermark has moved). If the record write fails, the
 * claim is simply gone. So the proposal is written HERE first, locally and synchronously, and
 * promoted to a record afterwards. The store becomes the corpus; this file is the durability.
 *
 * THE READ PATH DOES NOT COME HERE, and that is the decision that makes this tractable.
 *
 * A spool that were also a read fallback would force every consumer to merge two sources forever —
 * the local fold the record move exists to delete, kept alive in six places and drifting from the
 * store in each. So reads go to records, full stop. The cost is precisely this: during an outage a
 * newly proposed candidate is not NUDGED about until sync succeeds. It is durable the whole time.
 * Nothing is lost; a notification is late. That trade is deliberate and is the
 * reason the file stays this small.
 *
 * APPEND-ONLY, folded — the same shape (and the same reasoning) as the queue it replaces. Two
 * writers, one file, no locking, because there is no read-modify-write: state is a FOLD over
 * events, so a concurrent append cannot lose an earlier one.
 *
 *   { op:'write',  at, externalId, sessionId, candidate }  — a proposal that OWES a record write
 *   { op:'synced', at, externalId }                        — it landed; stop retrying
 *   { op:'failed', at, externalId, why }                    — one attempt failed (retry budget)
 *
 * `dispose.mjs` DELIBERATELY DOES NOT USE THIS. Settling is interactive and synchronous: an agent
 * is standing there, and a failed verdict must fail in its face. A disposition that "will sync
 * later" is worse than one that visibly did not land — the agent moves on believing the candidate
 * is settled, and nothing ever tells it otherwise.
 */
import fs from 'node:fs';
import { hlog } from './hooklog.mjs';
import path from 'node:path';
import { spoolDir, spoolFor, spoolOffFile, slug } from './paths.mjs';
import { excludedSessionCheck } from './exclusion.mjs';
import { SPOOL_MAX_ATTEMPTS, SPOOL_FLUSH_MAX_PER_RUN, SPOOL_DRAIN_MAX_SESSIONS } from './config.mjs';
import { propose, paused, overLimited, markOverLimit, supersedeByExternalId, CHARGEABLE } from './candidates.mjs';
import { appendPrivate, mkdirPrivate } from './private-fs.mjs';

export const spoolPath = spoolFor;

/** Append one event. Never throws — a hook must not break a turn. Returns false on a lost write. */
export function append(sessionId, ev) {
  try {
    mkdirPrivate(spoolDir());
    appendPrivate(spoolPath(sessionId), JSON.stringify({ at: new Date().toISOString(), ...ev }) + '\n');
    return true;
  } catch (e) {
    // NOT silence-ok, and this is the one place in the loop where it truly is not. A dropped spool
    // append is a candidate that never existed anywhere — no record, no local trace, no receipt.
    // Every other append failure in this tree costs a retry or a duplicate; this one costs the
    // claim itself, so it says so where someone will see it.
    hlog('spool', `APPEND FAILED (${e?.code || e?.message}) — the proposal is NOT durable and will be lost`, sessionId);
    return false;
  }
}

/**
 * Record a proposal that owes a record write. Call BEFORE attempting the write, always — that
 * ordering is the entire guarantee, and reversing it (write, then spool on failure) loses
 * everything that crashes in between.
 *
 * `externalId` is minted by the caller before the first attempt so a retry UPSERTS rather than
 * duplicating; it is the idempotency key and the reason a retry after an ambiguous timeout is safe.
 */
export function spool(sessionId, externalId, candidate) {
  return append(sessionId, { op: 'write', externalId, sessionId, candidate });
}

/**
 * Record that `targetExternalId` was CORRECTED by `byExternalId` — the reverse half of a revise.
 *
 * Spooled rather than written inline for the same reason the proposal is: it must survive the
 * provisioning gap and every outage, or the corpus ends up holding corrections whose targets were
 * never retired. It rides the same fold, the same retry budget and the same receipt.
 *
 * Its own synthetic key (`sup:<target>`) so it is tracked and retried independently of the write
 * that triggered it — and so re-applying it is idempotent, which a PATCH of a fixed field already
 * is.
 */
export function spoolSupersede(sessionId, targetExternalId, byExternalId) {
  return append(sessionId, {
    op: 'write', externalId: `sup:${targetExternalId}`, sessionId,
    supersede: { target: targetExternalId, by: byExternalId },
  });
}

/**
 * Fold the log into what is still owed.
 *
 *   owed        — proposals with no `synced`/`quarantined`, under the attempt budget, oldest first
 *   parked      — over budget: still on disk, never retried again, counted so the loss is MEASURED
 *   synced      — how many landed (for the receipt)
 *   quarantined — how many were settled by the redaction gate WITHOUT ever reaching the network —
 *                 see `markQuarantined`'s header for why this is its own terminal bucket and not
 *                 folded into `parked` (a parked entry is a real, measured LOSS; a quarantined one
 *                 is a deliberate refusal, working as designed, and conflating the two would make
 *                 report.mjs's "parked = a real loss" framing wrong the moment this gate shipped)
 *
 * A malformed line is skipped, not fatal: one bad append must not strand a session's whole spool.
 */
export function read(sessionId, dir) {
  let lines = [];
  try {
    /**
     * `dir` OVERRIDES the default location, so the reaper's injected `spoolD` seam actually works.
     *
     * Without it `read` always resolved against the global `spoolDir()`, so a reaper pointed at any
     * other directory re-checked the WRONG files: every spool looked absent, the safety recheck saw
     * `state:'fresh'`, and every spool delete aborted. Production was unaffected — the two paths
     * coincide there — but the seam added for testability was fiction, which is exactly why
     * the collect -> plan -> apply wiring for spools ended up with no coverage at all.
     */
    const p = dir ? path.join(dir, `${slug(sessionId)}.jsonl`) : spoolPath(sessionId);
    lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
  } catch (e) {
    if (e.code === 'ENOENT') return { owed: [], parked: [], quarantined: [], synced: 0, events: 0, state: 'fresh' };
    /**
     * Fail CLOSED, exactly as the queue's reader does. Reporting "nothing owed" for a spool we
     * could not read would let a caller conclude everything is synced — and the natural next step
     * after that conclusion is to stop asking, which strands real proposals silently.
     */
    hlog('spool', `READ FAILED (${e.code}) — cannot tell what is owed; skipping this flush`, sessionId);
    return { owed: [], parked: [], quarantined: [], synced: 0, events: 0, state: 'corrupt' };
  }

  const writes = new Map();
  const synced = new Set();
  const quarantinedIds = new Map(); // externalId -> why
  const attempts = new Map();
  let events = 0;
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); }
    catch {
      /**
       * NOT silence-ok, unlike the comment this replaces claimed. A crash mid-`appendFileSync`
       * leaves a line with no trailing newline; the NEXT event concatenates onto it and BOTH are
       * lost here, not one (pinned by spool-test.mjs's newline-less-tear case). Every other
       * failure branch in this file is loud about what it could not read (the ENOENT/corrupt path
       * above); this one wasn't, on a struct whose bodies are explicitly uncapped — a crash
       * mid-large-append is not a negligible edge case. One line per tear, not per event, so a
       * torn spool costs a log line, not a log flood.
       */
      hlog('spool', 'a torn line was skipped (unparseable) — the event on it, and the one appended '
        + 'directly after it with no newline between them, are both lost', sessionId);
      continue;
    }
    events++;
    if (e.op === 'write' && e.externalId) writes.set(e.externalId, e);
    else if (e.op === 'synced' && e.externalId) synced.add(e.externalId);
    else if (e.op === 'quarantined' && e.externalId) quarantinedIds.set(e.externalId, e.why || 'unknown');
    else if (e.op === 'failed' && e.externalId) attempts.set(e.externalId, (attempts.get(e.externalId) || 0) + 1);
  }

  const owed = [];
  const parked = [];
  for (const [externalId, ev] of writes) {
    if (synced.has(externalId) || quarantinedIds.has(externalId)) continue;
    const n = attempts.get(externalId) || 0;
    (n >= SPOOL_MAX_ATTEMPTS ? parked : owed).push({ ...ev, attempts: n });
  }
  const quarantined = [...quarantinedIds].map(([externalId, why]) => ({ externalId, why }));
  return { owed, parked, quarantined, synced: synced.size, syncedIds: synced, events, state: 'ok' };
}

/**
 * The candidates of one session whose write has ended without a record and never will get one: PARKED
 * (the store refused it until the retry budget ran out) or QUARANTINED (the redaction gate refused to
 * send it). `owed` is the same fact, not yet final: the write may still land.
 *
 * WHY THIS EXISTS. Settling a candidate is a records write, addressed by its record. A candidate with
 * no record therefore cannot be settled by anyone: `dispose.mjs --list` does not show it, and the
 * orphan cap finds nothing to write. Counted as pending, such a candidate kept an orphaned queue on
 * offer to every session forever, and spent the orphan cap's per-run budget on candidates it could
 * never settle, so the settleable ones queued behind them were never reached. The orphan nudge and
 * the orphan cap filter these out when they read a queue (sweep.mjs `orphanedPending`, orphan-cap.mjs
 * `collectOrphanCandidates`).
 *
 * FILTERED AT READ TIME, NOT SETTLED. Nothing is written to the queue, so this is undone by whatever
 * changes the spool: a candidate quarantined and later synced has a record, and is counted again. The
 * cost is that the queue file still holds a pending candidate, so `reap.mjs` keeps it (a queue with
 * pending candidates is never pruned), and keeps THIS spool with it, because the spool is the only
 * thing that says those candidates have no record (reap.mjs `classifySpool`). That is accepted: both
 * files are small, the loss stays visible in `report.mjs`'s PARKED and quarantined counts, and a local
 * settle event would claim a disposition nobody made.
 *
 * Returns `{ unrecordable, owed }`, two Sets of externalIds. An unreadable spool returns both empty:
 * filtering nothing keeps a candidate on offer, which is the safe direction.
 */
export function noRecordIds(sessionId, dir) {
  return noRecordFrom(read(sessionId, dir));
}

/** The same answer from a spool already read with `read()` (reap.mjs has one in hand). */
export function noRecordFrom(s) {
  if (!s || s.state !== 'ok') return { unrecordable: new Set(), owed: new Set() };
  const unrecordable = new Set(s.parked.map((e) => e.externalId));
  for (const q of s.quarantined) if (!s.syncedIds.has(q.externalId)) unrecordable.add(q.externalId);
  return { unrecordable, owed: new Set(s.owed.map((e) => e.externalId)) };
}

export const markSynced = (sessionId, externalId) => append(sessionId, { op: 'synced', externalId });
export const markFailed = (sessionId, externalId, why) => append(sessionId, { op: 'failed', externalId, why });
/**
 * Settle a proposal the redaction gate refused to transmit — TERMINAL on the first call, never
 * retried, unlike `markFailed` (which counts toward a retry budget that eventually parks).
 *
 * WHY THIS IS NOT JUST `markFailed` WITH A DIFFERENT STRING. The gate's classifier is a SAMPLED
 * model call, not a deterministic check — asking it again on a later flush is not "retrying the
 * same bytes", it is drawing again from a distribution. Routing a quarantine through the ordinary
 * chargeable-then-parked path would let a flagged candidate be re-classified on every retry up to
 * `SPOOL_MAX_ATTEMPTS` times, and any ONE lucky "clean" draw among those attempts ships it — turning
 * a fail-closed verdict into "sent if any of N independent guesses says it's fine". Settling it here,
 * immediately, on the first (and only) attempt is what makes the gate's verdict actually final.
 */
export const markQuarantined = (sessionId, externalId, why) => append(sessionId, { op: 'quarantined', externalId, why });

/**
 * Attempt every owed write, oldest first, up to the per-run cap.
 *
 * Returns a RECEIPT rather than a boolean: `{ attempted, synced, failed, parked, skipped }`. A
 * flush that quietly does nothing is indistinguishable from one that had nothing to do, and those
 * are very different states — the first means the corpus is diverging.
 *
 * SUCCESS IS MARKED, FAILURE IS COUNTED, NEITHER IS DELETED. The spool only ever grows within a
 * session; the reaper retires the file with the rest of that session's state once it is done. That
 * is deliberate — a spool that deleted its own lines would lose the audit trail of what failed,
 * which is the only evidence a permanently-failing proposal leaves.
 */
/** Is promotion switched off here? A file, so a fresh hook process sees it without a restart. */
export function spoolDisabled() {
  if (process.env.VECTROS_MEM_SPOOL_OFF === '1') return 'VECTROS_MEM_SPOOL_OFF';
  try { return fs.existsSync(spoolOffFile()) ? 'SPOOL_OFF file' : false; }
  catch { /* silence-ok: an unreadable home cannot be read as "switched off" — failing open here matches every other gate in this tree, and the flush's own receipts still report what it did. */ return false; }
}

export async function flush(sessionId, opts = {}) {
  /**
   * THE KILL-SWITCH COMES FIRST — before the pause latch, before the read. Spooling continues
   * (proposals stay durable); only PROMOTION stops. That is the useful shape for an off-switch on
   * a write path: turning it off must not start losing the thing the write path was protecting.
   */
  const off = spoolDisabled();
  if (off) return { attempted: 0, synced: 0, failed: 0, quarantined: 0, parked: 0, skipped: `off:${off}` };
  /**
   * A MISSING SCHEMA MUST NOT SPEND THE RETRY BUDGET — and this was a real bug, caught by probing
   * the exact sequence the deploy gate creates.
   *
   * The budget exists to stop retrying a write that CANNOT land: a malformed body fails
   * identically forever, so five attempts prove it. But "the type is not provisioned in this
   * context" is a property of the ENVIRONMENT, not of any entry — it applies to every proposal
   * equally, and it is fixed by provisioning, not by giving up.
   *
   * Measured before the fix: with the schema absent, every spooled proposal was `failed` on each
   * Stop and PARKED after the budget — so provisioning the schema later would NOT have recovered
   * them. Precisely the candidates made during the gap window, the window this project deliberately
   * creates by shipping hook code before the prod context is updated, would have been lost.
   *
   * So: skip entirely. Attempt nothing, count nothing. The gap latch carries its own TTL and
   * self-heals, and everything spooled meanwhile is still owed when it does.
   */
  if (paused()) {
    const s0 = read(sessionId);
    return { attempted: 0, synced: 0, failed: 0, quarantined: 0, parked: s0.parked.length, skipped: 'schema-absent' };
  }
  // The over-limit latch: the store answered 402 within SPOOL_OVER_LIMIT_RECHECK_MS. Skipped for the
  // same reason as the schema gap, and before the redaction gate, because every attempt would pay a
  // classifier call for a write the account cannot make. Everything stays owed. → candidates.mjs § overLimited.
  if (overLimited()) {
    const s0 = read(sessionId);
    return { attempted: 0, synced: 0, failed: 0, quarantined: 0, parked: s0.parked.length, skipped: 'over-limit' };
  }
  const s = read(sessionId);
  if (s.state === 'corrupt') return { attempted: 0, synced: 0, failed: 0, quarantined: 0, parked: s.parked.length, skipped: 'corrupt' };
  if (!s.owed.length) return { attempted: 0, synced: 0, failed: 0, quarantined: 0, parked: s.parked.length, skipped: null };

  const batch = s.owed.slice(0, SPOOL_FLUSH_MAX_PER_RUN);
  // Correctors already settled as quarantined — from a PRIOR run (`s.quarantined`) or from THIS one
  // (added to as the loop below settles each item) — so a supersede entry whose corrector never
  // reached the store can be recognised whichever run actually quarantined it.
  const quarantinedIds = new Set(s.quarantined.map((e) => e.externalId));
  let synced = 0;
  let failed = 0;
  let quarantined = 0;
  let conflicted = 0;
  let halted = null;
  for (const item of batch) {
    /**
     * A CORRECTION THAT WAS ITSELF QUARANTINED MUST NOT RETIRE THE CLAIM IT WAS CORRECTING.
     *
     * `spoolSupersede` is spooled unconditionally whenever a capture carries `revises` — before
     * anything is known about whether the corrector's OWN write will ever land. If the corrector
     * (`item.supersede.by`) ends up quarantined instead of synced, applying the supersede anyway
     * would mark the ORIGINAL claim `supersededBy` a correction that never reached the store: the
     * original drops out of `pending()` (superseded candidates are filtered there), the correction
     * doesn't exist anywhere reviewable, and nothing a reviewer reads shows either one. Settle this
     * supersede entry as quarantined too — the correction was refused for a real reason, so there is
     * nothing left to apply, and retrying is exactly as pointless as retrying the quarantine itself.
     */
    if (item.supersede && quarantinedIds.has(item.supersede.by)) {
      if (!markQuarantined(sessionId, item.externalId, 'corrector-quarantined')) {
        hlog('spool', `${item.externalId} (a supersede) has a quarantined corrector but its own `
          + 'marker did not append — it stays owed and will be re-attempted', sessionId);
      } else {
        quarantined++;
      }
      continue;
    }
    /**
     * ONLY AN ENTRY-SPECIFIC REFUSAL SPENDS THE BUDGET — and getting this wrong cost the deploy
     * gate's entire guarantee.
     *
     * The old code charged every `null`, and `paused()` was checked only ONCE at flush entry. So
     * the first flush after each TTL expiry went: item 1 hits the 400, sets the latch, and returns
     * null; items 2..N then get null FROM THE LATCH ITSELF and were charged too. MEASURED on a
     * 4-entry spool with the type unprovisioned: 4 attempts charged per TTL window, all 4 PARKED
     * after the 5th — five hours against a deploy gate that is open for DAYS. Every proposal made
     * before provisioning would have been lost, by the mechanism written to prevent exactly that.
     *
     * So: classify, and charge only `rejected` — the store looked at THIS body and refused it, and
     * the same bytes will be refused forever. An environment failure (no key, auth, over-limit,
     * rate-limited, schema absent, unreachable) applies identically to every remaining entry, so
     * there is nothing to learn by trying them: HALT the batch and leave everything owed. The next Stop retries for
     * free. `rate-limited` (429) joined this list after it was found falling through to
     * `rejected` — the same bytes succeed once the window resets, so charging it risked parking
     * real candidates permanently under a busy drain. `over-limit` (402) joined it for the
     * same reason: a credit or usage limit refuses every call until it is raised, whatever the body.
     */
    const fail = {};
    // Two kinds of owed work share one fold: a proposal to create, and a supersession to apply.
    // Dispatching here rather than in a second loop keeps them under one retry budget and one
    // halt rule — a supersession that could not run for an environment reason must stop the batch
    // exactly as a proposal does.
    const r = item.supersede
      ? await supersedeByExternalId(item.supersede.target, item.supersede.by, { ...opts, fail })
      : await propose(item.sessionId || sessionId,
        { ...item.candidate, externalId: item.externalId }, { ...opts, fail });
    if (r) {
      /**
       * CHECK THE MARKER. The record write LANDED; if the `synced` append then fails, the entry
       * stays owed and the next flush re-`propose`s it — which rewrites `disposition: 'pending'`.
       * Harmless while nothing settles records, and a silent un-settle the moment they are
       * authoritative: an agent's verdict reverted by a bookkeeping failure it never saw.
       */
      if (!markSynced(sessionId, item.externalId)) {
        hlog('spool', `the record for ${item.externalId} LANDED but its synced marker did not append `
          + '— it will be re-proposed, which resets its disposition to pending', sessionId);
      }
      synced++; continue;
    }
    /**
     * QUARANTINE IS SETTLED, NEVER RETRIED — checked BEFORE `CHARGEABLE`, and deliberately not
     * folded into it. See `markQuarantined`'s header: the gate's classifier is a sampled model
     * call, so retrying it is drawing again from a distribution, not re-checking the same bytes.
     * One attempt, one settlement, either direction — this branch neither halts (a quarantine says
     * nothing about the REST of the batch) nor charges a retry budget it will never use again.
     */
    if (fail.reason === 'quarantined') {
      // `fail.detail` carries the actual class (customer_identifier /
      // secret-unboundable / malformed-field / uncertain) `propose()` got from the gate — recorded
      // so a later reader of the spool file sees WHICH verdict flagged it, not just that one did.
      if (!markQuarantined(sessionId, item.externalId, fail.detail || 'unknown')) {
        // Mirrors the `markSynced` check just above: if THIS append fails, the entry is still
        // `write`-only in the fold (neither synced nor quarantined) and stays owed — the next flush
        // re-asks the classifier, which is the exact re-sampling risk this whole mechanism exists to
        // close, reopened here only by a local disk failure. Logged loudly because it is the one
        // path where a "terminal" verdict silently isn't.
        hlog('spool', `${item.externalId} was quarantined but its marker did not append — it stays `
          + 'owed and will be RE-CLASSIFIED on the next flush', sessionId);
      } else {
        // Visible to the supersede check above for the REST of this same batch, not just a later
        // run — a corrector and its own supersede entry can both be owed in one flush.
        quarantinedIds.add(item.externalId);
      }
      quarantined++;
      continue;
    }
    if (fail.reason === 'conflict') {
      // `conflict` (409 VERSION_CONFLICT): another write won the race for THIS record. Nothing was written
      // and the same bytes succeed on a later attempt. Not charged, and not an environment failure, so the
      // batch goes on. The retry is deliberately unbounded: a record that keeps conflicting stays at the head
      // of `owed` and holds one of the per-run slots on every flush.
      conflicted++;
      continue;
    }
    if (CHARGEABLE.has(fail.reason)) {
      // The reason is RECORDED, not a constant — a parked entry's only evidence is this line, and
      // "propose returned null" told a later reader nothing about why it could not land.
      markFailed(sessionId, item.externalId, fail.reason || 'unknown');
      failed++;
      continue;
    }
    halted = fail.reason || 'unknown';
    // A 402 is about the account, so the next attempt, in this drain or the next Stop, would pay the
    // classifier only to hear it again. → candidates.mjs § overLimited.
    if (halted === 'over-limit') markOverLimit(sessionId);
    break;
  }
  if (synced || failed || quarantined || conflicted || halted) {
    hlog('spool', `flush: ${synced} synced, ${failed} failed, ${quarantined} quarantined, ${conflicted} conflicted, `
      + `${s.owed.length - batch.length} deferred, ${s.parked.length} parked`
      + (halted ? ` — HALTED on '${halted}': an environment failure, so the rest stay owed and spend no budget` : ''), sessionId);
  }
  return {
    // `attempted` is what was actually tried, not the batch size — a halt leaves the remainder
    // untouched, and reporting them as attempted would overstate what this run observed.
    // The early-return receipts above (off, paused, corrupt, empty) carry no `conflicted`; readers sum with `|| 0`.
    attempted: synced + failed + quarantined + conflicted, synced, failed, quarantined, conflicted,
    parked: s.parked.length,
    deferred: s.owed.length - (synced + failed + quarantined + conflicted),
    halted,
    skipped: null,
  };
}

/**
 * Flush THIS session's spool, then a bounded number of other sessions' — and the second half is
 * not a nicety, it is what keeps the reaper's contract satisfiable.
 *
 * `reap.mjs` treats a spool with owed writes as IMMORTAL ("never eligible at any age"), on the
 * stated assumption that an outage ends and something eventually syncs. A per-session-only flush
 * breaks that assumption for exactly the population this project creates on purpose: proposals made
 * while the type was unprovisioned belong to sessions that have since ENDED, and an ended session
 * never Stops again, so nothing would ever flush them. They would owe forever, be kept forever, and
 * the deploy gate's own window would be the thing that leaked.
 *
 * OWN SESSION FIRST — its proposals are the ones a nudge is about to be wrong about — then the rest
 * in a stable order, skipping any that owe nothing so the budget goes to real work.
 *
 * The bound is `maxSessions` FLUSHED sessions, and each one costs up to `SPOOL_FLUSH_MAX_PER_RUN`
 * writes, so the two multiply: the worst case is the product, not either number. No session starves
 * permanently — each one empties and drops out of the list, so a later run reaches the next.
 */
export async function drainAll(sessionId, { maxSessions = SPOOL_DRAIN_MAX_SESSIONS, isExcluded = excludedSessionCheck(), ...opts } = {}) {
  // Checked here too, not just in `flush`: otherwise a disabled drain still walks the whole spool
  // directory to produce a receipt per session saying it did nothing.
  const off = spoolDisabled();
  if (off) return [{ sid: sessionId, attempted: 0, synced: 0, failed: 0, parked: 0, skipped: `off:${off}` }];
  const receipts = [];
  const seen = new Set();
  const run = async (sid) => {
    seen.add(spoolPath(sid));
    receipts.push({ sid, ...(await flush(sid, opts)) });
  };
  if (sessionId) await run(sessionId);
  // A paused flush attempts nothing, so iterating the rest would be pure file reads for no
  // possible write. Stop at the first sign of it rather than reading 60 spools to learn it 60x.
  if (paused() || overLimited()) return receipts;

  for (const sid of listSpools().sort()) {
    if (receipts.length >= maxSessions) break;
    if (overLimited()) break;   // a 402 in the last flush set the latch: the rest would only pay to hear it again
    if (seen.has(spoolPath(sid))) continue;   // compare PATHS: `sid` here is already slugged
    if (!read(sid).owed.length) continue;
    // Another session's owed proposals become records here. Not for one that originated in an excluded
    // directory, even if the list only named it after the proposals were spooled. Checked only for
    // sessions that actually owe something, since the check can cost two file reads.
    if (isExcluded(sid)) continue;
    await run(sid);
  }
  return receipts;
}

/** Sessions with a spool file — the flush's work list, and report.mjs's census. */
export function listSpools(dir = spoolDir()) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));
  } catch { /* silence-ok: no spool dir yet is the normal cold-start state, and an unreadable one yields an empty work list — the flush simply does nothing this tick, which is the same outcome as having nothing owed. */ return []; }
}
