// Run: TZ=America/Los_Angeles node --experimental-strip-types --test lib/jeep.test.ts
// Every test uses a fake fetch (globalThis.fetch, which loggedFetch calls) and
// a throwaway KEYS_DIR: nothing here can reach Stellantis, Gigya or AWS.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sigv4, jeepLogin, fetchJeepStatus, parseJeepStatus, refreshJeepIfDue, jeepForDashboard, jeepConnected, REFRESH_INTERVAL_MS } from './jeep.ts';
import { readFlags } from './sessionFlags.ts';

const EMAIL = 'user@example.com';
const PASSWORD = 'fake-Pass-123';
const VIN = '1TESTVIN000000000';
const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
const HOUR = 3_600_000;

// ── harness ────────────────────────────────────────────────────────────────

interface Call { method: string; url: string; body: string; headers: Record<string, string> }
let calls: Call[];
let routes: (c: Call) => unknown; // return a Response, a plain object (200 JSON) or {status}
let dir: string;
const realFetch = globalThis.fetch;

const json = (o: unknown, status = 200, h: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status, headers: h });

function happyRoutes(opts: { services?: unknown[]; status?: Record<string, unknown>; cognitoExpiry?: number } = {}) {
  const status = opts.status ?? {};
  return (c: Call): Response => {
    const u = new URL(c.url);
    if (u.pathname.endsWith('accounts.webSdkBootstrap')) return json({ statusCode: 200, errorCode: 0 }, 200, { 'set-cookie': 'gmid=abc; Path=/; HttpOnly' });
    if (u.pathname.endsWith('accounts.login')) return json({ statusCode: 200, errorCode: 0, UID: 'uid-1', sessionInfo: { login_token: 'LOGINTOKEN' } });
    if (u.pathname.endsWith('accounts.getJWT')) return json({ statusCode: 200, errorCode: 0, id_token: 'IDTOKEN' });
    if (u.host.startsWith('authz.')) return json({ Token: 'COGTOKEN', IdentityId: 'us-east-1:ident' });
    if (u.host.startsWith('cognito-identity.')) {
      return json({ Credentials: { AccessKeyId: 'ASIAFAKE', SecretKey: 'SECRETFAKE', SessionToken: 'SESSIONFAKE', Expiration: (opts.cognitoExpiry ?? T0 + HOUR) / 1000 } });
    }
    if (u.pathname === '/v4/accounts/uid-1/vehicles/') return json({ vehicles: [{ vin: VIN, services: opts.services ?? [] }] });
    const m = u.pathname.match(/^\/(v\d)\/accounts\/uid-1\/vehicles\/[^/]+\/status\/?$/);
    if (m) return json(status[m[1]] ?? {});
    return json({}, 404);
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jeep-test-'));
  process.env.KEYS_DIR = dir;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ vehicles: { jeep: { email: EMAIL, password: PASSWORD } } }));
  calls = [];
  routes = happyRoutes();
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const c: Call = { method: init.method ?? 'GET', url: String(input), body: String(init.body ?? ''), headers: init.headers as Record<string, string> };
    calls.push(c);
    const r = routes(c);
    return r instanceof Response ? r : json(r);
  }) as typeof fetch;
});
test.after(() => { globalThis.fetch = realFetch; });

const statusCalls = () => calls.filter(c => /\/status\/?$/.test(new URL(c.url).pathname)).map(c => new URL(c.url).pathname.split('/')[1]);
const loginCalls = () => calls.filter(c => new URL(c.url).pathname.endsWith('accounts.webSdkBootstrap')).length;

// py-uconnect status_ice.json shape, fake values
function ice(over: Record<string, unknown> = {}) {
  return {
    timestamp: 1738661000000,
    vehicleInfo: {
      fuel: { distanceToEmpty: { unit: 'mi', value: '410' }, fuelAmountLevel: 52.5, isFuelLevelLow: false },
      odometer: { odometer: { unit: 'mi', value: '12000.4' } },
    },
    evInfo: { ignitionStatus: 'ON' },
    ...over,
  };
}

// ── (a) SigV4 against the AWS signing test suite ───────────────────────────
// awslabs/aws-c-auth tests/aws-signing-test-suite/v4/<case>/{context.json,header-signed-request.txt}

