// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/chargeOverride.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayKwhFromDays, overridePlan, validOverride, windowsBetween } from './chargeOverride.ts';

const at = (local: string) => Date.parse(local);   // ISO with explicit offset
const H = 3_600_000;
const NIGHT = { startMin: 23 * 60, durationMin: 8 * 60 };   // 23:00-07:00
const base = { packKwh: 135, dailyKwh: 18, window: NIGHT, minAmps: 6, maxAmps: 48, limitPct: 70 };

test('validOverride: integer 50..100, deadline in the next 14 days', () => {
  const now = at('2026-11-09T12:00:00-08:00');
  assert.deepEqual(validOverride({ targetPct: 90, byMs: now + H, extra: 1 }, now), { targetPct: 90, byMs: now + H });
  for (const o of [null, {}, { targetPct: 49, byMs: now + H }, { targetPct: 101, byMs: now + H }, { targetPct: 80.5, byMs: now + H },
    { targetPct: 80, byMs: now }, { targetPct: 80, byMs: now + 15 * 24 * H }, { targetPct: '80', byMs: now + H }]) {
    assert.equal(validOverride(o, now), null, JSON.stringify(o));
  }
});

test('windowsBetween: clips to the span, includes a window already running, survives DST', () => {
  assert.equal(process.env.TZ, 'America/Los_Angeles');
  const w = windowsBetween(at('2026-11-10T02:00:00-08:00'), at('2026-11-11T06:00:00-08:00'), NIGHT);
  assert.deepEqual(w.map((x) => (x.endMs - x.startMs) / H), [5, 7]);   // 02-07, then 23-06
  // DST ends 2026-11-01 02:00 PDT: the 23:00 Oct 31 window still starts at local 23:00 and runs 8 real hours.
  const dst = windowsBetween(at('2026-10-31T20:00:00-07:00'), at('2026-11-01T12:00:00-08:00'), NIGHT);
  assert.equal(dst.length, 1);
  assert.equal(dst[0].startMs, at('2026-10-31T23:00:00-07:00'));
  assert.equal((dst[0].endMs - dst[0].startMs) / H, 8);
  assert.deepEqual(windowsBetween(at('2026-11-10T08:00:00-08:00'), at('2026-11-10T22:00:00-08:00'), NIGHT), []);
});

test('overridePlan: tonight only, set late evening -> gap / window hours, limit flagged', () => {
  const p = overridePlan({ ...base, override: { targetPct: 90, byMs: at('2026-11-10T07:00:00-08:00') },
    nowMs: at('2026-11-09T22:59:00-08:00'), socPct: 50 })!;
  assert.equal(p.windows, 1);
  assert.equal(p.hours, 8);
  // 40% of 135 / 0.9 = 60 wall kWh, + 1 minute of the day's driving (negligible)
  assert.ok(Math.abs(p.needKwh - 60) < 0.05, String(p.needKwh));
  assert.equal(p.amps, 32);          // 60 / 1.92 = 31.3 -> 32
  assert.equal(p.feasible, true);
  assert.equal(p.reachablePct, 90);
  assert.equal(p.raiseLimitTo, 90);
});

test('overridePlan: multi-night spreads the gap and adds driving on the days between', () => {
  // Set Mon 07:00 before driving, due Thu 08:00: windows Mon, Tue, Wed nights (24h of charging);
  // driving: all of Monday (16h of the 16h day still ahead) + Tue + Wed = 3 days.
  const p = overridePlan({ ...base, override: { targetPct: 70, byMs: at('2026-11-12T08:00:00-08:00') },
    nowMs: at('2026-11-09T07:00:00-08:00'), socPct: 60 })!;
  assert.equal(p.windows, 3);
  assert.equal(p.hours, 24);
  assert.ok(Math.abs(p.needKwh - (13.5 / 0.9 + 3 * 18)) < 1e-9);
  assert.equal(p.amps, 12);          // 69 / 5.76 = 11.98 -> 12
  assert.equal(p.raiseLimitTo, null);
});

