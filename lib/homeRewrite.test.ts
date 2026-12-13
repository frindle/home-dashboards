// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/homeRewrite.test.ts
// The at-home rewrite (rivianSchedule.homeRewriteStep) and the 0.5-point shortfall tolerance on the
// nightly plan's amps (chargePlan.planAmpsForNeed). All pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeRewriteStep, HOME_REWRITE_STALE_MS, type HomeRewriteInput, type WriteBasis } from './rivianSchedule.ts';
import { localDayNumber, planAmpsForNeed, offNightWithoutPeak, nightPlan, PLAN_SHORT_TOLERANCE_PCT, dayTimeMs } from './chargePlan.ts';
import { buildRivianPlan } from './rivianPlan.ts';

const at = (s: string) => Date.parse(s);
const KWH_PER_PCT = 1.465;

// Night of the 4th into the 5th: tomorrow (the 5th) is a work day starting 08:10, so the window is
// 00:00-07:10 (7.17 h). Planning at 23:13 from the estimate, then again at home.
const eve = at('2026-12-04T23:13:00-08:00');
const serveDay = localDayNumber(eve) + 1;
const planFrom = (nowMs: number, soc: number, over: Record<string, unknown> = {}) => buildRivianPlan({
  nowMs, est: null, workDays: new Set([localDayNumber(eve), serveDay]),
  shifts: [{ day: serveDay, startMs: dayTimeMs(serveDay, 8, 10), endMs: dayTimeMs(serveDay, 17) }],
  state: { chargePercent: soc, chargeLimit: 80, isPluggedIn: true },
  kwhPerPct: KWH_PER_PCT, floorPct: 25, margin: 1.1, forecastHighF: null, minAmps: 8, maxAmps: 48,
  useOverride: { work: 21.6, off: 10 }, ...over,
})!;

test('last night: estimated 34.1% wrote 14 A, at home 39.2% rewrites once to 8 A', () => {
  const est = planFrom(eve, 34.1);
  assert.equal(est.result.window.hours.toFixed(2), '7.17');
  assert.equal(est.result.plan.amps, 14);
  const noAhead = { useOverride: { work: 21.6, off: 0 } };   // no later driving: isolates the tonight-only tolerance
  const real = planFrom(at('2026-12-04T23:40:00-08:00'), 39.2, noAhead);
  assert.equal(real.result.readings[0].amps, 8);   // 10 A before the tolerance: 8 A lands 0.2 points short
  assert.equal(real.result.plan.amps, 8);          // the night floor is 8 A, no raise

  const store = { rewritten: null as number | null, carAmps: 14 };
  const base: HomeRewriteInput = {
    nowMs: at('2026-12-04T23:40:00-08:00'), controlEnabled: true, forecastOff: false, overrideActive: false,
    noNeedOrHold: false, conflict: false, serveDay,
    basis: { serveDay, slot: 'update', amps: 14, estimated: true },
    updateDoneDay: localDayNumber(eve), rewrittenDay: null, lateSeenDay: null, replannedDay: null,
    atHome: true, pluggedIn: true, midDrive: false, stateAgeMs: 60_000, realSocAmps: real.result.plan.amps, carAmps: 14, carHold: false,
  };
  const poll = (over: Partial<HomeRewriteInput> = {}) => {
    const r = homeRewriteStep({ ...base, rewrittenDay: store.rewritten, carAmps: store.carAmps, ...over });
    if (r.amps !== null) { store.rewritten = serveDay; store.carAmps = r.amps; }
    return r;
  };
  assert.equal(poll().amps, 8);
  assert.equal(poll({ nowMs: at('2026-12-04T23:55:00-08:00') }).amps, null);   // second poll: no write
  assert.equal(store.carAmps, 8);
});

test('first poll after deploy (no basis kept for last night): before the window it rewrites once', () => {
  const night = at('2026-12-04T23:30:00-08:00');
  const r = homeRewriteStep({
    nowMs: night, controlEnabled: true, forecastOff: false, overrideActive: false, noNeedOrHold: false, conflict: false,
    serveDay, basis: undefined, updateDoneDay: localDayNumber(eve), rewrittenDay: null, lateSeenDay: null, replannedDay: null,
    atHome: true, pluggedIn: true, midDrive: false, stateAgeMs: 120_000, realSocAmps: 8, carAmps: 14, carHold: false,
  });
  assert.equal(r.amps, 8);
});

// A case where everything holds, then one condition removed at a time.
const ok = (): HomeRewriteInput => ({
  nowMs: at('2026-12-04T23:40:00-08:00'), controlEnabled: true, forecastOff: false, overrideActive: false,
  noNeedOrHold: false, conflict: false, serveDay,
  basis: { serveDay, slot: 'update', amps: 14, estimated: true } as WriteBasis,
  updateDoneDay: localDayNumber(eve), rewrittenDay: null, lateSeenDay: null, replannedDay: null,
  atHome: true, pluggedIn: true, midDrive: false, stateAgeMs: 60_000, realSocAmps: 8, carAmps: 14, carHold: false,
});

