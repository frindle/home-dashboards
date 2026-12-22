// Read-only gas Jeep (US) status from Stellantis Uconnect: fuel %, range,
// odometer, low-fuel flag and when the car last reported. No remote commands,
// no PIN, no location.
//
// Ported from py-uconnect (https://github.com/hass-uconnect/py-uconnect,
// commit 9e5297b8dc8b, Apache-2.0): auth.py (Gigya login -> Cognito identity ->
// temporary AWS credentials), sigv4.py (request signing), api.py (vehicle list
// and status endpoints), models.py (ICE status parsing) and the JEEP_US brand
// constants from brands.py. Changed: rewritten in TypeScript and cut down to
// read-only gas status (license text: licenses/py-uconnect-LICENSE). The two
// keys below are the public web-portal client keys published there, not
// account secrets.
//
// The status is a cloud snapshot that can be hours old. Nothing here wakes the
// car (no deep refresh), and the API is called at most every 10 minutes.
import { createHash, createHmac, randomUUID } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { loggedFetch } from './apiLog.ts';
import { readConfig, atomicWriteFileSync } from './config.ts';
import { readFlags, markJeepReauthRequired } from './sessionFlags.ts';

const REGION = 'us-east-1';
const LOGIN_URL = 'https://login-us.jeep.com';
const LOGIN_API_KEY = '3_5qxvrevRPG7--nEXe6huWdVvF5kV7bmmJcyLdaTJ8A45XUYpaR398QNeHkd7EB1X';
const TOKEN_URL = 'https://authz.sdpr-02.fcagcv.com/v2/cognito/identity/token';
const API_URL = 'https://channels.sdpr-02.fcagcv.com';
// Public client key from py-uconnect (see the header), not an account secret.
// nosemgrep
const API_KEY = 'OgNqp2eAv84oZvMrXPIzP8mR8a6d9bVm1aaH9LqU';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const REFRESH_INTERVAL_MS = 10 * 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000; // renew AWS credentials this long before they expire
const TIMEOUT_MS = 30_000;
const KM_PER_MI = 1.609344;

// ── SigV4 (sigv4.py): host and every x-amz-* header are signed ─────────────

export interface AwsCreds { accessKeyId: string; secretKey: string; sessionToken?: string }

