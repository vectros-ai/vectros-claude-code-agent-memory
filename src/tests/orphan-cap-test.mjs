#!/usr/bin/env node
/**
 * ORPHAN CAP — pure classify/plan + the file-reading half (distinctHandedDates/
 * collectOrphanCandidates), plus the off-switch/debounce mirrored from reap-test.mjs's own
 * coverage of the identical mechanism. The WRITE half (settling a breach through records) is
 * `orphan-cap-worker.mjs`'s job and has its own test (orphan-cap-worker-test.mjs) — this file
 * never touches records.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { check, eq, done } from './assert.mjs';
import './isolate.mjs';
import { queueDir, orphanCapOffFile } from '../paths.mjs';
import { append, markHanded, read as readQueue } from '../queue.mjs';
import { planClaimRenewals } from '../sweep.mjs';
import { spool, spoolPath, markFailed, markQuarantined, markSynced } from '../spool.mjs';
import { SPOOL_MAX_ATTEMPTS, NUDGE_ORPHAN_MAX, ORPHAN_CAP_DAYS } from '../config.mjs';
import { collect as reapCollect, classifySpool } from '../reap.mjs';
import {
  classifyOrphanQueue, distinctHandedDates, handedDaysById, collectOrphanCandidates, planOrphanCap,
  orphanCapDisabled, orphanCapDue, markOrphanCapChecked, ORPHAN_CAP_MARKER,
} from '../orphan-cap.mjs';

// REAL, UUID-shaped ids — §3 below exercises collectOrphanCandidates()'s directory scan, which
// filters through residual.mjs's isReal() (the same reason every OTHER `--all`-style scan in this
// suite needs them): a human-readable id would be silently excluded, and §3's own assertions would pass for
// the wrong reason (excluded, not genuinely collected).
const SID = randomUUID();
const SID2 = randomUUID();

console.log('=== 1. classifyOrphanQueue: pure, synthetic — the day-count boundary ===');
{
  const pending = [{ id: 'c1', externalId: 'x1', title: 't' }];
  const below = { sid: SID, pending, handedDays: new Set(['2026-08-01', '2026-08-02']) };
  const atCap = { sid: SID, pending, handedDays: new Set(['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07']) };
  const overCap = { sid: SID, pending, handedDays: new Set([...atCap.handedDays, '2026-08-08']) };
  const opts = { capDays: 7 };

  eq('2 of 7 days: keep', classifyOrphanQueue(below, opts).action, 'keep');
  eq('exactly 7 of 7 days: breach (>=, not >)', classifyOrphanQueue(atCap, opts).action, 'breach');
  eq('8 of 7 days: breach', classifyOrphanQueue(overCap, opts).action, 'breach');
  eq('nothing pending: keep regardless of days', classifyOrphanQueue({ sid: SID, pending: [], handedDays: overCap.handedDays }, opts).action, 'keep');
  check('a breach carries the real pending list forward (the worker needs the externalIds)',
    classifyOrphanQueue(atCap, opts).pending === pending);
}

console.log('\n=== 2. distinctHandedDates: counts DAYS, not events; ignores non-handed ops; survives a torn line ===');
{
  append(SID, { op: 'propose', externalId: 'x1', title: 't', body: 'b', kind: 'observation', dest: 'memory' });
  // THREE handed events, but only TWO distinct days — the re-affirm-on-every-prompt shape measured
  // live: must count as 2, not 3, or the whole point of this module is defeated.
  append(SID, { op: 'handed', toSid: 'a' });
  append(SID, { op: 'handed', toSid: 'a' });
  const f = path.join(queueDir(), `${SID}.jsonl`);
  fs.appendFileSync(f, JSON.stringify({ at: '2026-08-02T09:00:00.000Z', op: 'handed', toSid: 'b' }) + '\n');
  fs.appendFileSync(f, '{not json\n'); // a torn line must not strand the count
  fs.appendFileSync(f, JSON.stringify({ at: '2026-08-02T23:00:00.000Z', op: 'captured', offset: 5 }) + '\n'); // not 'handed' — ignored

  const days = distinctHandedDates(SID);
  eq('two distinct days from three handed events', days.size, 2);
  check('the actual date strings are right, not just the count', days.has('2026-08-02'), [...days]);

  const noFile = distinctHandedDates('orphan-cap-test-never-existed-0000');
  eq('no queue file at all: empty set, not a throw', noFile.size, 0);
}

console.log('\n=== 3. collectOrphanCandidates: only real sids, only ones with something pending ===');
{
  // SID2 has a pending candidate but was NEVER handed — collected, with an empty handedDays set
  // (never offered is never a breach; classifyOrphanQueue's day check alone makes that safe, but
  // the collector itself must not choke on the empty-Set case).
  append(SID2, { op: 'propose', externalId: 'x2', title: 't2', body: 'b', kind: 'observation', dest: 'memory' });
  const stray = path.join(queueDir(), 'not-a-real-session-id.jsonl');
  fs.writeFileSync(stray, JSON.stringify({ at: new Date().toISOString(), op: 'propose', externalId: 'zz', title: 'stray fixture', body: 'b' }) + '\n');

  const collected = collectOrphanCandidates();
  const bySid = new Map(collected.map((q) => [q.sid, q]));
  check('SID (has pending) is collected', bySid.has(SID));
  check('SID2 (has pending, never handed) is collected too', bySid.has(SID2));
  eq('SID2 has zero handed days', bySid.get(SID2).handedDays.size, 0);
  check('the non-UUID/non-test-shaped stray file is excluded (isReal)', !bySid.has('not-a-real-session-id'));
}

console.log('\n=== 4. planOrphanCap: a queue that only PARTLY fits the budget is split, not deferred whole ===');
{
  const manyPending = Array.from({ length: 5 }, (_, i) => ({ id: `c${i + 1}`, externalId: `x${i}`, title: `t${i}` }));
  const sevenDays = new Set(['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07']);
  const q1 = { sid: 'q1', pending: manyPending, handedDays: sevenDays }; // 5 candidates, breaches
  const q2 = { sid: 'q2', pending: manyPending.slice(0, 3), handedDays: sevenDays }; // 3 candidates, breaches
  const q3 = { sid: 'q3', pending: [{ id: 'c1', externalId: 'y', title: 't' }], handedDays: new Set(['2026-08-01']) }; // 1 day, keeps

  const plan = planOrphanCap({ queues: [q1, q2, q3], opts: { capDays: 7, maxPerRun: 6 } });
  eq('q3 never breaches (below the day cap)', plan.kept.some((k) => k.sid === 'q3'), true);
  eq('q1 (5) fits the budget of 6 and settles whole', plan.breach.some((b) => b.sid === 'q1' && b.pending.length === 5), true);
  // budget after q1 = 1. q2 has 3 pending: 1 settles NOW, 2 defer — SPLIT, not whole-queue deferral.
  eq('q2 appears in BOTH breach (partial) and deferred (remainder)', plan.breach.some((b) => b.sid === 'q2') && plan.deferred.some((d) => d.sid === 'q2'), true);
  eq('exactly 1 of q2\'s 3 candidates settles this run', plan.breach.find((b) => b.sid === 'q2').pending.length, 1);
  eq('the other 2 of q2\'s candidates are deferred, not lost', plan.deferred.find((d) => d.sid === 'q2').pending.length, 2);
  eq('stats: 5 (q1) + 1 (q2 partial) = 6 to settle', plan.stats.candidatesToSettle, 6);
  eq('stats: 2 (q2 remainder) deferred', plan.stats.candidatesDeferred, 2);
}

console.log('\n=== 4b. REGRESSION: a single queue larger than the WHOLE per-run budget must still make progress, every run ===');
{
  // The bug this guards: the prior shape deferred a breaching queue WHOLE the instant its own
  // pending count exceeded the budget. Since budget never exceeds maxPerRun, a queue whose OWN
  // pending count exceeds maxPerRun could never satisfy `pending.length <= budget` on ANY run —
  // permanent starvation for exactly the worst-offending queues this backstop exists to catch.
  const huge = Array.from({ length: 12 }, (_, i) => ({ id: `c${i + 1}`, externalId: `x${i}`, title: `t${i}` }));
  const sevenDays = new Set(['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07']);
  const qHuge = { sid: 'q-huge', pending: huge, handedDays: sevenDays };

  const run1 = planOrphanCap({ queues: [qHuge], opts: { capDays: 7, maxPerRun: 5 } });
  eq('run 1: settles exactly maxPerRun (5) of the 12, not zero', run1.breach.find((b) => b.sid === 'q-huge')?.pending.length, 5);
  eq('run 1: the other 7 are deferred, never silently dropped', run1.stats.candidatesDeferred, 7);

  // Simulate the SAME queue on a second run with the 5 already settled (a real worker would
  // re-derive this from a fresh collectOrphanCandidates() after actually settling run 1's 5).
  const qHugeRemainder = { sid: 'q-huge', pending: huge.slice(5), handedDays: sevenDays }; // 7 left
  const run2 = planOrphanCap({ queues: [qHugeRemainder], opts: { capDays: 7, maxPerRun: 5 } });
  eq('run 2: settles the next 5 of the remaining 7 — real forward progress, not starvation', run2.breach.find((b) => b.sid === 'q-huge')?.pending.length, 5);
  eq('run 2: 2 left, not still all 7 — the queue is shrinking run over run', run2.stats.candidatesDeferred, 2);
}

console.log('\n=== 4c. NO-RECORD CANDIDATES ARE DROPPED BEFORE THE BUDGET: parked, quarantined, owed, no externalId ===');
{
  /**
   * A candidate whose write was parked or quarantined has no record, so the worker can never settle
   * it. Left in the plan, such candidates came FIRST every run and used the whole per-run budget, so
   * the settleable ones behind them were deferred forever (measured: "0 auto-ignored ... 50
   * missing/no-record ... 107 deferred", run after run). Real spool events, real queue file.
   */
  const S = randomUUID();
  const park = (x) => { spool(S, x, { title: 't' }); for (let i = 0; i < SPOOL_MAX_ATTEMPTS; i++) markFailed(S, x, 'rejected'); };
  const MAX = 3;
  const parked = Array.from({ length: MAX + 2 }, (_, i) => `${S}:parked-${i}`);
  for (const x of parked) { append(S, { op: 'propose', externalId: x, title: 'parked', body: 'b' }); park(x); }
  const quarantined = `${S}:quarantined`;
  append(S, { op: 'propose', externalId: quarantined, title: 'q', body: 'b' });
  spool(S, quarantined, { title: 'q' }); markQuarantined(S, quarantined, 'customer_identifier');
  const owed = `${S}:owed`;
  append(S, { op: 'propose', externalId: owed, title: 'o', body: 'b' }); spool(S, owed, { title: 'o' });
  append(S, { op: 'propose', title: 'no externalId at all', body: 'b' });
  // Quarantined on one draw and synced on a later one: it HAS a record, so it stays.
  const requeued = `${S}:quarantined-then-synced`;
  append(S, { op: 'propose', externalId: requeued, title: 'r', body: 'b' });
  spool(S, requeued, { title: 'r' }); markQuarantined(S, requeued, 'x'); markSynced(S, requeued);
  const settleable = [`${S}:ok-1`, `${S}:ok-2`];
  for (const x of settleable) { append(S, { op: 'propose', externalId: x, title: 'ok', body: 'b' }); spool(S, x, { title: 'ok' }); markSynced(S, x); }
  // Offered on 7 days, every claim naming every candidate (the 0.15.1 shape, before the no-record filter).
  const allIds = [...parked, quarantined, owed, requeued, ...settleable];
  fs.appendFileSync(path.join(queueDir(), `${S}.jsonl`),
    ['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07']
      .map((d) => JSON.stringify({ at: `${d}T12:00:00.000Z`, op: 'handed', toSid: 'h', ids: allIds })).join('\n') + '\n');

  const q = collectOrphanCandidates().find((x) => x.sid === S);
  check('the session is collected', !!q);
  eq('only the candidates with a record are collected, in queue order',
    (q?.pending || []).map((c) => c.externalId), [requeued, ...settleable]);

  const plan = planOrphanCap({ queues: [q], opts: { capDays: 7, maxPerRun: MAX } });
  const toSettle = plan.breach.flatMap((b) => b.pending.map((c) => c.externalId));
  eq(`with ${MAX + 2} parked candidates ahead of them and a budget of ${MAX}, the settleable ones are planned`,
    toSettle, [requeued, ...settleable]);
  eq('...and nothing is deferred', plan.stats.candidatesDeferred, 0);

  // An unreadable spool filters nothing: a candidate stays on offer, the safe direction.
  const noSpool = collectOrphanCandidates({ noRecord: () => ({ unrecordable: new Set(), owed: new Set() }) }).find((x) => x.sid === S);
  eq('with nothing known about the spool, only the id-less candidate is dropped', noSpool.pending.length, parked.length + 5);
  // The reaper must not take this spool away while the queue relies on it: real files, an ancient
  // mtime, and the reaper's own collector deciding.
  const sp = reapCollect().spools.find((x) => x.sid === S);
  eq('the reaper sees the queue relying on this spool (5 parked + 1 quarantined pending)', sp?.heldByQueue, parked.length + 1);
  eq('...and keeps it even when ancient', classifySpool({ ...sp, owed: [], mtimeMs: 0 }, Date.now()).action, 'keep');
  // This spool still OWES a write. Left behind in the suite's shared root, it would take a slot in
  // spool-test's bounded drain (a UUID sorts before its fixture names) and fail that test.
  fs.unlinkSync(spoolPath(S));
}

