// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/escalationReport.test.ts
// Characterization of the escalation wiring: what is posted (shape only), and that nothing is posted when off.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { codeErrorName, resetReporters } from './escalationReport.ts';
import { syncForecastCalendar, type FetchLike, type SyncDeps } from './forecastCalSync.ts';
import { createAccumulator, createNveFileParser } from './nveImport.ts';
import { parseEnergyBody } from './solaredgeFeed.ts';

type Post = { url: string; body: Record<string, unknown> };
const realFetch = globalThis.fetch;
let posts: Post[] = [];
const ON = { ESCALATION_QUEUE_URL: 'https://queue.example.com', ESCALATION_QUEUE_TOKEN: 'tok', ESCALATION_REPO: 'owner/repo' };
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  posts = [];
  resetReporters();
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 201 };
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; for (const k of Object.keys(ON)) delete process.env[k]; resetReporters(); });

const res = (status: number, body = '') => ({ ok: status < 300, status, text: async () => body, headers: { get: () => null } });
const ENV = { FORECAST_CAL_URL: 'https://nc.example.com/remote.php/dav/calendars/sample/forecast/', FORECAST_CAL_USER: 'sample', FORECAST_CAL_PASSWORD: 'pw' };
function deps(fetchImpl: FetchLike, over: Partial<SyncDeps> = {}): SyncDeps {
  return {
    env: ENV, fetchImpl, nowMs: Date.parse('2026-11-12T20:00:00Z'), buildWant: async () => [],
    setNeed: async () => {}, forcePlan: async () => {}, readState: async () => ({ days: {} }), writeState: async () => {}, ...over,
  };
}

test('off: nothing is posted and the sync result is unchanged', async () => {
  const r = await syncForecastCalendar(deps(async () => res(200, '<html><body>Sample secret</body></html>')));
  await tick();
  assert.equal(posts.length, 0);
  assert.equal(r.status, 'ok');
});

test('calendar-fetch: a 200 that is not multistatus posts the tag shape only', async () => {
  Object.assign(process.env, ON);
  await syncForecastCalendar(deps(async () => res(200, '<html><body><p class="x">Sample secret 555</p></body></html>')));
  await tick();
  assert.equal(posts.length, 1);
  const b = posts[0].body;
  assert.equal(posts[0].url, 'https://queue.example.com/api/escalations');
  assert.equal(b.component, 'calendar-fetch'); assert.equal(b.error_class, 'schema'); assert.equal(b.signal, 'report-not-multistatus');
  assert.ok(!JSON.stringify(b).includes('secret'));
});

test('calendar-fetch: a TypeError in the sync is reported, a network TypeError is not', async () => {
  Object.assign(process.env, ON);
  const ok = async () => res(207, '<d:multistatus xmlns:d="DAV:"></d:multistatus>');
  await syncForecastCalendar(deps(ok, { buildWant: async () => { throw new TypeError("Cannot read properties of undefined (reading 'Sample')"); } }));
  await tick();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.error_class, 'logic');
  assert.ok(!JSON.stringify(posts[0].body).includes('Sample'));
  posts = [];
  await syncForecastCalendar(deps(ok, { buildWant: async () => { throw new TypeError('fetch failed'); } }));
  await tick();
  assert.equal(posts.length, 0);
  assert.equal(codeErrorName(Object.assign(new Error('x'), { name: 'TimeoutError' })), null);
});

test('nve-import: an unrecognised header is reported with unknown words masked', () => {
  Object.assign(process.env, ON);
  const p = createNveFileParser(createAccumulator());
  assert.throws(() => { p.push('Account Holder,Sample Street,Usage Zed\n1,2,3\n'); p.end(); }, /header not recognised/);
  return tick().then(() => {
    assert.equal(posts.length, 1);
    const b = posts[0].body;
    assert.equal(b.component, 'nve-import'); assert.equal(b.signal, 'header-not-recognised');
    assert.ok(!JSON.stringify(b).includes('Street'));
  });
});

test('solaredge-feed: a body that is not the expected object is reported by keys only', () => {
  Object.assign(process.env, ON);
  assert.throws(() => parseEnergyBody("{ 'other': 'Sample secret' }"));
  return tick().then(() => {
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.component, 'solaredge-feed');
    assert.ok(!JSON.stringify(posts[0].body).includes('secret'));
  });
});

test('solaredge-feed: a good body parses and posts nothing', async () => {
  Object.assign(process.env, ON);
  const r = parseEnergyBody("{ reportersData: { 't1': { 'a': [ { key: 1, value: '100' } ] }, 't2': { 'a': [ { key: 2, value: '300' } ] } } }");
  assert.equal(r.acPowerW, 1200);
  await tick();
  assert.equal(posts.length, 0);
});