const hmac = (key: string | Buffer, msg: string) => createHmac('sha256', key).update(msg).digest();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// Returns the headers to add: X-Amz-Date, Authorization and X-Amz-Security-Token.
export function sigv4(
  method: string, url: string, headers: Record<string, string>, body: string,
  c: AwsCreds, region: string, service: string, now: Date,
): Record<string, string> {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const stamp = amzDate.slice(0, 8);
  const added: Record<string, string> = { 'X-Amz-Date': amzDate };
  if (c.sessionToken) added['X-Amz-Security-Token'] = c.sessionToken;
  const signed: Record<string, string> = { host: u.host };
  for (const [k, v] of Object.entries({ ...headers, ...added })) {
    if (k.toLowerCase().startsWith('x-amz-')) signed[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  }
  const names = Object.keys(signed).sort();
  const query = [...u.searchParams]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
  const canonical = [
    method.toUpperCase(),
    u.pathname.split('/').map(enc).join('/'),
    query,
    names.map(k => `${k}:${signed[k]}\n`).join(''),
    names.join(';'),
    sha(body),
  ].join('\n');
  const scope = `${stamp}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n');
  let key = hmac('AWS4' + c.secretKey, stamp);
  for (const part of [region, service, 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  added.Authorization = `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return added;
}

// ── Tokens ─────────────────────────────────────────────────────────────────

export interface JeepTokens extends AwsCreds {
  uid: string;        // Gigya account UID, part of the API paths
  sessionToken: string;
  expiresAt: number;  // ms
  savedAt: number;    // ms
}

function keysDir(): string {
  return process.env.KEYS_DIR ?? join(process.cwd(), 'keys');
}

function readJson<T>(name: 'jeep-tokens.json' | 'jeep-state.json'): T | null {
  // `name` is one of the two constant file names above, never request input.
  // nosemgrep
  const p = join(keysDir(), name);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf-8')) as T; } catch { return null; }
}

export function readJeepTokens(): JeepTokens | null {
  return readJson<JeepTokens>('jeep-tokens.json');
}

export function writeJeepTokens(t: JeepTokens): void {
  atomicWriteFileSync(join(keysDir(), 'jeep-tokens.json'), JSON.stringify(t, null, 2), 0o600);
}

export function jeepConnected(): boolean {
  return readJeepTokens() !== null && !readFlags().jeep_reauth_required;
}

// ── HTTP (everything goes through the house logging fetch) ─────────────────

export class JeepAuthError extends Error {}

export class JeepHttpError extends Error {
  status: number;
  constructor(msg: string, status: number) { super(msg); this.status = status; }
}

// Stops all further calls until the owner reconnects from the admin page.
function authFail(reason: string): never {
  const r = reason.slice(0, 160);
  markJeepReauthRequired(r);
  throw new JeepAuthError(r);
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

function apiHeaders(): Record<string, string> {
  return {
    'User-Agent': UA,
    'Content-Type': 'application/json',
    'x-clientapp-name': 'CWP',
    'x-clientapp-version': '1.0',
    'x-originator-type': 'web',
    clientrequestid: randomUUID().replace(/-/g, '').toUpperCase().slice(0, 16),
    'x-api-key': API_KEY,
    locale: 'en_us',
  };
}

// `endpoint` is only a label for api-calls.jsonl: never put the uid, VIN or a
// query string in it.
async function http(endpoint: string, url: string, init: RequestInit, authCodes = true) {
  const res = await loggedFetch('jeep', endpoint, url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  if (authCodes && (res.status === 401 || res.status === 403 || res.status === 423)) authFail(`${endpoint}: HTTP ${res.status}`);
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, cookies: res.headers.getSetCookie() };
}

// auth.py login(): Gigya bootstrap -> login -> getJWT -> token exchange ->
// Cognito credentials. No OTP. The email and password only ever go in the
// POST body of accounts.login.
export async function jeepLogin(email: string, password: string, now = Date.now()): Promise<JeepTokens> {
  let sent = false;
  try {
    return await jeepLoginSteps(email, password, now, () => { sent = true; });
  } catch (e) {
    // Once accounts.login went out, a definite rejection (a 4xx, or a 200 we
    // can't use) stops auto-retries: lockout risk. Network errors, 429 and 5xx
    // are transient and retried at the normal 10-minute pace.
    const transient = !(e instanceof JeepHttpError) || e.status === 429 || e.status >= 500;
    if (sent && !(e instanceof JeepAuthError) && !transient) authFail(String(e instanceof Error ? e.message : e));
    throw e;
  }
}

async function jeepLoginSteps(email: string, password: string, now: number, onSent: () => void): Promise<JeepTokens> {
  const jar = new Map<string, string>();
  const gigya = async (method: 'GET' | 'POST', call: string, params: Record<string, string>) => {
    const qs = new URLSearchParams(params).toString();
    const headers: Record<string, string> = { 'User-Agent': UA };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const r = method === 'GET'
      ? await http(`gigya ${call}`, `${LOGIN_URL}/${call}?${qs}`, { method, headers })
      : await http(`gigya ${call}`, `${LOGIN_URL}/${call}`, {
        method, headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs,
      });
    for (const c of r.cookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
    }
    const j = r.json;
    if (r.status !== 200 || !isObj(j)) throw new JeepHttpError(`${call}: HTTP ${r.status}`, r.status);
    if (j.statusCode !== 200 || (j.errorCode ?? 0) !== 0) authFail(`${call} failed: ${j.errorMessage} (${j.errorCode})`);
    return j;
  };
  const gp = { targetEnv: 'jssdk', loginMode: 'standard', sdk: 'js_latest', authMode: 'cookie', sdkBuild: '12234', format: 'json' };

  await gigya('GET', 'accounts.webSdkBootstrap', { apiKey: LOGIN_API_KEY });
  onSent();
  const login = await gigya('POST', 'accounts.login', {
    ...gp, APIKey: LOGIN_API_KEY, loginID: email, password, sessionExpiration: '300',
    include: 'profile,data,emails,subscriptions,preferences',
  });
  const uid = login.UID;
  const loginToken = login.sessionInfo?.login_token;
  if (typeof uid !== 'string' || typeof loginToken !== 'string') authFail('accounts.login: unexpected response');
  const jwt = await gigya('POST', 'accounts.getJWT', {
    ...gp, APIKey: LOGIN_API_KEY, login_token: loginToken,
    fields: 'profile.firstName,profile.lastName,profile.email,country,locale,data.disclaimerCodeGSDP',
  });
  if (typeof jwt.id_token !== 'string') authFail('accounts.getJWT: no id_token');

  const ex = await http('token exchange', TOKEN_URL, { method: 'POST', headers: apiHeaders(), body: JSON.stringify({ gigya_token: jwt.id_token }) });
  if (ex.status !== 200 || !isObj(ex.json) || !ex.json.Token || !ex.json.IdentityId) throw new JeepHttpError(`token exchange: HTTP ${ex.status}`, ex.status);

  const co = await http('cognito GetCredentialsForIdentity', `https://cognito-identity.${REGION}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'AWSCognitoIdentityService.GetCredentialsForIdentity' },
    body: JSON.stringify({ IdentityId: ex.json.IdentityId, Logins: { 'cognito-identity.amazonaws.com': ex.json.Token } }),
  });
  const c = isObj(co.json) ? co.json.Credentials : null;
  if (co.status !== 200 || !isObj(c) || !c.AccessKeyId || !c.SecretKey || !c.SessionToken || !Number.isFinite(Number(c.Expiration))) {
    throw new JeepHttpError(`cognito GetCredentialsForIdentity: HTTP ${co.status}`, co.status);
  }
  return { uid, accessKeyId: c.AccessKeyId, secretKey: c.SecretKey, sessionToken: c.SessionToken, expiresAt: Number(c.Expiration) * 1000, savedAt: now };
}

async function apiGet(t: JeepTokens, endpoint: string, path: string, now: number, query?: Record<string, string>, authCodes = true): Promise<unknown> {
  const url = new URL(API_URL + path);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
  const headers = apiHeaders();
  Object.assign(headers, sigv4('GET', url.toString(), headers, '', t, REGION, 'execute-api', new Date(now)));
  const r = await http(endpoint, url.toString(), { method: 'GET', headers }, authCodes);
  if (r.status >= 400) throw new JeepHttpError(`${endpoint}: HTTP ${r.status}`, r.status);
  return r.json;
}

// ── Status (models.py apply_vehicle_info, ICE fields only) ─────────────────

export interface JeepStatus {
  fuelPct: number | null;
  rangeMi: number | null;
  odometerMi: number | null;
  fuelLow: boolean | null;
  updatedAt: number | null; // the car's own report time, ms
  noData: boolean;          // every field null: no Connected Services subscription
}

const get = (d: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), d);

function num(v: unknown): number | null {
  if ((typeof v !== 'number' && typeof v !== 'string') || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function miles(value: unknown, unit: unknown): number | null {
  const n = num(value);
  if (n === null) return null;
  const mi = typeof unit === 'string' && /^km/i.test(unit) ? n / KM_PER_MI : n;
  return Math.round(mi * 10) / 10;
}

export function parseJeepStatus(raw: unknown): JeepStatus {
  const vi = get(raw, 'vehicleInfo');
  const low = get(vi, 'fuel', 'isFuelLevelLow');
  const s: JeepStatus = {
    fuelPct: num(get(vi, 'fuel', 'fuelAmountLevel')),
    rangeMi: miles(get(vi, 'fuel', 'distanceToEmpty', 'value'), get(vi, 'fuel', 'distanceToEmpty', 'unit')),
    odometerMi: miles(get(vi, 'odometer', 'odometer', 'value'), get(vi, 'odometer', 'odometer', 'unit')),
    fuelLow: typeof low === 'boolean' ? low : typeof low === 'string' && /^(true|false)$/i.test(low) ? low.toLowerCase() === 'true' : null,
    updatedAt: num(get(raw, 'timestamp')),
    noData: false,
  };
  s.noData = s.fuelPct === null && s.rangeMi === null && s.odometerMi === null && s.fuelLow === null;
  return s;
}

export async function fetchJeepStatus(email: string, password: string, now = Date.now()): Promise<JeepStatus> {
  let t = readJeepTokens();
  if (!t || t.expiresAt - now < REFRESH_MARGIN_MS) {
    t = await jeepLogin(email, password, now);
    writeJeepTokens(t);
  }
  const uid = encodeURIComponent(t.uid);
  const list = await apiGet(t, '/v4/accounts/{uid}/vehicles/', `/v4/accounts/${uid}/vehicles/`, now, { stage: 'ALL', sdp: 'ALL', brand: 'ALL' });
  const vehicles = isObj(list) && Array.isArray(list.vehicles) ? list.vehicles : null;
  const car = vehicles?.find(v => isObj(v) && typeof v.vin === 'string' && v.vin);
  if (!car) throw new Error('no vehicle on the account');

  const truthy = (v: unknown) => v === true || (typeof v === 'string' && v.toLowerCase() === 'true');
  const cpcoop = Array.isArray(car.services) && car.services.some((s: unknown) =>
    isObj(s) && s.service === 'CPCOOP' && truthy(s.vehicleCapable) && truthy(s.serviceEnabled));
  const vin = encodeURIComponent(car.vin);
  // api.py get_vehicle_info: the other version is tried on 400/404/502.
  const versions = cpcoop ? ['v4', 'v3'] : ['v3', 'v4'];
  let status: JeepStatus | null = null;
  let err: unknown = null;
  for (const [i, v] of versions.entries()) {
    try {
      status = parseJeepStatus(await apiGet(t, `/${v}/accounts/{uid}/vehicles/{vin}/status/`, `/${v}/accounts/${uid}/vehicles/${vin}/status/`, now));
      err = null;
      break;
    } catch (e) {
      err = e;
      if (!(e instanceof JeepHttpError) || ![400, 404, 502].includes(e.status) || i === versions.length - 1) break;
    }
  }
  if (err instanceof JeepAuthError) throw err;
  if (!status || status.noData) {
    // Some vehicles only report on the older endpoint (no trailing slash, like the web portal).
    // client.py STATUS_V2_UNSUPPORTED: 400/403/404 here only mean "no v2", not an auth failure.
    try {
      const v2 = parseJeepStatus(await apiGet(t, '/v2/accounts/{uid}/vehicles/{vin}/status', `/v2/accounts/${uid}/vehicles/${vin}/status`, now, undefined, false));
      if (!v2.noData) status = v2;
    } catch (e) {
      if (e instanceof JeepAuthError) throw e;
    }
  }
  if (!status) throw err ?? new Error('no status');
  return status;
}

// ── Cache + dashboard glue ─────────────────────────────────────────────────

interface JeepCache { status: JeepStatus | null; attemptedAt: number }

export interface JeepDashboard {
  name: string;
  status: JeepStatus | null; // null until the first successful poll
  reauthRequired: boolean;
}

function creds() {
  const j = readConfig().vehicles.jeep;
  return j?.email && j.password ? j : null;
}

let inFlight: Promise<void> | null = null;

// Polls at most every REFRESH_INTERVAL_MS, also across failures and restarts
// (attemptedAt is stored before the call). Never throws.
export function refreshJeepIfDue(now = Date.now()): Promise<void> {
  if (inFlight) return inFlight;
  const c = creds();
  if (!c || readFlags().jeep_reauth_required) return Promise.resolve();
  const cache = readJson<JeepCache>('jeep-state.json');
  if (cache && now - cache.attemptedAt < REFRESH_INTERVAL_MS) return Promise.resolve();
  const write = (status: JeepStatus | null) =>
    atomicWriteFileSync(join(keysDir(), 'jeep-state.json'), JSON.stringify({ status, attemptedAt: now } satisfies JeepCache), 0o600);
  inFlight = (async () => {
    try {
      write(cache?.status ?? null);
      write(await fetchJeepStatus(c.email, c.password, now));
    } catch (e) {
      console.warn('[jeep] refresh failed:', String(e instanceof Error ? e.message : e).slice(0, 160));
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

// What /api/dashboard serves: the last cached status, instantly. The refresh
// runs in the background so the Jeep can never slow down or fail the poll.
export function jeepForDashboard(): JeepDashboard | null {
  const c = creds();
  if (!c) return null;
  void refreshJeepIfDue();
  return {
    name: c.name || 'Jeep',
    status: readJson<JeepCache>('jeep-state.json')?.status ?? null,
    reauthRequired: !!readFlags().jeep_reauth_required,
  };
}
