// Run: node --experimental-strip-types --test lib/metricsExport.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildInfluxLines, escFieldString, escMeasurement, escTag, flatten, lineProtocol, readRawSources, type FieldValue,
} from './metricsExport.ts';

const VIN = '5YJ3E1EA3PF609276';
const OPTS = { vacationMode: false };

const SOURCES = {
  rivianRaw: {
    ts: '2026-12-04T10:19:26.627Z',
    vehicleState: {
      batteryLevel: { timeStamp: '2026-12-04T10:19:23.791Z', value: 37.6 },
      gearStatus: { timeStamp: '2026-12-04T06:47:56.904Z', value: 'park' },
      doorFrontLeftLocked: { value: 'locked' },
      cloudConnection: { isOnline: true },
      gnssLocation: { latitude: 36.0014, longitude: -115.22, timeStamp: '2026-12-04T10:19:26Z' },
      gnssSpeed: { value: 3 },
      vin: VIN,
    },
  },
  rivianState: { state: { chargePercent: 55.6, isCharging: false, lat: 36.0014, lon: -115.2204, derateReason: 'NONE',
    tirePressureFL: '', otaCurrentVersion: '2026.42.0', accessToken: 'secret-token' }, fetchedAt: 1796400674640 },
  teslaState: {
    state: {
      chargePercent: 99.8, chargingState: '5', lat: 36.00145, lon: -115.220445, rangeMi: 255,
      raw: { id: 1, user_id: 2, vehicle_id: 3, vin: VIN, id_s: '1', state: 'online',
        charge_state: { battery_level: 87, charging_state: 'Charging', charge_port_door_open: true },
        vehicle_state: { vehicle_name: 'Car', car_version: '2026.38.6', df: 0, media_info: { now_playing_title: 'x' } } },
      locatedAtHome: true,
    },
    fetchedAt: 1796400674640, source: 'telemetry',
  },
  parallax: { powerKw: 4.8, chargingStateEnum: 1, updatedAt: 1796410830482 },
  lastStatus: {
    vehicles: [
      { id: 'rivian', name: 'Midknight', connected: true, atHome: true, parallaxPowerKw: null, state: { chargePercent: 1 } },
      { id: 'tesla', name: 'Tesla', connected: true, atHome: false, state: { raw: { vin: VIN } } },
    ],
    wallConnectors: [{ side: 'LEFT', vehicleName: 'Midknight', vitals: { currentA: 0, online: true }, sessionKwh: 39.3 }],
    weather: { temp: 54, condition: 'Few clouds' },
    streamUrl: 'rtsp://10.0.6.58:33683/7',
    teslaConnected: true,
    flags: { teslaReauthReason: null, rivianDerateActive: false },
  },
};

test('escaping of measurement, tag, field key and string values', () => {
  assert.equal(escMeasurement('a b,c'), 'a\\ b\\,c');
  assert.equal(escTag('a b,c=d'), 'a\\ b\\,c\\=d');
  assert.equal(escTag('a\\'), 'a');
  assert.equal(escFieldString('he said "hi"\\ok\nnext'), '"he said \\"hi\\"\\\\ok next"');
  const line = lineProtocol('m x', { 'k,1': 'v 2=3' }, new Map([['f k', 'a"b']]));
  assert.equal(line, 'm\\ x,k\\,1=v\\ 2\\=3 f\\ k="a\\"b"');
  assert.equal(lineProtocol('m', {}, new Map()), null);
});

test('numbers are floats (no i suffix), booleans are bools, enums are strings', () => {
  const f = flatten({ a: 55, b: 1.5, c: true, d: false, e: 'park', gearStatus: 'park', n: NaN, inf: Infinity }, OPTS);
  assert.equal(f.get('a'), 55);
  assert.equal(f.get('b'), 1.5);
  assert.equal(f.get('c'), true);
  assert.equal(f.get('d'), false);
  assert.equal(f.get('gearStatus'), 'park');
  assert.ok(!f.has('e'), 'free-form strings dropped');
  assert.ok(!f.has('n') && !f.has('inf'));
  const line = lineProtocol('m', {}, new Map<string, FieldValue>([['x', 55], ['y', true], ['z', 'park']]));
  assert.equal(line, 'm x=55,y=true,z="park"');
  assert.ok(!/\di[ ,]/.test(line!), 'no integer suffix');
});

