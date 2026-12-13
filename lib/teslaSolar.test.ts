// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/teslaSolar.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideSolarCharge, type SolarChargeInput } from './teslaSolar.ts';

const at = (h: number, m = 0) => new Date(2026, 10, 15, h, m).getTime();
const base: SolarChargeInput = {
  enabled: true, gridExportW: 3000, teslaDrawW: 0, voltage: 240, online: true, atHome: true,
  pluggedIn: true, isCharging: false, socPct: 40, limitPct: 80, currentAmps: 0,
  nightSocFloorPct: 50, nowMs: at(12), lastCommandAtMs: null,
};
const run = (o: Partial<SolarChargeInput>) => decideSolarCharge({ ...base, ...o });

test('setting off means no action, even with surplus and the night guard due', () => {
  assert.deepEqual(run({ enabled: false }), { type: 'none' });
  assert.deepEqual(run({ enabled: false, isCharging: true, nowMs: at(0, 1), socPct: 90 }), { type: 'none' });
});

test('starts when surplus covers 5 A, not below', () => {
  assert.deepEqual(run({ gridExportW: 1200 }), { type: 'start', amps: 5 });
  assert.deepEqual(run({ gridExportW: 1199 }), { type: 'none' });
});

test('stops when surplus drops under 5 A while charging', () => {
  assert.deepEqual(run({ isCharging: true, currentAmps: 10, teslaDrawW: 2400, gridExportW: -1300 }), { type: 'stop', reason: 'surplus' });
});

test('car draw is added back so steady state does not oscillate', () => {
  // charging at 10 A (2400 W), export 600 W => 3000 W available => 12 A target
  assert.deepEqual(run({ isCharging: true, currentAmps: 10, teslaDrawW: 2400, gridExportW: 600 }), { type: 'set_amps', amps: 12 });
  // export 0 while charging at 10 A => target 10 A => no change
  assert.deepEqual(run({ isCharging: true, currentAmps: 10, teslaDrawW: 2400, gridExportW: 0 }), { type: 'none' });
});

test('amp steps need 2 A, 32 A cap, 240 V fallback and reported voltage', () => {
  const ch = { isCharging: true, teslaDrawW: 0, currentAmps: 10 };
  assert.deepEqual(run({ ...ch, gridExportW: 11 * 240 }), { type: 'none' });
  assert.deepEqual(run({ ...ch, gridExportW: 12 * 240 }), { type: 'set_amps', amps: 12 });
  assert.deepEqual(run({ ...ch, gridExportW: 20000 }), { type: 'set_amps', amps: 32 });
  assert.deepEqual(run({ ...ch, gridExportW: 20000, currentAmps: 31 }), { type: 'none' });
  assert.deepEqual(run({ voltage: null, gridExportW: 2400 }), { type: 'start', amps: 10 });
  assert.deepEqual(run({ voltage: 200, gridExportW: 2400 }), { type: 'start', amps: 12 });
});

test('rate limit: no command within 5 minutes of the last', () => {
  const now = base.nowMs;
  assert.deepEqual(run({ lastCommandAtMs: now - 4 * 60_000 }), { type: 'none' });
  assert.deepEqual(run({ lastCommandAtMs: now - 5 * 60_000 }), { type: 'start', amps: 12 });
  assert.deepEqual(run({ isCharging: true, currentAmps: 10, gridExportW: -5000, lastCommandAtMs: now - 60_000 }), { type: 'none' });
});

test('no action when offline, away, unplugged, at limit, or at night', () => {
  assert.deepEqual(run({ online: false }), { type: 'none' });
  assert.deepEqual(run({ atHome: false }), { type: 'none' });
  assert.deepEqual(run({ atHome: null }), { type: 'none' });
  assert.deepEqual(run({ pluggedIn: false }), { type: 'none' });
  assert.deepEqual(run({ socPct: 80 }), { type: 'none' });
  assert.deepEqual(run({ nowMs: at(22) }), { type: 'none' });
});

test('night guard stops at or above the floor, lets it charge below', () => {
  const n = { nowMs: at(0, 2), isCharging: true, currentAmps: 5 };
  assert.deepEqual(run({ ...n, socPct: 50 }), { type: 'stop', reason: 'night_guard' });
  assert.deepEqual(run({ ...n, socPct: 49 }), { type: 'none' });
  assert.deepEqual(run({ ...n, socPct: 90, nightSocFloorPct: 95 }), { type: 'none' });
  assert.deepEqual(run({ ...n, socPct: 60, nowMs: at(0, 30) }), { type: 'none' });
});
