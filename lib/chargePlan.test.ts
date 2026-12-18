// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/chargePlan.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ampsFor, arrivalFloorOf, dailyUseSeries, ewmaDailyKwh, KWH_PER_AMP, localDayNumber, needEstimate, nextUseDay, floorNight, NIGHT_FLOOR_AMPS, planTonight, spreadAddPct, tonightPlan, useDayNumber, workOffRates,
} from './chargePlan.ts';

const day = (iso: string) => Math.round(Date.parse(iso + 'T00:00:00Z') / 86_400_000);
// 23:00 local (PST, UTC-8) on the given date
const night = (date: string, kwh: number) => ({ startedAt: new Date(Date.parse(date + 'T23:00:00-08:00')).toISOString(), energyKwh: kwh });

test('useDayNumber: before 06:00 local counts for the previous day', () => {
  assert.equal(process.env.TZ, 'America/Los_Angeles');
  assert.equal(useDayNumber('2026-11-03T07:00:00Z'), day('2026-11-02')); // 23:00 Nov 2 local
  assert.equal(useDayNumber('2026-11-03T13:00:00Z'), day('2026-11-02')); // 05:00 Nov 3 local
  assert.equal(useDayNumber('2026-11-03T15:00:00Z'), day('2026-11-03')); // 07:00 Nov 3 local
  assert.equal(useDayNumber('nope'), null);
});

test('dailyUseSeries: spreads each session over the days since the previous one, max 7', () => {
  const s = dailyUseSeries([night('2026-11-01', 10), night('2026-11-04', 30), night('2026-11-04', 6)])!;
  assert.equal(s.firstDay, day('2026-11-01'));
  assert.deepEqual(s.use, [10, 12, 12, 12]);
  const long = dailyUseSeries([night('2026-10-01', 5), night('2026-10-21', 70)])!;
  assert.equal(long.use.length, 21);
  assert.equal(long.use.slice(1, 14).every(x => x === 0), true);   // 13 days beyond the 7-day spread stay 0
  assert.deepEqual(long.use.slice(14), new Array(7).fill(10));
  assert.equal(dailyUseSeries([]), null);
  assert.equal(dailyUseSeries([{ startedAt: 'x', energyKwh: 5 }, night('2026-11-01', -1), night('2026-11-01', NaN)]), null);
});

test('ewmaDailyKwh: null until two use-days, constant use converges to itself, follows a change', () => {
  assert.equal(ewmaDailyKwh([night('2026-11-01', 40)]), null);
  const steady = Array.from({ length: 30 }, (_, i) => night(`2026-10-${String(i + 1).padStart(2, '0')}`, 20));
  assert.ok(Math.abs(ewmaDailyKwh(steady)! - 20) < 1e-9);
  // 2 weeks at 20/day then a week at 10/day: 7-day half-life -> halfway there
  const shift = [...steady.slice(0, 14), ...Array.from({ length: 7 }, (_, i) => night(`2026-10-${15 + i}`, 10))];
  const m = ewmaDailyKwh(shift)!;
  assert.ok(m > 14 && m < 16, String(m));
});

test('ampsFor: 2A steps rounded up, clamped', () => {
  assert.equal(ampsFor(0), 0);
  assert.equal(ampsFor(KWH_PER_AMP * 10), 10);
  assert.equal(ampsFor(KWH_PER_AMP * 10.01), 12);
  assert.equal(ampsFor(1, 5), 5);
  assert.equal(ampsFor(500, 5, 48), 48);
  assert.equal(ampsFor(-3, 6), 6);
});

test('tonightPlan: need plus half the gap beyond it; gap unknown -> need only', () => {
  const base = { dailyKwh: 17.7, packKwh: 135, minAmps: 6, maxAmps: 48 };
  const p = tonightPlan({ ...base, socPct: 48.6, limitPct: 70 });
  assert.ok(Math.abs(p.gapKwh! - 28.89 / 0.9) < 0.01);              // pack kWh -> wall kWh
  assert.ok(Math.abs(p.tonightKwh - (17.7 + (28.89 / 0.9 - 17.7) / 2)) < 0.01);
  assert.equal(p.tonightAmps, 14);   // 24.9 kWh / 1.92 = 13.0A -> next 2A step
  const full = tonightPlan({ ...base, socPct: 70, limitPct: 70 });
  assert.equal(full.gapKwh, 0);
  assert.equal(full.tonightKwh, 17.7);
  assert.equal(tonightPlan({ ...base, socPct: 80, limitPct: 70 }).gapKwh, 0);
  for (const socPct of [null, undefined, 0, NaN]) {
    const u = tonightPlan({ ...base, socPct, limitPct: 70 });
    assert.equal(u.gapKwh, null);
    assert.equal(u.tonightKwh, 17.7);
  }
  assert.equal(tonightPlan({ dailyKwh: 2, packKwh: 82, minAmps: 5, maxAmps: 48, socPct: 79, limitPct: 80 }).tonightAmps, 5);
});