test('overridePlan: infeasible -> maxAmps and the SoC it reaches; expired or SoC unknown -> null', () => {
  const p = overridePlan({ ...base, override: { targetPct: 100, byMs: at('2026-11-10T01:00:00-08:00') },
    nowMs: at('2026-11-09T23:00:00-08:00'), socPct: 30 })!;
  assert.equal(p.feasible, false);
  assert.equal(p.amps, 48);
  assert.ok(Math.abs(p.reachablePct - (30 + (48 * 0.48 * 0.9 / 135) * 100)) < 1e-9);
  // Deadline before the next window: nothing to charge in
  const none = overridePlan({ ...base, override: { targetPct: 80, byMs: at('2026-11-09T20:00:00-08:00') },
    nowMs: at('2026-11-09T12:00:00-08:00'), socPct: 50 })!;
  assert.equal(none.windows, 0);
  assert.equal(none.feasible, false);
  assert.equal(none.reachablePct, 50);
  const o = { targetPct: 80, byMs: at('2026-11-10T07:00:00-08:00') };
  assert.equal(overridePlan({ ...base, override: o, nowMs: o.byMs, socPct: 50 }), null);
  for (const socPct of [null, undefined, 0, NaN]) assert.equal(overridePlan({ ...base, override: o, nowMs: o.byMs - H, socPct }), null);
  // Already above the target: minimum amps, nothing to raise
  const done = overridePlan({ ...base, override: o, nowMs: at('2026-11-09T23:00:00-08:00'), socPct: 85, limitPct: 90 })!;
  assert.equal(done.amps, 6);
  assert.equal(done.raiseLimitTo, null);
});

test('validOverride: a trip target may sit below 50 when the caller allows it', () => {
  const now = at('2026-11-09T12:00:00-08:00');
  assert.equal(validOverride({ targetPct: 37, byMs: now + H }, now), null);
  assert.deepEqual(validOverride({ targetPct: 37, byMs: now + H }, now, 1), { targetPct: 37, byMs: now + H });
  assert.equal(validOverride({ targetPct: 0, byMs: now + H }, now, 1), null);
});

// A trip three days out that needs 37% by Monday 08:55, set late Friday at 44% SoC, with an
// 00:00-08:00 window. Saturday is a work day (32.1 kWh), Sunday a day off (5.4 kWh).
const EARLY = { startMin: 0, durationMin: 8 * 60 };
const trip = { packKwh: 124.5, dailyKwh: 32.1, window: EARLY, minAmps: 8, maxAmps: 48, limitPct: 70,
  override: { targetPct: 37, byMs: at('2026-11-16T08:55:00-08:00') } };
const useByWeekday = (ms: number) => [5.4, 32.1, 32.1, 32.1, 32.1, 32.1, 32.1][new Date(ms).getDay()];

test('overridePlan: SoC above the target pays for driving before the deadline', () => {
  const p = overridePlan({ ...trip, nowMs: at('2026-11-13T23:13:00-08:00'), socPct: 44.1 })!;
  assert.equal(p.windows, 3);
  // 2 days and 47 minutes of 32.1 kWh driving, less the 7.1% above the target
  const drive = 32.1 * (2 + 47 / (16 * 60));
  assert.ok(Math.abs(p.needKwh - (drive - 7.1 / 100 * 124.5 / 0.9)) < 1e-9, String(p.needKwh));
  assert.equal(p.amps, 10);          // 12 when the surplus was ignored (14 with the old 50% floor)
  assert.equal(p.raiseLimitTo, null);
  // Far above the target with little driving left: nothing to charge, minimum amps
  const full = overridePlan({ ...base, override: { targetPct: 60, byMs: at('2026-11-11T07:00:00-08:00') },
    nowMs: at('2026-11-09T22:00:00-08:00'), socPct: 90 })!;
  assert.equal(full.needKwh, 0);
  assert.equal(full.amps, 6);
});

