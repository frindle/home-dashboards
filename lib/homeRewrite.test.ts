// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/homeRewrite.test.ts
// The at-home rewrite (rivianSchedule.homeRewriteStep) and the 0.5-point shortfall tolerance on the
// nightly plan's amps (chargePlan.planAmpsForNeed). All pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeRewriteStep, HOME_REWRITE_STALE_MS, type HomeRewriteInput, type WriteBasis } from './rivianSchedule.ts';
import { localDayNumber, planAmpsForNeed, PLAN_SHORT_TOLERANCE_PCT, dayTimeMs } from './chargePlan.ts';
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
  const real = planFrom(at('2026-12-04T23:40:00-08:00'), 39.2);
  assert.equal(real.result.plan.amps, 8);   // 10 A before the tolerance: 8 A lands 0.2 points short

  const store = { rewritten: null as number | null, carAmps: 14 };
  const base: HomeRewriteInput = {
    nowMs: at('2026-12-04T23:40:00-08:00'), controlEnabled: true, forecastOff: false, overrideActive: false,
    noNeedOrHold: false, conflict: false, serveDay,
    basis: { serveDay, slot: 'update', amps: 14, estimated: true },
    updateDoneDay: localDayNumber(eve), rewrittenDay: null, lateSeenDay: null, replannedDay: null,
    atHome: true, midDrive: false, stateAgeMs: 60_000, realSocAmps: real.result.plan.amps, carAmps: 14, carHold: false,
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

test('first poll after deploy (no basis kept for last night): after midnight it still rewrites once', () => {
  const night = at('2026-12-05T03:00:00-08:00');
  const r = homeRewriteStep({
    nowMs: night, controlEnabled: true, forecastOff: false, overrideActive: false, noNeedOrHold: false, conflict: false,
    serveDay, basis: undefined, updateDoneDay: localDayNumber(eve), rewrittenDay: null, lateSeenDay: null, replannedDay: null,
    atHome: true, midDrive: false, stateAgeMs: 120_000, realSocAmps: 8, carAmps: 14, carHold: false,
  });
  assert.equal(r.amps, 8);
});

// A case where everything holds, then one condition removed at a time.
const ok = (): HomeRewriteInput => ({
  nowMs: at('2026-12-05T02:00:00-08:00'), controlEnabled: true, forecastOff: false, overrideActive: false,
  noNeedOrHold: false, conflict: false, serveDay,
  basis: { serveDay, slot: 'update', amps: 14, estimated: true } as WriteBasis,
  updateDoneDay: localDayNumber(eve), rewrittenDay: null, lateSeenDay: null, replannedDay: null,
  atHome: true, midDrive: false, stateAgeMs: 60_000, realSocAmps: 8, carAmps: 14, carHold: false,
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
  const day8 = planFrom(at('2026-12-04T23:40:00-08:00'), 39.2);
  assert.equal(day8.result.plan.amps, 8);
  // 0.6 points more need (SoC 0.6 lower) -> 8 A would be ~0.76 short
  const more = planFrom(at('2026-12-04T23:40:00-08:00'), 38.6);
  assert.equal(more.result.plan.amps, 10);
});