test('nextUseDay: the day the coming 00:00-08:00 charge is for', () => {
  assert.equal(nextUseDay(Date.parse('2026-11-09T22:00:00-08:00')), day('2026-11-10'));   // tonight -> tomorrow
  assert.equal(nextUseDay(Date.parse('2026-11-10T03:00:00-08:00')), day('2026-11-10'));   // window running -> today
  assert.equal(nextUseDay(Date.parse('2026-11-10T07:59:00-08:00')), day('2026-11-10'));
  assert.equal(nextUseDay(Date.parse('2026-11-10T08:00:00-08:00')), day('2026-11-11'));   // window over -> tomorrow
  assert.equal(localDayNumber(Date.parse('2026-11-10T23:59:00-08:00')), day('2026-11-10'));
});

// Charging every night, using 20 kWh on work days and 12 on off days; work on
// Mon/Tue/Thu (Nov 2026: the 2nd is a Monday).
function shiftMonth() {
  const work = new Set<number>();
  const sessions = [night('2026-10-31', 15)];
  for (let i = 1; i <= 28; i++) {
    const date = `2026-11-${String(i).padStart(2, '0')}`;
    const isWork = [1, 2, 4].includes(new Date(Date.parse(date + 'T12:00:00-08:00')).getDay());
    if (isWork) work.add(day(date));
    sessions.push(night(date, isWork ? 20 : 12));
  }
  return { work, sessions };
}

test('workOffRates: recovers the two rates, also from sessions every few days', () => {
  const { work, sessions } = shiftMonth();
  const r = workOffRates(sessions, work, day('2026-11-29'))!;
  assert.ok(Math.abs(r.workKwh - 20) < 1e-9 && Math.abs(r.offKwh - 12) < 1e-9, JSON.stringify(r));
  // The same driving, charged only on Sundays and Wednesdays: lumps spread over 3-4 days
  const lumps = [night('2026-10-31', 15)];
  let acc = 0;
  for (let i = 1; i <= 28; i++) {
    const date = `2026-11-${String(i).padStart(2, '0')}`;
    acc += work.has(day(date)) ? 20 : 12;
    const dow = new Date(Date.parse(date + 'T12:00:00-08:00')).getDay();
    if (dow === 0 || dow === 3) { lumps.push(night(date, acc)); acc = 0; }
  }
  const l = workOffRates(lumps, work, day('2026-11-29'))!;
  assert.ok(Math.abs(l.workKwh - 20) < 1e-9 && Math.abs(l.offKwh - 12) < 1e-9, JSON.stringify(l));
});

test('workOffRates: null without enough of each kind of day', () => {
  const { sessions } = shiftMonth();
  assert.equal(workOffRates(sessions, new Set(), day('2026-11-29')), null);                       // no work days
  const all = new Set(Array.from({ length: 40 }, (_, i) => day('2026-10-25') + i));
  assert.equal(workOffRates(sessions, all, day('2026-11-29')), null);                             // no off days
  assert.equal(workOffRates(sessions.slice(0, 3), new Set([day('2026-11-02')]), day('2026-11-03')), null);
});

