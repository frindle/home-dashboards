// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/chargeCalendar.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHARGE_CAL_DAYS, projectNights, type CalDayIn, type ProjectInput } from './chargeCalendar.ts';
import { dayTimeMs, planTonight, type Shift } from './chargePlan.ts';
import { milesForPct, needUsePct, pctForMiles } from './tripPlan.ts';
import { validNeed } from './tripStore.ts';

const D0 = Math.round(Date.parse('2026-11-13T00:00:00Z') / 86_400_000);
const mk = (n: number, over: Partial<CalDayIn> = {}): CalDayIn[] => Array.from({ length: n }, (_, i) => ({
  day: D0 + i, isWork: false, away: false, usePct: 12, useSource: 'day-off average', highF: 60, tripMiles: null, ...over,
}));
const base = (days: CalDayIn[], over: Partial<ProjectInput> = {}): ProjectInput => ({
  days, shifts: [], startSocPct: 60, limitPct: 70, floorPct: 25, margin: 1.1, kwhPerPct: 1.44, minAmps: 8, maxAmps: 48, ...over,
});

test('projection: plugs in only when the morning must be raised; sawtooth carries the SoC', () => {
  const n = projectNights(base(mk(5)));
  assert.equal(n.length, 5);
  assert.equal(n[0].charge, false);                      // 60 is above the reach (25 + 12 x 1.1 = 38.2): no need
  assert.equal(n[0].morningPct, 60);
  assert.ok(Math.abs(n[0].arrivalPct! - 48) < 1e-9);
  assert.equal(n[1].socIn, n[0].arrivalPct);
  assert.deepEqual(n.map((x) => x.charge), [false, false, true, false, false]);   // 48, 36 (need 2.2: charge, filled to 70), 58, 46
  for (const x of n) {
    if (x.charge) { assert.ok(x.amps! >= 8); assert.ok(x.morningPct! <= 70 + 1e-9); assert.ok(x.addedPct > 0); }
    else assert.equal(x.addedPct, 0);
  }
  assert.ok(n.every((x) => x.arrivalPct! >= 25 - 1e-6 || x.shortfall));
});

test('projection: a bigger day raises the next charge; unknown SoC gives no plug-in call', () => {
  const small = projectNights(base(mk(3)));
  const big = projectNights(base(mk(3).map((d, i) => (i === 0 ? { ...d, usePct: 30 } : d))));
  assert.ok(big[1].addedPct >= small[1].addedPct);
  const unknown = projectNights(base(mk(3), { startSocPct: null }));
  assert.ok(unknown.every((x) => x.charge === null && x.morningPct === null));
});

test('projection: early shift shortens the window; away day has no charge window', () => {
  const shifts: Shift[] = [{ day: D0 + 1, startMs: dayTimeMs(D0 + 1, 5, 0), endMs: dayTimeMs(D0 + 1, 13, 0) }];
  const n = projectNights(base(mk(3, { isWork: false }), { shifts, startSocPct: 30 }));
  assert.ok(n[1].windowHours < 8 && n[1].windowHours >= 0);
  const away = projectNights(base(mk(3).map((d, i) => (i === 1 ? { ...d, away: true } : d)), { startSocPct: 30 }));
  assert.equal(away[1].windowHours, 0);
  assert.equal(away[1].charge, false);
});

test('low start plugs in on night 0; the calendar spans 14 days', () => {
  assert.ok(projectNights(base(mk(2), { startSocPct: 30 }))[0].charge);
  assert.equal(CHARGE_CAL_DAYS, 14);
});

test('typed need helpers: pct as typed, miles through the high, 0 rejected', () => {
  assert.equal(needUsePct({ value: 25, unit: 'pct' }, 70), 25);
  assert.equal(needUsePct({ value: 60, unit: 'mi' }, 70), pctForMiles(60, 70));
  assert.equal(milesForPct(pctForMiles(60, 70), 70), 60);
  assert.equal(validNeed({ value: 0, unit: 'mi' }), null);
  assert.deepEqual(validNeed({ value: 12.4, unit: 'mi' }), { value: 12, unit: 'mi' });
});

for (const on of [true, false]) {
  test(`projection matches planTonight run night by night (demand charge ${on ? 'on: look-ahead spread, day-off bank, 8 A floor' : 'off: need-only, fill to the limit'})`, () => {
    const was = process.env.DEMAND_CHARGE;
    if (on) process.env.DEMAND_CHARGE = '1'; else delete process.env.DEMAND_CHARGE;
    try {
      const E0 = Math.round(Date.parse('2026-12-13T00:00:00Z') / 86_400_000);
      const work = [false, true, true, true, true, true, false, false, true, true, true, true, true, false];
      const use = [10, 22, 22, 22, 22, 22, 10, 40, 22, 22, 22, 22, 22, 10];
      const days: CalDayIn[] = work.map((w, i) => ({ day: E0 + i, isWork: w, away: false, usePct: use[i], useSource: 'typed', highF: 60, tripMiles: null }));
      const input = base(days, { startSocPct: 50 });
      const n = projectNights(input);
      const workDays = new Set(days.filter((d) => d.isWork).map((d) => d.day));
      const usePctByDay = Object.fromEntries(days.map((d) => [d.day, d.usePct]));
      n.forEach((night, i) => {
        const r = planTonight({ day: days[i].day, shifts: [], workDays, usePctWork: 0, usePctOff: 0, usePctByDay, socPct: night.socIn, limitPct: 70, margin: 1.1, floorPct: 25, kwhPerPct: 1.44, minAmps: 8, maxAmps: 48 }).plan;
        const expect = r.amps !== null && r.totalPct > 0.5 ? r.amps : null;
        assert.equal(night.amps, expect, `night ${i}`);
        if (night.amps !== null) assert.ok(night.amps >= 8 || r.offSkip, `night ${i} floor`);
      });
      console.log(`projected amps 12-13..12-26 (demand ${on ? 'on' : 'off'}):`, n.map((x) => x.amps).join(' '));
    } finally { if (was === undefined) delete process.env.DEMAND_CHARGE; else process.env.DEMAND_CHARGE = was; }
  });
}

test('demand charge off: a week of modest use charges only when SoC is below reach, and each charge fills to the limit', () => {
  assert.equal(process.env.DEMAND_CHARGE, undefined);
  // reach 25 + 10 x 1.1 = 36; SoC in: 60, 50, 40, 30 (charge to 70, arrival 60), 60, 50, 40
  const n = projectNights(base(mk(7, { isWork: true, usePct: 10 }), { startSocPct: 60 }));
  for (const x of n) {
    assert.equal(x.charge, x.socIn! < x.reachPct! - 0.5, `night ${x.day - D0}`);
    if (x.charge) assert.equal(x.morningPct, 70);
    else assert.equal(x.addedPct, 0);
  }
  assert.deepEqual(n.map((x) => x.charge), [false, false, false, true, false, false, false]);
});
