// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/demandCharge.test.ts
// The DEMAND_CHARGE switch: off (default) = 00:00-08:00 at efficient amps; on = the 2026-12-12 demand behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { demandChargeOn, peakPlannerOn, RIVIAN_WINDOW_HOURS } from './peakPlan.ts';
import { dayTimeMs, nightWindow } from './chargePlan.ts';
import { EV_WINDOW, FORECAST_FROM_MIN, LEGACY_DURATION_MIN, decideAmps, listInShape, scheduleWithAmps, shapeOf, writeSlot } from './rivianSchedule.ts';
import { planAlerts } from './planAlerts.ts';

const at = (s: string) => Date.parse(s);
const ALL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const sch = (over: Record<string, unknown> = {}): any => ({ weekDays: ALL, startTime: 0, duration: 480, location: { latitude: 1, longitude: 2 }, amperage: 12, enabled: true, ...over });

test('off (default): window 8 h, forecast write 08:15, car schedule 00:00 for 8 h', () => {
  assert.equal(demandChargeOn(), false);
  assert.equal(RIVIAN_WINDOW_HOURS, 8);
  assert.equal(EV_WINDOW.durationMin, 480);
  assert.equal(FORECAST_FROM_MIN, 8 * 60 + 15);
  const d = (t: string) => at(`2026-11-12T${t}-08:00`);
  assert.equal(writeSlot(d('08:14:00'), {}), null);
  assert.equal(writeSlot(d('08:15:00'), {}), 'forecast');
  assert.equal(nightWindow(100, []).hours, 8);
  assert.equal(nightWindow(100, [{ day: 100, startMs: dayTimeMs(100, 12, 45), endMs: dayTimeMs(100, 21) }]).hours, 8);
});

test('off: a car still holding the 11 h schedule is ours and is rewritten at the same amps', () => {
  const OLD = (over: Record<string, unknown> = {}) => sch({ duration: 660, ...over });
  assert.equal(LEGACY_DURATION_MIN, 660);
  assert.equal(shapeOf(OLD()), 'charge');
  assert.equal(listInShape([OLD()]), true);
  assert.deepEqual(scheduleWithAmps([OLD({ amperage: 16 })], 16), [sch({ amperage: 16 })]);
  assert.equal(decideAmps({ nowMs: at('2026-11-12T12:00:00-08:00'), current: OLD(), dailyAmps: 12, overrideAmps: null, slot: 'forecast' }).amps, 12);
  assert.equal(scheduleWithAmps([sch({ amperage: 16 })], 16), null);
});

test('off: the missed-forecast alert names 08:15 / 10:15', () => {
  const ctx: any = {
    nowMs: at('2026-11-12T10:15:00-08:00'), today: 1, done: {}, sent: new Set(), conflictDay: null, conflictWasOpenDay: null,
    shortfall: false, atHome: null, plugged: null, lastShiftEndMs: null, isOffDay: false, needsCharge: false, plugNeeded: null,
    limitPct: null, notChargingPush: false, serveDay: 0,
  };
  assert.match(planAlerts(ctx).find((a) => a.key.startsWith('forecast-missed'))!.message, /08:15.*10:15/);
});

test('RIVIAN_PEAK_PLAN=1 alone does not run the peak planner; DEMAND_CHARGE=1 is needed too', () => {
  const was = { d: process.env.DEMAND_CHARGE, p: process.env.RIVIAN_PEAK_PLAN };
  try {
    process.env.RIVIAN_PEAK_PLAN = '1';
    delete process.env.DEMAND_CHARGE;
    assert.equal(peakPlannerOn(), false);
    process.env.DEMAND_CHARGE = '1';
    assert.equal(peakPlannerOn(), true);
    delete process.env.RIVIAN_PEAK_PLAN;
    assert.equal(peakPlannerOn(), false);
  } finally {
    for (const [k, v] of [['DEMAND_CHARGE', was.d], ['RIVIAN_PEAK_PLAN', was.p]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('on (DEMAND_CHARGE=1, fresh process): 11 h window, 11:15 write, 11 h schedule, 8 h schedule still ours', () => {
  const code = `
    const p = await import(${JSON.stringify(new URL('./peakPlan.ts', import.meta.url).href)});
    const c = await import(${JSON.stringify(new URL('./chargePlan.ts', import.meta.url).href)});
    const s = await import(${JSON.stringify(new URL('./rivianSchedule.ts', import.meta.url).href)});
    console.log(JSON.stringify({ on: p.demandChargeOn(), hours: p.RIVIAN_WINDOW_HOURS, end: c.RIVIAN_WINDOW_END_HOUR, win: c.nightWindow(100, []).hours,
      dur: s.EV_WINDOW.durationMin, from: s.FORECAST_FROM_MIN, legacy: s.LEGACY_DURATION_MIN }));`;
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], { env: { ...process.env, DEMAND_CHARGE: '1', TZ: 'America/Los_Angeles' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()!), { on: true, hours: 11, end: 11, win: 11, dur: 660, from: 675, legacy: 480 });
});