test('needEstimate: raises to the work rate before a work day, never lowers', () => {
  const { work, sessions } = shiftMonth();
  const ewma = ewmaDailyKwh(sessions)!;
  assert.ok(ewma > 12 && ewma < 20, String(ewma));
  // Sun Nov 29 evening: Mon the 30th is a work day (add it to the calendar)
  work.add(day('2026-11-30'));
  const before = needEstimate(sessions, work, Date.parse('2026-11-29T21:00:00-08:00'))!;
  assert.equal(before.nextDayWork, true);
  assert.ok(Math.abs(before.plannedKwh - 20) < 1e-6, JSON.stringify(before));
  // Tue Dec 1 is off: stays at the EWMA, not the lower off rate
  const off = needEstimate(sessions, work, Date.parse('2026-11-30T21:00:00-08:00'))!;
  assert.equal(off.nextDayWork, false);
  assert.equal(off.plannedKwh, ewma);
  // No calendar -> EWMA, no rates
  assert.deepEqual(needEstimate(sessions, null, Date.parse('2026-11-29T21:00:00-08:00')),
    { ewmaKwh: ewma, rates: null, nextDayWork: null, plannedKwh: ewma });
  assert.equal(needEstimate([night('2026-11-01', 40)], work, Date.now()), null);
});

test('tonightPlan: arrival floor raises tonight only when the catch-up would get home under it', () => {
  const base = { dailyKwh: 20.6, packKwh: 135, minAmps: 6, maxAmps: 48, arrivalFloorPct: 25, arrivalDriveMargin: 1.1 };
  const dayPct = 20.6 * 1.1 * 0.9 / 135 * 100;                             // planned day + 10%: 15.1% of the pack
  const arrival = (p: { tonightKwh: number }, soc: number) => soc + p.tonightKwh * 0.9 / 135 * 100 - dayPct;
  // Low limit, nearly empty: catch-up gets home (after a +10% day) at ~21%, floor lifts it to 25%
  const low = tonightPlan({ ...base, socPct: 5, limitPct: 55 });
  assert.ok(Math.abs(low.floorKwh! - (25 + dayPct - 5) / 100 * 135 / 0.9) < 1e-9);
  assert.equal(low.tonightKwh, low.floorKwh);
  assert.ok(Math.abs(arrival(low, 5) - 25) < 1e-9);
  assert.equal(low.tonightAmps, 28);                                       // catch-up alone: 26A
  assert.equal(tonightPlan({ ...base, arrivalFloorPct: undefined, socPct: 5, limitPct: 55 }).tonightAmps, 26);
  // Normal night: catch-up is already above the floor
  const ok = tonightPlan({ ...base, socPct: 45, limitPct: 70 });
  assert.ok(ok.tonightKwh > ok.floorKwh! && arrival(ok, 45) > 40);
  // Floor + a big day above the limit: capped at the limit (= the whole gap)
  const cap = tonightPlan({ ...base, dailyKwh: 40, socPct: 20, limitPct: 50 });
  assert.ok(Math.abs(cap.floorKwh! - cap.gapKwh!) < 1e-9);
  assert.equal(cap.tonightKwh, cap.gapKwh);
  // SoC unknown, or no floor for this vehicle: no floor
  assert.equal(tonightPlan({ ...base, socPct: null, limitPct: 70 }).floorKwh, null);
  assert.equal(tonightPlan({ ...base, arrivalFloorPct: null, socPct: 5, limitPct: 55 }).floorKwh, null);
  // No margin given: a planned-size day
  const plain = tonightPlan({ ...base, arrivalDriveMargin: undefined, socPct: 5, limitPct: 55 });
  assert.ok(Math.abs(plain.floorKwh! - (25 + 20.6 * 0.9 / 135 * 100 - 5) / 100 * 135 / 0.9) < 1e-9);
});

test('arrivalFloorOf: config values, bad ones dropped', () => {
  assert.deepEqual(arrivalFloorOf({ arrivalFloorPct: 25, arrivalDriveMargin: 1.1 }), { arrivalFloorPct: 25, arrivalDriveMargin: 1.1 });
  assert.deepEqual(arrivalFloorOf({ arrivalFloorPct: null, arrivalDriveMargin: 1 }), { arrivalFloorPct: null, arrivalDriveMargin: 1 });
  for (const v of [undefined, null, {}, { arrivalFloorPct: '25', arrivalDriveMargin: 0.5 }, { arrivalFloorPct: 0 }, { arrivalFloorPct: 101 }, { arrivalFloorPct: NaN }]) {
    assert.deepEqual(arrivalFloorOf(v as never), { arrivalFloorPct: null, arrivalDriveMargin: 1 }, JSON.stringify(v));
  }
});