console.log('\n=== 4d. EACH CANDIDATE ON ITS OWN OFFER DAYS: a late-landing write is not ignored on its siblings\' days ===');
{
  /**
   * A queue with c1 (written) and c2 (owed through a long 402 pause). c2 is not offered while it is owed, so
   * every claim names c1 only, and the queue reaches 7 offer days on c1 alone. When c2's write lands, the cap
   * must not ignore it on the next run: it has not been offered once. It breaches only after 7 days of its own.
   */
  const S = randomUUID();
  const c1 = `${S}:c1`;
  const c2 = `${S}:c2`;
  for (const x of [c1, c2]) append(S, { op: 'propose', externalId: x, title: 't', body: 'b' });
  spool(S, c1, { title: 't' }); markSynced(S, c1);
  spool(S, c2, { title: 't' }); // owed
  const f = path.join(queueDir(), `${S}.jsonl`);
  const offer = (days, ids) => fs.appendFileSync(f, days.map((d) => JSON.stringify({ at: `${d}T12:00:00.000Z`, op: 'handed', toSid: 'h', ids })).join('\n') + '\n');
  const week1 = ['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07'];
  offer(week1, [c1]);
  const pendingOf = () => (collectOrphanCandidates().find((x) => x.sid === S)?.pending || []).map((c) => c.externalId);
  eq('while c2 is owed: only c1 breaches', pendingOf(), [c1]);

  markSynced(S, c2); // the write lands
  eq('c2 just landed, offered on 0 days of its own: NOT collected, though its queue has 7', pendingOf(), [c1]);
  offer(['2026-08-08'], [c1, c2]);
  eq('c2 offered on 1 day: still not collected', pendingOf(), [c1]);
  offer(['2026-08-09', '2026-08-10', '2026-08-11', '2026-08-12', '2026-08-13'], [c1, c2]);
  eq('c2 offered on 6 days: still not collected', pendingOf(), [c1]);
  offer(['2026-08-14'], [c1, c2]);
  eq('c2 offered on its 7th day: collected beside c1', pendingOf(), [c1, c2]);

  // A claim written before `ids` existed counts for no candidate: an unknown offer delays the cap, never hastens it.
  const L = randomUUID();
  const l1 = `${L}:l1`;
  append(L, { op: 'propose', externalId: l1, title: 't', body: 'b' }); spool(L, l1, { title: 't' }); markSynced(L, l1);
  fs.appendFileSync(path.join(queueDir(), `${L}.jsonl`), week1.map((d) => JSON.stringify({ at: `${d}T12:00:00.000Z`, op: 'handed', toSid: 'h' })).join('\n') + '\n');
  eq('7 offer days with no ids: the candidate is not collected', collectOrphanCandidates().find((x) => x.sid === L), undefined);
  eq('handedDaysById reads none from them', handedDaysById(L).size, 0);
  eq('handedDaysById counts c2 on its own 7 days', handedDaysById(S).get(c2)?.size, 7);
  eq('...and c1 on all 14', handedDaysById(S).get(c1)?.size, 14);
  // The real claim writer records the ids it is given, and only real ones.
  const M = randomUUID();
  append(M, { op: 'propose', externalId: `${M}:m1`, title: 't', body: 'b' });
  check('markHanded appends', markHanded(M, 'holder', [`${M}:m1`, '', null]));
  eq('...and the claim names the offered candidate', [...(handedDaysById(M).keys())], [`${M}:m1`]);
  check('markHanded with no ids still appends a claim', markHanded(M, 'holder'));
  eq('...which counts for no candidate', handedDaysById(M).get(`${M}:m1`)?.size, 1);
  for (const x of [S, L]) fs.unlinkSync(spoolPath(x));
}