const AWS = { accessKeyId: 'AKIDEXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const AWS_NOW = new Date('2015-08-30T12:36:00Z');

test('sigv4: get-vanilla-with-session-token', () => {
  const token = '6e86291e8372ff2a2260956d9b8aae1d763fbf315fa00fa31553b73ebf194267';
  const h = sigv4('GET', 'https://example.amazonaws.com/', {}, '', { ...AWS, sessionToken: token }, 'us-east-1', 'service', AWS_NOW);
  assert.equal(h['X-Amz-Date'], '20150830T123600Z');
  assert.equal(h['X-Amz-Security-Token'], token);
  assert.equal(h.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=07ec1639c89043aa0e3e2de82b96708f198cceab042d4a97044c66dd9f74e7f8');
});

test('sigv4: get-vanilla-query-order-key-case sorts the query', () => {
  const h = sigv4('GET', 'https://example.amazonaws.com/?Param2=value2&Param1=value1', {}, '', AWS, 'us-east-1', 'service', AWS_NOW);
  assert.equal(h.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
});

// ── (b) login sequence ─────────────────────────────────────────────────────

test('login: bootstrap, login, getJWT, token exchange, Cognito; password only in one POST body', async () => {
  const t = await jeepLogin(EMAIL, PASSWORD, T0);
  assert.deepEqual(calls.map(c => `${c.method} ${new URL(c.url).host}${new URL(c.url).pathname}`), [
    'GET login-us.jeep.com/accounts.webSdkBootstrap',
    'POST login-us.jeep.com/accounts.login',
    'POST login-us.jeep.com/accounts.getJWT',
    'POST authz.sdpr-02.fcagcv.com/v2/cognito/identity/token',
    'POST cognito-identity.us-east-1.amazonaws.com/',
  ]);
  for (const c of calls) {
    assert.ok(!c.url.includes(PASSWORD) && !c.url.includes(encodeURIComponent(PASSWORD)), 'password in a URL');
    assert.ok(!c.url.includes(EMAIL) && !c.url.includes('LOGINTOKEN') && !c.url.includes('IDTOKEN'), 'secret in a URL');
  }
  assert.deepEqual(calls.filter(c => c.body.includes(encodeURIComponent(PASSWORD))).map(c => new URL(c.url).pathname), ['/accounts.login']);
  assert.equal(calls[0].url.includes('?'), true);
  assert.equal(calls[1].headers.Cookie, 'gmid=abc'); // Gigya cookies carry over
  assert.match(calls[2].body, /login_token=LOGINTOKEN/);
  assert.deepEqual(JSON.parse(calls[3].body), { gigya_token: 'IDTOKEN' });
  assert.equal(t.uid, 'uid-1');
  assert.equal(t.accessKeyId, 'ASIAFAKE');
  assert.equal(t.expiresAt, T0 + HOUR);
});

test('apiLog: no password, tokens, AWS keys or VIN end up in api-calls.jsonl', async () => {
  await fetchJeepStatus(EMAIL, PASSWORD, T0);
  await new Promise(r => setTimeout(r, 100)); // logApiCall is fire-and-forget
  const log = readFileSync(join(dir, 'api-calls.jsonl'), 'utf-8');
  assert.match(log, /"provider":"jeep"/);
  for (const secret of [PASSWORD, EMAIL, VIN, 'uid-1', 'LOGINTOKEN', 'IDTOKEN', 'COGTOKEN', 'ASIAFAKE', 'SECRETFAKE', 'SESSIONFAKE']) {
    assert.ok(!log.includes(secret), `${secret} leaked into the api log`);
  }
});

// ── (c) status mapping ─────────────────────────────────────────────────────

test('parseJeepStatus: ICE fields, strings parsed, km converted to miles', () => {
  assert.deepEqual(parseJeepStatus(ice()), { fuelPct: 52.5, rangeMi: 410, odometerMi: 12000.4, fuelLow: false, updatedAt: 1738661000000, noData: false });
  const km = parseJeepStatus(ice({
    vehicleInfo: {
      fuel: { distanceToEmpty: { unit: 'km', value: '660' }, fuelAmountLevel: '8', isFuelLevelLow: 'true' },
      odometer: { odometer: { unit: 'km', value: '19312.128' } },
    },
  }));
  assert.equal(km.rangeMi, 410.1);
  assert.equal(km.odometerMi, 12000);
  assert.equal(km.fuelPct, 8);
  assert.equal(km.fuelLow, true);
});

// ── (d) all-null is "no data", never zeros ─────────────────────────────────

test('parseJeepStatus: an all-null status is noData, not zeros', () => {
  const nulls = {
    timestamp: 1738661000000,
    vehicleInfo: {
      fuel: { distanceToEmpty: { unit: null, value: null }, fuelAmountLevel: null, isFuelLevelLow: null },
      odometer: { odometer: { unit: null, value: null } },
    },
  };
  for (const raw of [nulls, {}, null, { vehicleInfo: 'null' }]) {
    const s = parseJeepStatus(raw);
    assert.equal(s.noData, true);
    assert.equal(s.fuelPct, null); assert.equal(s.rangeMi, null); assert.equal(s.odometerMi, null); assert.equal(s.fuelLow, null);
  }
  assert.equal(parseJeepStatus(ice({ vehicleInfo: { fuel: { fuelAmountLevel: 0 } } })).fuelPct, 0); // a real 0 stays
});

// ── (e) status endpoint version ────────────────────────────────────────────

const CPCOOP = [{ service: 'CPCOOP', serviceEnabled: true, vehicleCapable: true }];

test('status: v4 with CPCOOP, v3 otherwise', async () => {
  routes = happyRoutes({ services: CPCOOP, status: { v4: ice() } });
  assert.equal((await fetchJeepStatus(EMAIL, PASSWORD, T0)).fuelPct, 52.5);
  assert.deepEqual(statusCalls(), ['v4']);

  calls = [];
  routes = happyRoutes({ services: [{ service: 'CPCOOP', serviceEnabled: false, vehicleCapable: true }], status: { v3: ice() } });
  await fetchJeepStatus(EMAIL, PASSWORD, T0);
  assert.deepEqual(statusCalls(), ['v3']);
});

test('status: v2 when v3 comes back empty, v3 kept when v2 is empty too', async () => {
  routes = happyRoutes({ status: { v3: {}, v2: ice() } });
  assert.equal((await fetchJeepStatus(EMAIL, PASSWORD, T0)).fuelPct, 52.5);
  assert.deepEqual(statusCalls(), ['v3', 'v2']);
  assert.ok(calls.at(-1)!.url.endsWith('/status')); // v2 has no trailing slash

  calls = [];
  routes = happyRoutes({ status: { v3: {}, v2: {} } });
  assert.equal((await fetchJeepStatus(EMAIL, PASSWORD, T0)).noData, true);
  assert.deepEqual(statusCalls(), ['v3', 'v2']);
});

test('status: v3 404 falls back to v4; v2 403 is not an auth failure', async () => {
  const ok = happyRoutes({ status: { v4: ice() } });
  routes = c => (/\/v3\/.*\/status\//.test(c.url) ? json({}, 404) : ok(c));
  assert.equal((await fetchJeepStatus(EMAIL, PASSWORD, T0)).fuelPct, 52.5);
  assert.deepEqual(statusCalls(), ['v3', 'v4']);

  calls = [];
  const empty = happyRoutes({ status: { v3: {} } });
  routes = c => (/\/v2\/accounts\//.test(c.url) ? json({}, 403) : empty(c));
  assert.equal((await fetchJeepStatus(EMAIL, PASSWORD, T0)).noData, true);
  assert.ok(!readFlags().jeep_reauth_required);
});

test('a failed token exchange logs in only once across polls', async () => {
  const ok = happyRoutes();
  routes = c => (c.url.includes('authz.') ? json({}, 400) : ok(c));
  await refreshJeepIfDue(T0);
  assert.ok(readFlags().jeep_reauth_required);
  await refreshJeepIfDue(T0 + 2 * REFRESH_INTERVAL_MS);
  assert.equal(loginCalls(), 1);
});

test('a 503 or a network error after login is transient: no flag, retried at the 10-minute pace', async () => {
  const ok = happyRoutes();
  routes = c => (c.url.includes('authz.') ? json({}, 503) : ok(c));
  await refreshJeepIfDue(T0);
  assert.equal(readFlags().jeep_reauth_required, undefined);
  await refreshJeepIfDue(T0 + REFRESH_INTERVAL_MS - 1);
  assert.equal(loginCalls(), 1);
  routes = c => { if (c.url.includes('authz.')) throw new TypeError('fetch failed'); return ok(c); };
  await refreshJeepIfDue(T0 + REFRESH_INTERVAL_MS);
  assert.equal(loginCalls(), 2);
  assert.equal(readFlags().jeep_reauth_required, undefined);
});

// ── (f) auth failures stop everything ──────────────────────────────────────

for (const code of [401, 403, 423]) {
  test(`HTTP ${code} on a data call sets the reauth flag and stops further calls`, async () => {
    const ok = happyRoutes({ status: { v3: ice() } });
    routes = c => (new URL(c.url).pathname.includes('/status/') ? json({}, code) : ok(c));
    await refreshJeepIfDue(T0);
    assert.ok(readFlags().jeep_reauth_required);
    assert.equal(jeepConnected(), false);
    assert.equal(jeepForDashboard()!.reauthRequired, true);
    const n = calls.length;
    await refreshJeepIfDue(T0 + 5 * HOUR);
    assert.equal(calls.length, n);
  });
}

test('a failed Gigya login sets the flag and is never retried', async () => {
  routes = c => (c.url.includes('accounts.login') ? json({ statusCode: 403, errorCode: 403042, errorMessage: 'Invalid LoginID' }) : happyRoutes()(c));
  await refreshJeepIfDue(T0);
  assert.ok(readFlags().jeep_reauth_required);
  const n = calls.length;
  assert.equal(calls.filter(c => c.url.includes('accounts.login')).length, 1);
  await refreshJeepIfDue(T0 + 2 * REFRESH_INTERVAL_MS);
  await refreshJeepIfDue(T0 + 24 * HOUR);
  assert.equal(calls.length, n);
  assert.ok(!existsSync(join(dir, 'jeep-tokens.json')));
});

// ── dashboard cache: 10-minute pacing, in-flight guard ─────────────────────

test('refresh: at most every 10 minutes, one request set at a time, never throws', async () => {
  routes = happyRoutes({ status: { v3: ice() } });
  await Promise.all([refreshJeepIfDue(T0), refreshJeepIfDue(T0)]);
  assert.deepEqual(statusCalls(), ['v3']);
  await refreshJeepIfDue(T0 + REFRESH_INTERVAL_MS - 1);
  assert.deepEqual(statusCalls(), ['v3']);
  await refreshJeepIfDue(T0 + REFRESH_INTERVAL_MS);
  assert.deepEqual(statusCalls(), ['v3', 'v3']);
  assert.equal(jeepForDashboard()!.status!.fuelPct, 52.5);

  // a 500 keeps the last status and still waits the full interval
  routes = c => (c.url.includes('/status/') ? json({}, 500) : happyRoutes()(c));
  await refreshJeepIfDue(T0 + 2 * REFRESH_INTERVAL_MS);
  assert.equal(jeepForDashboard()!.status!.fuelPct, 52.5);
  const n = calls.length;
  await refreshJeepIfDue(T0 + 2 * REFRESH_INTERVAL_MS + 1000);
  assert.equal(calls.length, n);
  assert.equal(readFlags().jeep_reauth_required, undefined);
});

test('dashboard: nothing when no Jeep is configured', () => {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ vehicles: { jeep: { email: '', password: '' } } }));
  assert.equal(jeepForDashboard(), null);
  assert.equal(calls.length, 0);
});

// ── (g) token reuse and refresh ────────────────────────────────────────────

test('tokens are reused until 5 minutes before expiry, then refreshed', async () => {
  routes = happyRoutes({ status: { v3: ice() } });
  await fetchJeepStatus(EMAIL, PASSWORD, T0);
  await fetchJeepStatus(EMAIL, PASSWORD, T0 + 10 * 60_000);
  await fetchJeepStatus(EMAIL, PASSWORD, T0 + HOUR - 5 * 60_000 - 1);
  assert.equal(loginCalls(), 1);
  assert.ok(existsSync(join(dir, 'jeep-tokens.json')));

  routes = happyRoutes({ status: { v3: ice() }, cognitoExpiry: T0 + 2 * HOUR });
  await fetchJeepStatus(EMAIL, PASSWORD, T0 + HOUR - 5 * 60_000 + 1);
  assert.equal(loginCalls(), 2);
  assert.equal(JSON.parse(readFileSync(join(dir, 'jeep-tokens.json'), 'utf-8')).expiresAt, T0 + 2 * HOUR);
});

test('data calls are SigV4-signed for execute-api in us-east-1 with the session token', async () => {
  routes = happyRoutes({ status: { v3: ice() } });
  await fetchJeepStatus(EMAIL, PASSWORD, T0);
  const data = calls.filter(c => new URL(c.url).host.startsWith('channels.'));
  assert.equal(data.length, 2); // vehicle list + v3 status
  for (const c of data) {
    assert.match(c.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=ASIAFAKE\/20260105\/us-east-1\/execute-api\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    assert.equal(c.headers['X-Amz-Security-Token'], 'SESSIONFAKE');
  }
});