test('rewrite: raises too, not only lowers', () => {
  assert.equal(homeRewriteStep({ ...ok(), realSocAmps: 18 }).amps, 18);
  assert.equal(homeRewriteStep(ok()).amps, 8);
});

const skipped: Array<[string, Partial<HomeRewriteInput>]> = [
  ['writing off', { controlEnabled: false }],
  ['forecast off', { forecastOff: true }],
  ['override or trip target active', { overrideActive: true }],
  ['no-need or hold night', { noNeedOrHold: true }],
  ['car on the hold', { carHold: true }],
  ['shift conflict', { conflict: true }],
  ['car not home', { atHome: false }],
  ['home unknown', { atHome: null }],
  ['car still driving', { midDrive: true }],
  ['SoC stale', { stateAgeMs: HOME_REWRITE_STALE_MS + 1 }],
  ['SoC age unknown', { stateAgeMs: null }],
  ['already rewritten', { rewrittenDay: serveDay }],
  ['amps unchanged', { realSocAmps: 14 }],
  ['no plan amps', { realSocAmps: null }],
  // (update slot of that day done too, so only the hour can stop these)
  ['window open, 00:00', { nowMs: at('2026-12-05T00:00:00-08:00') }],
  ['window open, 01:00 (31.9 -> 34.2 case)', { nowMs: at('2026-12-05T01:00:00-08:00') }],
  ['window open, 07:10', { nowMs: at('2026-12-05T07:10:00-08:00'), basis: undefined }],
  ['deploy night (no basis), window open', { nowMs: at('2026-12-05T03:00:00-08:00'), basis: undefined }],
  ['car unplugged', { pluggedIn: false }],
  ['plugged-in unknown', { pluggedIn: null }],
  ['after 08:00', { nowMs: at('2026-12-05T08:00:00-08:00'), updateDoneDay: localDayNumber(at('2026-12-05T12:00:00-08:00')) }],
  ['mid-day', { nowMs: at('2026-12-05T15:00:00-08:00'), updateDoneDay: localDayNumber(at('2026-12-05T12:00:00-08:00')) }],
  ['22:59, before the update slot hours', { nowMs: at('2026-12-04T22:59:00-08:00'), updateDoneDay: localDayNumber(at('2026-12-04T12:00:00-08:00')) }],
  ['no serve day', { serveDay: null }],
  ['no serve day, no basis kept', { serveDay: null, basis: undefined }],
  ['no basis kept and the update slot not done', { basis: undefined, updateDoneDay: localDayNumber(eve) - 1 }],
  ['before the update slot (23:00 today, slot not done)', { nowMs: at('2026-12-04T23:05:00-08:00'), updateDoneDay: localDayNumber(eve) - 1 }],
  ['SoC was already real', { basis: { serveDay, slot: 'update', amps: 14, estimated: false } }],
  ['forecast-slot basis only', { basis: { serveDay, slot: 'forecast', amps: 14, estimated: true } }],
  ['basis is for another serve day', { basis: { serveDay: serveDay - 1, slot: 'update', amps: 14, estimated: true } }],
  ['no plain plan was written', { basis: null }],
  ['late-start seen', { lateSeenDay: serveDay }],
  ['late-start replanned', { replannedDay: serveDay }],
];
for (const [name, over] of skipped) {
  test(`rewrite skipped: ${name}`, () => {
    assert.equal(homeRewriteStep({ ...ok(), ...over }).amps, null);
  });
}

test('tolerance: 0.2 points short takes the lower step, 0.6 stays rounded up, never below the minimum', () => {
  const hours = 7.17, perPct = KWH_PER_PCT;
  const kwhAt = (amps: number) => amps * 0.24 * hours;
  // Needs 8.14 A: 10 A before, 8 A is 0.16 points short.
  assert.equal(planAmpsForNeed(kwhAt(8) + 0.2 * perPct, hours, 8, 48, perPct), 8);
  assert.equal(planAmpsForNeed(kwhAt(8) + 0.6 * perPct, hours, 8, 48, perPct), 10);
  // Edge: a hair inside the limit uses the lower step; a hair over does not.
  assert.equal(planAmpsForNeed(kwhAt(12) + (PLAN_SHORT_TOLERANCE_PCT - 0.01) * perPct, hours, 8, 48, perPct), 12);
  assert.equal(planAmpsForNeed(kwhAt(12) + (PLAN_SHORT_TOLERANCE_PCT + 0.01) * perPct, hours, 8, 48, perPct), 14);
  // Never below the minimum: need just over 6 A of charge with an 8 A minimum stays at 8.
  assert.equal(planAmpsForNeed(kwhAt(6) + 0.1 * perPct, hours, 8, 48, perPct), 8);
  assert.equal(planAmpsForNeed(kwhAt(8) + 0.1 * perPct, hours, 8, 48, perPct), 8);
  // A need that is an exact step stays on it.
  assert.equal(planAmpsForNeed(kwhAt(14), hours, 8, 48, perPct), 14);
  // Zero need keeps the minimum.
  assert.equal(planAmpsForNeed(0, hours, 8, 48, perPct), 8);
});