test('ISO timestamps become epoch ms; arrays, nulls and long strings skipped', () => {
  const f = flatten({ ts: '2026-12-04T10:19:26.627Z', arr: [1, 2], nul: null, otaStatus: 'x'.repeat(200), empty: {} }, OPTS);
  assert.equal(f.get('ts'), Date.parse('2026-12-04T10:19:26.627Z'));
  assert.deepEqual([...f.keys()], ['ts']);
});

test('VIN, ids, names, lat/lon and tokens never appear, in either mode', () => {
  for (const vacationMode of [false, true]) {
    const out = buildInfluxLines(SOURCES, { vacationMode });
    assert.ok(out.length > 0);
    for (const bad of [VIN, 'Midknight', 'secret-token', 'rtsp', '36.00', '115.22', 'user_id', 'vehicle_id', 'id_s',
      'vehicle_name', 'lat=', 'lon=', 'latitude', 'longitude', 'gnss', 'accessToken', 'now_playing_title', 'streamUrl']) {
      assert.ok(!out.includes(bad), `"${bad}" leaked (vacation=${vacationMode})`);
    }
    assert.ok(!/(^|[ ,.])(id|vin|lat|lon)=/m.test(out));
  }
});

test('location presence is dropped only in vacation mode', () => {
  assert.ok(buildInfluxLines(SOURCES, OPTS).includes('locatedAtHome=true'));
  assert.ok(buildInfluxLines(SOURCES, OPTS).includes('atHome=true'));
  const vac = buildInfluxLines(SOURCES, { vacationMode: true });
  assert.ok(!vac.includes('locatedAtHome') && !vac.includes('atHome'));
});

test('one ev_raw_ measurement per source with vehicle tags and dotted fields', () => {
  const lines = buildInfluxLines(SOURCES, OPTS).trim().split('\n');
  assert.ok(lines.every((l) => l.startsWith('ev_raw_')));
  const find = (p: string) => lines.filter((l) => l.startsWith(p));
  const rr = find('ev_raw_rivian_raw,vehicle=rivian ');
  assert.equal(rr.length, 1);
  assert.match(rr[0], /vehicleState\.batteryLevel\.value=37\.6/);
  assert.match(rr[0], /vehicleState\.gearStatus\.value="park"/);
  assert.match(rr[0], /vehicleState\.doorFrontLeftLocked\.value="locked"/);
  assert.match(rr[0], /vehicleState\.cloudConnection\.isOnline=true/);
  assert.match(rr[0], /ts=\d+/);
  const ts = find('ev_raw_tesla_state,vehicle=tesla ');
  assert.equal(ts.length, 1);
  assert.match(ts[0], /state\.raw\.charge_state\.battery_level=87/);
  assert.match(ts[0], /state\.raw\.charge_state\.charging_state="Charging"/);
  assert.match(ts[0], /state\.raw\.charge_state\.charge_port_door_open=true/);
  assert.match(ts[0], /source="telemetry"/);
  assert.equal(find('ev_raw_rivian_state,vehicle=rivian ').length, 1);
  assert.equal(find('ev_raw_parallax,vehicle=rivian ').length, 1);
  assert.equal(find('ev_raw_last_status,vehicle=rivian ').length, 1);
  assert.equal(find('ev_raw_last_status,vehicle=tesla ').length, 1);
  assert.equal(find('ev_raw_last_status,wall_connector=left ').length, 1);
  assert.equal(find('ev_raw_last_status ').length, 1); // site-wide: weather + flags
  assert.ok(!lines.some((l) => l.includes('Few clouds')), 'condition string not on allow-list as free text');
});

