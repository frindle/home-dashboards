import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadNveStatus, nextDate, parseStatusCsv, statusQuery, summarize } from './nveStatus.ts';

const CSV = [
  ',result,table,_time,which',
  ',_result,0,2025-01-01T08:00:00Z,first',
  ',_result,0,2026-11-29T07:45:00Z,last',
  '',
].join('\r\n');

test('parseStatusCsv reads the first and last instants', () => {
  assert.deepEqual(parseStatusCsv(CSV), { first: Date.parse('2025-01-01T08:00:00Z'), last: Date.parse('2026-11-29T07:45:00Z') });
  assert.deepEqual(parseStatusCsv(''), { first: null, last: null });
});

test('a day that reaches 23:45 local is complete: the next request starts the day after', () => {
  const s = summarize(Date.parse('2025-01-01T08:00:00Z'), Date.parse('2026-11-29T07:45:00Z'));
  assert.deepEqual(s, { first: '2025-01-01', last: '2026-11-28', lastAt: '2026-11-29T07:45:00.000Z', complete: true, nextFrom: '2026-11-29' });
});

test('a day cut short is requested again', () => {
  const s = summarize(null, Date.parse('2026-11-28T20:00:00Z')); // 12:00 local
  assert.equal(s.last, '2026-11-28');
  assert.equal(s.complete, false);
  assert.equal(s.nextFrom, '2026-11-28');
  assert.equal(s.first, null);
});

test('summer time: 23:45 PDT is 06:45 UTC the next day', () => {
  const s = summarize(null, Date.parse('2026-08-31T06:45:00Z'));
  assert.equal(s.last, '2026-08-30');
  assert.equal(s.nextFrom, '2026-08-31');
});

test('no data: everything null', () => {
  assert.deepEqual(summarize(null, null), { first: null, last: null, lastAt: null, complete: false, nextFrom: null });
});

test('nextDate crosses month, year and DST days by calendar', () => {
  assert.equal(nextDate('2026-11-30'), '2026-12-01');
  assert.equal(nextDate('2026-12-31'), '2027-01-01');
  assert.equal(nextDate('2026-11-01'), '2026-11-02');
  assert.equal(nextDate('2028-02-28'), '2028-02-29');
});

test('statusQuery filters the interval measurement in the given bucket', () => {
  const q = statusQuery('ev&b');
  assert.ok(q.includes('from(bucket: "ev&b")'));
  assert.ok(q.includes('r._measurement == "nve_interval"'));
  assert.ok(q.includes('set(key: "which", value: "last")'));
});

const ENV = { INFLUX_URL: 'http://influx:8086/', INFLUX_TOKEN: 'tok', INFLUX_ORG: 'home org', INFLUX_BUCKET: 'metrics' };

test('loadNveStatus posts the query to /api/v2/query with the token', async () => {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const s = await loadNveStatus(ENV, async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { ok: true, status: 200, text: async () => CSV };
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://influx:8086/api/v2/query?org=home%20org');
  assert.equal(calls[0].headers.Authorization, 'Token tok');
  assert.ok(calls[0].body.includes('from(bucket: "metrics")'));
  assert.equal(s?.last, '2026-11-28');
});

test('loadNveStatus: not configured is null; an HTTP error throws without the token', async () => {
  assert.equal(await loadNveStatus({}, async () => { throw new Error('no call'); }), null);
  await assert.rejects(
    loadNveStatus(ENV, async () => ({ ok: false, status: 401, text: async () => '' })),
    (e: Error) => e.message === 'influx query HTTP 401' && !e.message.includes('tok'),
  );
});