console.log('\n=== 4e. A RENEWAL IS NOT AN OFFER: a candidate is charged a day only once a block has shown it ===');
{
  /**
   * The holder was shown c1, then c2 landed. The holder keeps renewing its claim but never renders this queue
   * again (it has pending of its own, or it renders a different orphan). Each renewal must not charge c2 a
   * day: it has never been shown. Driven through the real chain: the queue fold, the claim planner, the
   * claim it plans (dated per day), and the cap's collection.
   */
  const S = randomUUID();
  const c1 = `${S}:c1`;
  const c2 = `${S}:c2`;
  const f = path.join(queueDir(), `${S}.jsonl`);
  const orphanOf = () => {
    const q = readQueue(S);
    return { sid: S, ageMs: 0, pending: q.pending, handedTo: q.handedTo, handedAt: q.handedAt, heldIds: [...q.heldIds] };
  };
  // One turn of the holder on `day`: plan from the queue as it stands, write the claim it plans on that day.
  const turn = (day, { rendered }) => {
    const o = orphanOf();
    const plan = planClaimRenewals({ orphans: [o], pick: rendered ? o : null, delivered: rendered, sessionId: 'holder', nowMs: Date.now(), renewEveryMs: 60_000 });
    for (const p of plan) fs.appendFileSync(f, JSON.stringify({ at: `${day}T12:00:00.000Z`, op: 'handed', toSid: 'holder', ids: p.ids }) + '\n');
    return plan.map((p) => p.ids);
  };
  append(S, { op: 'propose', externalId: c1, title: 't', body: 'b' }); spool(S, c1, { title: 't' }); markSynced(S, c1);
  eq('first delivery names c1', turn('2026-09-01', { rendered: true }), [[c1]]);
  append(S, { op: 'propose', externalId: c2, title: 't', body: 'b' }); spool(S, c2, { title: 't' }); markSynced(S, c2); // lands late
  const days = ['2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05', '2026-09-06', '2026-09-07', '2026-09-08', '2026-09-09'];
  for (const d of days) turn(d, { rendered: false });
  const pendingOf = () => (collectOrphanCandidates().find((x) => x.sid === S)?.pending || []).map((c) => c.externalId);
  eq('8 more days of renewals with no render: c1 breaches, c2 is NOT collected', pendingOf(), [c1]);
  eq('...c2 was charged no day', handedDaysById(S).get(c2)?.size ?? 0, 0);
  eq('a render names c2 from then on', turn('2026-09-10', { rendered: true }), [[c1, c2]]);
  for (const d of ['2026-09-11', '2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15']) turn(d, { rendered: false });
  eq('c2 shown, then renewed: 6 days of its own, still not collected', pendingOf(), [c1]);
  turn('2026-09-16', { rendered: false });
  eq('...its 7th day collects it', pendingOf(), [c1, c2]);
  fs.unlinkSync(spoolPath(S));
}