test('index-keyed objects (as the raw route emits for arrays) are handled the same as arrays', () => {
  const asObj = { ...SOURCES, lastStatus: { ...SOURCES.lastStatus,
    vehicles: { 0: SOURCES.lastStatus.vehicles[0], 1: SOURCES.lastStatus.vehicles[1] },
    wallConnectors: { 0: SOURCES.lastStatus.wallConnectors[0] } } };
  assert.equal(buildInfluxLines(asObj, OPTS), buildInfluxLines(SOURCES, OPTS));
});

test('stale_s is seconds since the cached snapshot timestamp (cached data only)', () => {
  const now = SOURCES.teslaState.fetchedAt + 90_000;
  const out = buildInfluxLines(SOURCES, OPTS, now);
  assert.match(out.split('\n').find((l) => l.startsWith('ev_raw_tesla_state'))!, /,stale_s=90(,|$)/);
  assert.match(out.split('\n').find((l) => l.startsWith('ev_raw_rivian_state'))!, /stale_s=\d+/);
  const solo = buildInfluxLines({ teslaState: { state: { chargePercent: 1 } } }, OPTS, now);
  assert.ok(!solo.includes('stale_s'), 'no timestamp, no stale_s');
});

test('extra sources: positions, places and identity are dropped, scalars kept', () => {
  const extra = {
    rivianPush: { updatedAt: 1796400000000, source: 'ws', vehicleState: { batteryLevel: { value: 50 }, gnssLocation: { latitude: 1, longitude: 2 } } },
    telemetryHealth: { syncedOk: true, limitReached: false, checkedAt: 1796400000000, reason: 'frames-fresh', silenceMs: 5 },
    sessionFlags: { tesla_reauth_required: { at: 5, reason: 'x' }, tesla_api_forbidden: { at: 6, status: 403, body: 'blob' } },
    rivianDriveState: { lastParked: { ms: 9, soc: 40, odometerMi: 100, atHome: true, tempF: 50, cell: '8928308280fffff' }, open: null, skipUntilPark: false },
    forecastSwitch: { off: false, sinceMs: null, untilMs: null },
  };
  const out = buildInfluxLines(extra, OPTS, 1796400060000);
  assert.match(out, /ev_raw_rivian_push,vehicle=rivian .*vehicleState\.batteryLevel\.value=50/);
  assert.match(out, /ev_raw_tesla_telemetry_health,vehicle=tesla .*syncedOk=true.*stale_s=60/);
  assert.match(out, /ev_raw_session_flags tesla_reauth_required\.at=5,tesla_api_forbidden\.at=6,tesla_api_forbidden\.status=403\n/);
  assert.match(out, /ev_raw_rivian_drive_state,vehicle=rivian lastParked\.ms=9,lastParked\.soc=40,lastParked\.odometerMi=100,lastParked\.atHome=true,lastParked\.tempF=50,skipUntilPark=false/);
  assert.match(out, /ev_raw_forecast_switch off=false/);
  assert.ok(!/cell|8928308|latitude|gnss|blob/.test(out));
});

test('a field named source is renamed so it cannot clash with the source tag', () => {
  const out = buildInfluxLines(SOURCES, OPTS);
  const l = out.split('\n').find((x) => x.startsWith('ev_raw_tesla_state'))!;
  assert.match(l, /data_source="telemetry"/);
  assert.ok(!/[ ,]source=/.test(l));
});

test('cold cache gives an empty body (route answers 204)', () => {
  assert.equal(buildInfluxLines({ rivianRaw: null, rivianState: null, teslaState: null, parallax: null, lastStatus: null }, OPTS), '');
  assert.equal(buildInfluxLines({}, OPTS), '');
  const dir = mkdtempSync(join(tmpdir(), 'evx-'));
  const empty = readRawSources(dir);
  assert.equal(buildInfluxLines(empty, OPTS), '');
  writeFileSync(join(dir, 'parallax.json'), '{}');
  writeFileSync(join(dir, 'rivian-parallax.json'), JSON.stringify({ powerKw: 2 }));
  assert.match(buildInfluxLines(readRawSources(dir), OPTS), /^ev_raw_parallax,vehicle=rivian powerKw=2\n$/);
});