test('overridePlan: no window left before a later departure is reachable when SoC already covers it', () => {
  // The 08:15 check: window over, departure 11:37 the same morning, SoC 48.1% against 46.6%.
  const o = { targetPct: 46.6, byMs: at('2026-12-03T11:37:00-08:00') };
  const p = overridePlan({ ...trip, override: o, nowMs: at('2026-12-03T08:13:00-08:00'), socPct: 48.1 })!;
  assert.equal(p.windows, 0);
  assert.equal(p.needKwh, 0);
  assert.equal(p.feasible, true);
  assert.equal(p.reachablePct, 46.6);
  assert.equal(p.amps, 8);
  // Exactly at the target: still nothing to add.
  assert.equal(overridePlan({ ...trip, override: o, nowMs: at('2026-12-03T08:13:00-08:00'), socPct: 46.6 })!.feasible, true);
  // Below it with no window left: unreachable, and it reaches only the SoC it has.
  const short = overridePlan({ ...trip, override: o, nowMs: at('2026-12-03T08:13:00-08:00'), socPct: 40 })!;
  assert.equal(short.feasible, false);
  assert.equal(short.reachablePct, 40);
});

test('overridePlan: each day counts its own use, and amps do not climb through the window', () => {
  const first = overridePlan({ ...trip, dayKwh: useByWeekday, nowMs: at('2026-11-13T23:13:00-08:00'), socPct: 44.1 })!;
  // Friday's last 47 minutes, Saturday's work day, Sunday off
  const drive = 32.1 * 47 / (16 * 60) + 32.1 + 5.4;
  assert.ok(Math.abs(first.needKwh - (drive - 7.1 / 100 * 124.5 / 0.9)) < 1e-9, String(first.needKwh));
  assert.equal(first.amps, 8);       // 29.2 kWh over 24 h: the minimum, as the night plan wanted
  // Later in the same window, charging at 8 A (about 1.4% an hour): still the minimum, no raise mid-window
  for (const [t, soc] of [['2026-11-14T05:00:00-08:00', 51.0], ['2026-11-14T07:30:00-08:00', 54.5]] as const) {
    assert.equal(overridePlan({ ...trip, dayKwh: useByWeekday, nowMs: at(t), socPct: soc })!.amps, 8, t);
  }
  // A null or non-finite day falls back to dailyKwh
  const fallback = overridePlan({ ...trip, dayKwh: () => null, nowMs: at('2026-11-13T23:13:00-08:00'), socPct: 44.1 })!;
  assert.equal(fallback.amps, 10);
  assert.equal(overridePlan({ ...trip, dayKwh: () => NaN, nowMs: at('2026-11-13T23:13:00-08:00'), socPct: 44.1 })!.amps, 10);
});

test('dayKwhFromDays: the day\'s own need; serve day, unknown days and unknown work days left to dailyKwh', () => {
  const days = [
    { day: 14, baseNeedPct: 21.7, adj: null },
    { day: 15, baseNeedPct: 3.65, adj: null },
    { day: 16, baseNeedPct: 3.65, adj: { needPct: 16 } },
  ];
  const dayOf = (ms: number) => new Date(ms).getDate();
  const f = dayKwhFromDays(days, { kwhPerPct: 1.5, workKnown: true, serveDay: 14, dayOf });
  assert.equal(f(at('2026-11-14T12:00:00-08:00')), null);                         // serve day
  assert.ok(Math.abs(f(at('2026-11-15T12:00:00-08:00'))! - 3.65 * 1.5) < 1e-9);   // day off
  assert.equal(f(at('2026-11-16T12:00:00-08:00')), 16 * 1.5);                      // a trip day: its trip need
  assert.equal(f(at('2026-11-20T12:00:00-08:00')), null);                          // past the layer
  const unknown = dayKwhFromDays(days, { kwhPerPct: 1.5, workKnown: false, serveDay: 14, dayOf });
  assert.equal(unknown(at('2026-11-15T12:00:00-08:00')), null);
  assert.equal(dayKwhFromDays(days, { kwhPerPct: 0, workKnown: true, serveDay: 14, dayOf })(at('2026-11-15T12:00:00-08:00')), null);
});