// Look-ahead: each day's need is spread over the nights before it (made-up numbers).
const D0 = day('2026-03-02');
const tonightWith = (soc: number, byDay: Record<number, number>, base = 10, limitPct = 70) => planTonight({
  day: D0, shifts: [], workDays: new Set([D0, D0 + 1, D0 + 2, D0 + 3, D0 + 4, D0 + 5, D0 + 6]), usePctWork: base, usePctOff: base,
  usePctByDay: byDay, socPct: soc, limitPct, margin: 1.1, floorPct: 25, kwhPerPct: 1.5, minAmps: 8, maxAmps: 48,
}).plan;
// The demand-charge path (8 A floor, need-sized amps); floorNight reads the switch on every call.
const tonight = (soc: number, byDay: Record<number, number>, base = 10) => {
  const was = process.env.DEMAND_CHARGE;
  process.env.DEMAND_CHARGE = '1';
  try { return tonightWith(soc, byDay, base); } finally { if (was === undefined) delete process.env.DEMAND_CHARGE; else process.env.DEMAND_CHARGE = was; }
};

test('spreadAddPct: a heavy day k nights out is spread over those k nights; tomorrow alone is rate 1', () => {
  assert.equal(spreadAddPct(25, 25, 1, [10]), 10);                       // tomorrow: all of it tonight
  assert.equal(spreadAddPct(25, 25, 1, [0, 0, 0, 40]), 10);              // 4 days out: 40 / 4 nights
  assert.equal(spreadAddPct(45, 25, 1, [0, 0, 0, 40]), 5);               // 20 banked above the floor
  assert.equal(spreadAddPct(25, 25, 1, [12, 0, 0, 40]), 13);             // tomorrow's 12 + 40 over 4 nights beats 12 alone
  assert.equal(spreadAddPct(25, 25, 1, [0, 0, 0, 0, 0, 0, 0, 90]), 0);   // beyond MAX_SPREAD_DAYS: not seen yet
});

test('planTonight: event 4 days out lowers the peak night, tomorrow is never shorted', () => {
  const flat = tonight(30, {});                                  // 10%/day everywhere
  const ahead = tonight(30, { [D0 + 3]: 45 });                   // heavy day 4 nights out
  assert.ok(ahead.amps! >= flat.amps!);                          // starts earlier than the old plan
  // tomorrow's own need (floor + 10 x 1.1) is met whatever the later event asks
  assert.ok(ahead.endPct! >= 25 + 11 - 1e-9, String(ahead.endPct));
  const late = tonight(30, { [D0]: 45 });                        // same event added the night before
  assert.ok(late.amps! > ahead.amps!);                           // all of it lands tonight, and that is right
  assert.ok(late.endPct! >= Math.min(70, 25 + 45 * 1.1) - 1e-9);
});

test('planTonight: a cancelled event leaves nothing owed, the extra charge only raises the SoC', () => {
  const planned = tonight(30, { [D0 + 3]: 45 });
  const cancelled = tonight(planned.endPct!, {});               // next evening, event gone, SoC carried
  assert.ok(cancelled.amps! <= planned.amps!);
  assert.ok(cancelled.endPct! <= 70 + 1e-9);                     // the car's own limit still stops it
});

test('planTonight: the limit stops a night short of the rate; the shortfall carries', () => {
  const p = tonight(60, { [D0 + 2]: 60 });
  assert.ok(p.endPct! <= 70 + 1e-9);
});

test('night floor: a night that needed 8 A runs at the floor, a 16 A night is unchanged, a near-full car ends at the limit', () => {
  const low = tonight(40, {}, 0);                         // no driving: only the minimum
  assert.equal(low.amps, NIGHT_FLOOR_AMPS);
  assert.ok(low.endPct! > 40 && low.endPct! <= 70 + 1e-9);
  const high = tonight(25, { [D0]: 45 });                 // needs well over the floor
  assert.ok(high.amps! > NIGHT_FLOOR_AMPS);
  assert.equal(floorNight(high, 25, 70, 1.5, 48, NIGHT_FLOOR_AMPS), high);
  const full = tonight(68, {}, 0);                        // 2 points below the limit
  assert.equal(full.amps, NIGHT_FLOOR_AMPS);
  assert.equal(full.endPct, 70);
});

