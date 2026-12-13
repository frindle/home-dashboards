// Shared helpers for the EV metrics export routes:
//   GET /api/metrics/raw     -> merged raw keys/*.json dumps (JSON)
//   GET /api/metrics/influx  -> the same sources as InfluxDB line protocol
// Both read the app's cached snapshots only (zero Tesla/Rivian API quota).
// Node >= 22.6 can run the tests with --experimental-strip-types: no value
// imports from the app here, only node builtins.
import { readFileSync } from 'fs';
import { join } from 'path';

export interface MetricsRawOpts {
  vacationMode: boolean;
}

// source key in the merged payload -> raw dump file under KEYS_DIR.
export const RAW_SOURCES: Record<string, string> = {
  rivianRaw: 'rivian-state-debug.json',
  rivianState: 'rivian-state.json',
  teslaState: 'tesla-state.json',
  parallax: 'rivian-parallax.json',
  lastStatus: 'last-status.json',
};

// Extra per-car / plan state files exported ONLY by /api/metrics/influx (the
// raw route keeps its fixed set). Files holding only secrets, places or
// identity (config, tokens, login-debug, trip-choices, geo-overrides,
// route-cache, shift-choices) are deliberately absent.
export const INFLUX_EXTRA_SOURCES: Record<string, string> = {
  rivianPush: 'rivian-push-state.json',
  telemetryHealth: 'telemetry-health.json',
  sessionFlags: 'session-flags.json',
  rivianChargeOpen: 'rivian-charge-open.json',
  rivianDriveState: 'rivian-drive-state.json',
  rivianChargeOverride: 'rivian-charge-override.json',
  forecastSwitch: 'forecast-switch.json',
};

// ---------------------------------------------------------------- raw route

// Location keys stripped (recursively) when opts.vacationMode is true.
const LOCATION_KEYS = new Set(['lat', 'lon', 'latitude', 'longitude', 'gps', 'location']);
// Secret-named keys are stripped in BOTH modes -- substring match so
// accessToken / apiToken / clientSecret etc. never leak either.
const SECRET_KEY_MARKERS = ['token', 'secret', 'password'];

function isSecretKey(key: string): boolean {
  const k = key.toLowerCase();
  return SECRET_KEY_MARKERS.some((marker) => k.includes(marker));
}

// Deep-clone `value` while dropping secret-named keys (always) and location
// keys (vacation mode only). Primitives/null pass through untouched; objects
// and arrays are rebuilt, so the caller's inputs are never mutated.
export function scrub(value: unknown, vacationMode: boolean): unknown {
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const lk = key.toLowerCase();
      if (isSecretKey(key) || (vacationMode && LOCATION_KEYS.has(lk))) continue;
      out[key] = scrub(val, vacationMode);
    }
    return out;
  }
  return value;
}

// Merge the provided raw source objects into one payload. Every source is
// represented under its own key; non-location, non-secret fields pass through
// unchanged. Inputs are deep-cloned (never mutated).
export function buildMetricsRawPayload(
  sources: Record<string, unknown>,
  opts: MetricsRawOpts,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [name, src] of Object.entries(sources)) {
    payload[name] = scrub(src, opts.vacationMode);
  }
  return payload;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

export function readRawSources(
  dir: string = process.env.KEYS_DIR ?? join(process.cwd(), 'keys'),
  files: Record<string, string> = RAW_SOURCES,
): Record<string, unknown> {
  const sources: Record<string, unknown> = {};
  for (const [name, file] of Object.entries(files)) {
    // `file` comes from the constant maps above, never from request input.
    // nosemgrep
    sources[name] = readJson(join(dir, file));
  }
  return sources;
}

// ------------------------------------------------------- line protocol export

// Key tokens that are NEVER exported, in any mode (stricter than the raw
// route). A key is split into lowercase tokens at camelCase / snake_case /
// dot boundaries; one denied token anywhere in the path drops the whole
// subtree. Covers identifiers (vin, id, user_id, vehicle_id, id_s), anything
// that is or derives from a position (lat, lon, gps*, gnss*, heading, bearing,
// altitude, location*), names/addresses, URLs and anything secret-ish.
const DENY_TOKENS = new Set([
  'vin', 'id', 'ids', 'uuid', 'name', 'address', 'email', 'phone', 'serial', 'url', 'uri',
  'lat', 'lon', 'lng', 'latitude', 'longitude', 'gps', 'gnss', 'location', 'heading', 'bearing', 'altitude',
  'cell', 'place', 'places', 'city', 'street', 'zip', 'geo', 'geohash', 'route', 'destination', 'origin', 'waypoint',
  'token', 'secret', 'password', 'passwd', 'key', 'auth', 'cookie', 'credential', 'credentials',
]);
// Dropped only in vacation mode: presence at home / favourite / work is
// location information too.
const VACATION_DENY_TOKENS = new Set(['located', 'athome']);
const SECRET_SUBSTRINGS = ['token', 'secret', 'password'];