test('tolerance applies to the nightly plan only: the 8.14 A night plans 8 A, a 0.6-point-short one 10 A', () => {
  const noAhead = { useOverride: { work: 21.6, off: 0 } };
  const day8 = planFrom(at('2026-12-04T23:40:00-08:00'), 39.2, noAhead);
  assert.equal(day8.result.readings[0].amps, 8);
  // 0.6 points more need (SoC 0.6 lower) -> 8 A would be ~0.76 short
  const more = planFrom(at('2026-12-04T23:40:00-08:00'), 38.6, noAhead);
  assert.equal(more.result.readings[0].amps, 10);
});

// 1a/1b/1c/2 as a night of polls with the store the control loop keeps.
const night = (basisAmps = 14) => {
  const st = { done: null as number | null, carAmps: 14, writes: [] as number[] };
  const poll = (nowIso: string, over: Partial<HomeRewriteInput> = {}) => {
    const r = homeRewriteStep({ ...ok(), nowMs: at(nowIso), basis: { serveDay, slot: 'update', amps: basisAmps, estimated: true },
      rewrittenDay: st.done, carAmps: st.carAmps, ...over });
    if (r.amps !== null) { st.carAmps = r.amps; st.writes.push(r.amps); }
    if (r.done) st.done = serveDay;
    return r;
  };
  return { st, poll };
};

test('1a: home at 31.9% (real plan = the 14 A already written): no write at 23:40, nothing at 01:00 when SoC is 34.2%', () => {
  const { st, poll } = night();
  assert.equal(poll('2026-12-04T23:40:00-08:00', { realSocAmps: 14 }).amps, null);
  assert.equal(poll('2026-12-05T01:00:00-08:00', { realSocAmps: 12 }).amps, null);   // window open: never writes
  assert.equal(poll('2026-12-05T07:10:00-08:00', { realSocAmps: 8 }).amps, null);
  assert.deepEqual(st.writes, []);
  assert.equal(st.carAmps, 14);
});

test('1a: a rewrite that would fire at or after window start does not write (window start, deploy night too)', () => {
  assert.equal(homeRewriteStep({ ...ok(), nowMs: at('2026-12-04T23:59:00-08:00') }).amps, 8);
  assert.equal(homeRewriteStep({ ...ok(), nowMs: at('2026-12-05T00:00:00-08:00') }).amps, null);
  assert.equal(homeRewriteStep({ ...ok(), nowMs: at('2026-12-05T00:00:00-08:00'), basis: undefined }).amps, null);
  assert.equal(homeRewriteStep({ ...ok(), nowMs: at('2026-12-05T02:00:00-08:00'), basis: undefined }).amps, null);
});

test('1b: a no-change evaluation marks the day done, so a later poll does not write', () => {
  const { st, poll } = night();
  const first = poll('2026-12-04T23:40:00-08:00', { realSocAmps: 14 });
  assert.equal(first.amps, null);
  assert.equal(first.done, true);
  assert.equal(st.done, serveDay);
  assert.equal(poll('2026-12-04T23:55:00-08:00', { realSocAmps: 8 }).amps, null);   // would lower, but done
  assert.deepEqual(st.writes, []);
});

test('1c: the car amps differ from the basis (conflict-fix raise): no write, day done', () => {
  const { st, poll } = night();
  st.carAmps = 20;   // raised after the slot
  const r = poll('2026-12-04T23:40:00-08:00', { realSocAmps: 8 });
  assert.equal(r.amps, null);
  assert.equal(r.done, true);
  assert.match(r.reason, /another writer/);
  assert.equal(st.done, serveDay);
  assert.deepEqual(st.writes, []);
});

test('2: home but unplugged: no rewrite and not done; plugged in later before the window: rewrites', () => {
  const { st, poll } = night();
  const a = poll('2026-12-04T23:05:00-08:00', { pluggedIn: false });
  assert.equal(a.amps, null);
  assert.equal(a.done, false);
  assert.equal(st.done, null);
  assert.equal(poll('2026-12-04T23:20:00-08:00', { pluggedIn: true }).amps, 8);
  assert.equal(st.done, serveDay);
});

test('3: offNightWithoutPeak takes the lower step at 0.2 short and keeps the higher at 0.6 short', () => {
  const hours = 7.5, perPct = KWH_PER_PCT, limit = 80, soc = 40;
  const kwhAt = (a: number) => a * 0.24 * hours;
  const plan = (totalPct: number) => ({
    windowHours: hours, needPct: 0, totalPct, bufferPct: 0, targetPct: soc, kwh: 0, amps: null, endPct: soc,
  }) as unknown as Parameters<typeof offNightWithoutPeak>[0];
  // totalPct above the 8 A x 8 h bank (about 10.5 points) so the plan's own need drives the amps.
  const short = (pts: number) => offNightWithoutPeak(plan(kwhAt(12) / perPct + pts), soc, limit, perPct, 8, 48).amps;
  assert.equal(short(0.2), 12);
  assert.equal(short(0.6), 14);
});