test('night floor: a hold (offSkip) and a car at its limit are unchanged; maxAmps clamps', () => {
  const base = tonight(40, {}, 0);
  const held = { ...base, amps: 8, offSkip: true };
  assert.equal(floorNight(held, 40, 70, 1.5, 48, 12), held);
  assert.equal(floorNight({ ...base, amps: 8 }, 70, 70, 1.5, 48, 12).amps, 8);
  assert.equal(floorNight({ ...base, amps: 8 }, 40, 70, 1.5, 10, 12).amps, 10);
});

test('demand charge off (default): a daily night runs at maxAmps and the car stops at its limit', () => {
  assert.equal(process.env.DEMAND_CHARGE, undefined);
  const low = tonightWith(30, {}, 10);                // reach 25 + 11 = 36 -> need 6, filled to the limit
  assert.equal(low.amps, 48);
  assert.equal(low.endPct, 70);
  assert.equal(low.totalPct, 40);                     // 70 - 30
  assert.equal(low.bufferPct, 0);                     // the fill is not a requirement
  const mid = tonightWith(30, { [D0]: 20 });          // a small need would be a few amps; flat price -> max
  assert.equal(mid.amps, 48);
  assert.ok(mid.endPct! <= 70 + 1e-9);
  assert.equal(tonightWith(70, {}, 0).amps === 48, false);   // already at the limit: unchanged
});

test('demand charge off: a work night whose SoC is above reach does not fill', () => {
  const p = tonightWith(40, {}, 10);                  // reach 36 < soc 40: nothing needed, no buffer (windows are 8 h)
  assert.equal(p.totalPct, 0);
  assert.equal(p.amps, 8);                            // minAmps, not maxAmps
  assert.equal(floorNight(p, 40, 70, 1.5, 48), p);    // untouched: the plug-in rule holds the night
});

test('demand charge off: a day off with no need is not banked and not held by offSkip', () => {
  const off = (soc: number) => planTonight({
    day: D0, shifts: [], workDays: new Set([D0 + 1, D0 + 2, D0 + 3]), usePctWork: 10, usePctOff: 5,
    socPct: soc, limitPct: 70, margin: 1.1, floorPct: 25, kwhPerPct: 1.5, minAmps: 8, maxAmps: 48,
  }).plan;
  // Off reach 25 + 5.5 = 30.5; next (work) night needs nothing from 50 - 5.5 = 44.5 against reach 36.
  const mid = off(50);
  assert.equal(mid.totalPct, 0);                      // ON would bank 8 A x 8 h / 1.5 = 10.24
  assert.equal(mid.offSkip, false);
  // 65 + 10.24 > 70: ON would hold it (offSkip); OFF has no bank, so no hold either.
  const high = off(65);
  assert.equal(high.totalPct, 0);
  assert.equal(high.offSkip, false);
});

test('demand charge off: a 90F+ day is not filled, the night ends at reach', () => {
  const hot = planTonight({
    day: D0, shifts: [], workDays: new Set([D0, D0 + 1, D0 + 2]), usePctWork: 10, usePctOff: 10,
    socPct: 30, limitPct: 70, margin: 1.1, floorPct: 25, kwhPerPct: 1.5, minAmps: 8, maxAmps: 48, topUpLimitPct: 60,
  }).plan;
  assert.equal(hot.heat, true);
  assert.ok(Math.abs(hot.totalPct - 6) < 1e-9);       // reach 25 + 11 = 36, from 30
  assert.equal(hot.amps, 8);                          // 9 kWh over 8 h is under the car's 8 A minimum
});

test('demand charge off: a trip charge above 70% keeps need-sized amps', () => {
  const trip = tonightWith(30, { [D0]: 40 }, 10, 90);
  assert.ok(trip.amps! < 48, String(trip.amps));
  assert.ok(trip.amps! >= NIGHT_FLOOR_AMPS);
});

test('demand charge off: an explicit floor still wins, and ON uses the 8 A floor', () => {
  const base = tonightWith(40, {}, 0);
  assert.equal(floorNight({ ...base, amps: 8 }, 40, 70, 1.5, 48, 12).amps, 12);
  const was = process.env.DEMAND_CHARGE;
  process.env.DEMAND_CHARGE = '1';
  try { assert.equal(floorNight({ ...base, amps: 6 }, 40, 70, 1.5, 48).amps, NIGHT_FLOOR_AMPS); }
  finally { if (was === undefined) delete process.env.DEMAND_CHARGE; else process.env.DEMAND_CHARGE = was; }
});