export function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isDeniedKey(key: string, vacationMode = false): boolean {
  const lower = key.toLowerCase();
  if (SECRET_SUBSTRINGS.some((s) => lower.includes(s))) return true;
  const tokens = keyTokens(key);
  if (tokens.some((t) => DENY_TOKENS.has(t))) return true;
  if (vacationMode && (tokens.some((t) => VACATION_DENY_TOKENS.has(t)) || lower === 'athome')) return true;
  return false;
}

// String values are exported only for these state enums (normalised leaf key:
// lowercase, no separators), so the series count stays small. Everything else
// that is a string is dropped.
const STRING_ALLOW = new Set([
  'chargingstate', 'chargerstate', 'chargerstatus', 'chargerderatestatus', 'deratereason',
  'powerstate', 'gearstatus', 'twelvevoltbatteryhealth', 'hvthermalevent', 'hvthermalpropagation',
  'wiperfluidstate', 'otastatus', 'otacurrentversion', 'otaavailableversion', 'otaversion', 'carversion',
  'state', 'status', 'version', 'sentrymodestate', 'connchargecable', 'chargeportcolor', 'chargeportlatch',
  'fastchargertype', 'fastchargerbrand', 'cabinoverheatprotection', 'climatekeepermode', 'hvacautorequest',
  'scheduledchargingmode', 'dashcamstate', 'autoparkstatev3', 'accesstype', 'source',
]);
const DOOR_ENUM = /^door[a-z]*(locked|closed)$/;
const MAX_STRING_LEN = 40;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const VIN_LIKE = /^[A-HJ-NPR-Z0-9]{17}$/;

function normLeaf(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export type FieldValue = number | boolean | string;

// Flatten `value` into dotted-key fields. Numbers (finite) stay floats,
// booleans stay bools, ISO timestamps become epoch milliseconds, allow-listed
// enum strings stay strings. null, arrays, other strings, denied keys and
// non-finite numbers are skipped.
export function flatten(
  value: unknown,
  opts: MetricsRawOpts,
  prefix = '',
  out: Map<string, FieldValue> = new Map(),
): Map<string, FieldValue> {
  if (value === null || value === undefined) return out;
  if (typeof value === 'number') {
    if (Number.isFinite(value) && prefix) out.set(prefix, value);
    return out;
  }
  if (typeof value === 'boolean') {
    if (prefix) out.set(prefix, value);
    return out;
  }
  if (typeof value === 'string') {
    if (!prefix) return out;
    // Rivian wraps readings as { value, timeStamp }: judge the enum by the parent key.
    const parts = prefix.split('.');
    const leaf = parts[parts.length - 1] === 'value' && parts.length > 1 ? parts[parts.length - 2] : parts[parts.length - 1];
    if (ISO_TS.test(value)) {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) out.set(prefix, ms);
      return out;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_STRING_LEN || VIN_LIKE.test(trimmed) || /[\r\n]/.test(trimmed)) return out;
    const nl = normLeaf(leaf);
    if (STRING_ALLOW.has(nl) || DOOR_ENUM.test(nl)) out.set(prefix, trimmed);
    return out;
  }
  if (Array.isArray(value) || typeof value !== 'object') return out;
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (isDeniedKey(key, opts.vacationMode)) continue;
    flatten(val, opts, prefix ? `${prefix}.${key}` : key, out);
  }
  return out;
}

// ---- line protocol serialization

export function escMeasurement(s: string): string {
  return s.replace(/[,\s]/g, (c) => '\\' + (c === ',' ? ',' : ' '));
}
export function escTag(s: string): string {
  return s.replace(/\\/g, '').replace(/[,=\s]/g, (c) => '\\' + (/\s/.test(c) ? ' ' : c));
}
export function escFieldString(s: string): string {
  return '"' + s.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function fieldValue(v: FieldValue): string {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v); // no "i" suffix -> float in Influx
  return escFieldString(v);
}

// One line, no timestamp (Telegraf stamps collection time). Returns null when
// there are no fields.
// Telegraf adds source/host/url tags; a field with the same name would clash
// with them in Flux, so a top-level "source" field is written as data_source.
function renameClashing(fields: Map<string, FieldValue>): Map<string, FieldValue> {
  if (!fields.has('source')) return fields;
  const out = new Map<string, FieldValue>();
  for (const [k, v] of fields) out.set(k === 'source' ? 'data_source' : k, v);
  return out;
}

export function lineProtocol(
  measurement: string,
  tags: Record<string, string>,
  fields: Map<string, FieldValue>,
): string | null {
  if (!fields.size) return null;
  const tagPart = Object.entries(tags)
    .filter(([, v]) => v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `,${escTag(k)}=${escTag(v)}`)
    .join('');
  const fieldPart = [...renameClashing(fields).entries()].map(([k, v]) => `${escTag(k)}=${fieldValue(v)}`).join(',');
  return `${escMeasurement(measurement)}${tagPart} ${fieldPart}`;
}