console.log('\n=== 4f. A DELIVERY NAMES ONLY WHAT THE BLOCK LISTS: a candidate in "… and N more" is not charged ===');
{
  // A queue of NUDGE_ORPHAN_MAX + 2 pending. The block lists the first NUDGE_ORPHAN_MAX and counts the rest, so
  // its claim names those only, and renewals keep charging those only: the last two are never collected.
  const S = randomUUID();
  const ids = Array.from({ length: NUDGE_ORPHAN_MAX + 2 }, (_, i) => `${S}:c${i + 1}`);
  for (const x of ids) { append(S, { op: 'propose', externalId: x, title: 't', body: 'b' }); spool(S, x, { title: 't' }); markSynced(S, x); }
  const f = path.join(queueDir(), `${S}.jsonl`);
  const turn = (day, rendered) => {
    const q = readQueue(S);
    const o = { sid: S, ageMs: 0, pending: q.pending, handedTo: q.handedTo, handedAt: q.handedAt, heldIds: [...q.heldIds] };
    for (const p of planClaimRenewals({ orphans: [o], pick: rendered ? o : null, delivered: rendered, sessionId: 'holder', nowMs: Date.now(), renewEveryMs: 60_000 })) {
      fs.appendFileSync(f, JSON.stringify({ at: `${day}T12:00:00.000Z`, op: 'handed', toSid: 'holder', ids: p.ids }) + '\n');
    }
  };
  turn('2026-10-01', true);
  for (let d = 2; d <= ORPHAN_CAP_DAYS + 1; d++) turn(`2026-10-${String(d).padStart(2, '0')}`, false);
  const got = (collectOrphanCandidates().find((x) => x.sid === S)?.pending || []).map((c) => c.externalId);
  eq(`the ${NUDGE_ORPHAN_MAX} the block listed are collected`, got, ids.slice(0, NUDGE_ORPHAN_MAX));
  eq('the ones it only counted were charged no day', ids.slice(NUDGE_ORPHAN_MAX).map((x) => handedDaysById(S).get(x)?.size ?? 0), [0, 0]);
  fs.unlinkSync(spoolPath(S));
}

console.log('\n=== 5. off-switch + debounce — same mechanism reap.mjs already proved, exercised on this one ===');
{
  eq('not disabled by default', orphanCapDisabled(), false);
  fs.writeFileSync(orphanCapOffFile(), '1');
  eq('ORPHAN_CAP_OFF file disables it', orphanCapDisabled(), 'ORPHAN_CAP_OFF file');
  fs.unlinkSync(orphanCapOffFile());

  process.env.VECTROS_MEM_ORPHAN_CAP_OFF = '1';
  eq('env var disables it too', orphanCapDisabled(), 'VECTROS_MEM_ORPHAN_CAP_OFF');
  delete process.env.VECTROS_MEM_ORPHAN_CAP_OFF;

  try { fs.unlinkSync(ORPHAN_CAP_MARKER()); } catch { /* fine — not there yet */ }
  eq('no marker yet: due', orphanCapDue(Date.now()), true);
  markOrphanCapChecked(Date.now());
  eq('just checked: NOT due', orphanCapDue(Date.now(), { debounceMs: 60_000 }), false);
  eq('checked long ago (by the caller\'s clock): due again', orphanCapDue(Date.now() + 10 * 60_000, { debounceMs: 60_000 }), true);
}

done();