// Items of an array, or of an index-keyed object (scrub() rebuilds arrays as such).
function items(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  const o = obj(v);
  return o ? Object.values(o) : [];
}

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function push(lines: string[], m: string, tags: Record<string, string>, src: unknown, opts: MetricsRawOpts) {
  if (src === null || src === undefined) return;
  const l = lineProtocol(m, tags, flatten(src, opts));
  if (l) lines.push(l);
}

// Build the full line-protocol body from the raw source dumps. One
// measurement per source, all prefixed ev_raw_. Returns '' when every source
// is empty (cold cache).
// Cached data keeps its last values while a car sleeps, so each cached
// snapshot also reports stale_s = seconds since its own timestamp (cache read
// only, never a vehicle call). Written after the flattened fields.
function staleSeconds(src: unknown, keys: string[], nowMs: number): number | null {
  const o = obj(src);
  if (!o) return null;
  for (const k of keys) {
    let v: unknown = o[k];
    if (typeof v === 'string' && ISO_TS.test(v)) v = Date.parse(v);
    if (typeof v === 'number' && Number.isFinite(v) && v > 1e11) return Math.max(0, Math.round((nowMs - v) / 1000));
  }
  return null;
}

function pushStale(
  lines: string[], m: string, tags: Record<string, string>, src: unknown, opts: MetricsRawOpts,
  tsKeys: string[], nowMs: number,
) {
  if (src === null || src === undefined) return;
  const fields = flatten(src, opts);
  const stale = staleSeconds(src, tsKeys, nowMs);
  if (stale !== null) fields.set('stale_s', stale);
  const l = lineProtocol(m, tags, fields);
  if (l) lines.push(l);
}

export function buildInfluxLines(sources: Record<string, unknown>, opts: MetricsRawOpts, nowMs: number = Date.now()): string {
  const lines: string[] = [];
  pushStale(lines, 'ev_raw_rivian_raw', { vehicle: 'rivian' }, sources.rivianRaw, opts, ['ts'], nowMs);
  pushStale(lines, 'ev_raw_rivian_state', { vehicle: 'rivian' }, sources.rivianState, opts, ['fetchedAt'], nowMs);
  // Tesla: last cached vehicle_data; fetchedAt is when the cache was last written.
  pushStale(lines, 'ev_raw_tesla_state', { vehicle: 'tesla' }, sources.teslaState, opts, ['fetchedAt'], nowMs);
  pushStale(lines, 'ev_raw_parallax', { vehicle: 'rivian' }, sources.parallax, opts, ['updatedAt'], nowMs);
  pushStale(lines, 'ev_raw_rivian_push', { vehicle: 'rivian' }, sources.rivianPush, opts, ['updatedAt'], nowMs);
  pushStale(lines, 'ev_raw_tesla_telemetry_health', { vehicle: 'tesla' }, sources.telemetryHealth, opts, ['checkedAt'], nowMs);
  push(lines, 'ev_raw_session_flags', {}, sources.sessionFlags, opts);
  push(lines, 'ev_raw_rivian_charge_open', { vehicle: 'rivian' }, sources.rivianChargeOpen, opts);
  push(lines, 'ev_raw_rivian_drive_state', { vehicle: 'rivian' }, sources.rivianDriveState, opts);
  push(lines, 'ev_raw_rivian_charge_override', { vehicle: 'rivian' }, sources.rivianChargeOverride, opts);
  push(lines, 'ev_raw_forecast_switch', {}, sources.forecastSwitch, opts);

  // last-status: per-car and per-charger scalars plus site-wide sections.
  // vehicles[].state duplicates rivianState/teslaState, so it is not repeated.
  const ls = obj(sources.lastStatus);
  if (ls) {
    for (const v of items(ls.vehicles)) {
      const vo = obj(v);
      const vid = typeof vo?.id === 'string' ? vo.id : '';
      if (!vo || (vid !== 'rivian' && vid !== 'tesla')) continue;
      const { state: _state, ...rest } = vo;
      push(lines, 'ev_raw_last_status', { vehicle: vid }, rest, opts);
    }
    for (const w of items(ls.wallConnectors)) {
      const wo = obj(w);
      const side = typeof wo?.side === 'string' ? wo.side.toLowerCase() : '';
      if (!wo || (side !== 'left' && side !== 'right')) continue;
      push(lines, 'ev_raw_last_status', { wall_connector: side }, wo, opts);
    }
    const { vehicles: _v, wallConnectors: _w, ...site } = ls;
    push(lines, 'ev_raw_last_status', {}, site, opts);
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}
