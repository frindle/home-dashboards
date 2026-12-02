// How far the imported NV Energy usage reaches: the first and last 15-minute interval in Influx
// (nve_interval), so Settings can say what date range to request next. Never logs the token.
import { influxTarget } from './chargeSessionInflux.ts';
import { pacificFields } from './pacificTime.ts';
import { INTERVAL_MEASUREMENT } from './nveImport.ts';

type Env = Record<string, string | undefined>;
type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;

export interface NveStatus {
  first: string | null;      // local YYYY-MM-DD of the oldest interval
  last: string | null;       // local YYYY-MM-DD of the newest interval
  lastAt: string | null;     // ISO time the newest interval starts
  complete: boolean;         // the newest day reaches its 23:45 interval
  nextFrom: string | null;   // first local date the next NV Energy request should cover
}

export function statusQuery(bucket: string): string {
  const src = `from(bucket: ${JSON.stringify(bucket)}) |> range(start: 1970-01-01T00:00:00Z) `
    + `|> filter(fn: (r) => r._measurement == "${INTERVAL_MEASUREMENT}" and r._field == "import_kwh") |> group()`;
  return `d = ${src}\n`
    + 'union(tables: [d |> first() |> set(key: "which", value: "first"), d |> last() |> set(key: "which", value: "last")])'
    + ' |> keep(columns: ["_time", "which"])';
}

// Annotated CSV from Flux -> the first and last interval instants (ms).
export function parseStatusCsv(text: string): { first: number | null; last: number | null } {
  const out: { first: number | null; last: number | null } = { first: null, last: null };
  let cols: string[] | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw) { cols = null; continue; }
    if (raw.startsWith('#')) continue;
    const f = raw.split(',');
    if (f.includes('_time')) { cols = f; continue; }
    if (!cols) continue;
    const ms = Date.parse(f[cols.indexOf('_time')] ?? '');
    const which = f[cols.indexOf('which')];
    if (!Number.isFinite(ms)) continue;
    if (which === 'first') out.first = out.first === null ? ms : Math.min(out.first, ms);
    if (which === 'last') out.last = out.last === null ? ms : Math.max(out.last, ms);
  }
  return out;
}

// The day after `date` (YYYY-MM-DD), by calendar, not by adding 24 hours across a DST change.
export function nextDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + DAY_MS).toISOString().slice(0, 10);
}

export function summarize(first: number | null, last: number | null): NveStatus {
  if (last === null) return { first: null, last: null, lastAt: null, complete: false, nextFrom: null };
  const lf = pacificFields(last);
  const complete = lf.hour === 23 && lf.minute >= 45;
  return {
    first: first === null ? null : pacificFields(first).date,
    last: lf.date,
    lastAt: new Date(last).toISOString(),
    complete,
    // A day cut short is asked for again; the overlap replaces the same intervals.
    nextFrom: complete ? nextDate(lf.date) : lf.date,
  };
}

export async function loadNveStatus(env: Env = process.env, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<NveStatus | null> {
  const target = influxTarget(env);
  if (!target) return null;
  const u = new URL(target.url);
  const bucket = u.searchParams.get('bucket') ?? '';
  const url = `${u.origin}${u.pathname.replace(/\/write$/, '/query')}?org=${encodeURIComponent(u.searchParams.get('org') ?? '')}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: target.headers.Authorization, 'Content-Type': 'application/vnd.flux', Accept: 'application/csv' },
    body: statusQuery(bucket),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`influx query HTTP ${res.status}`);
  const { first, last } = parseStatusCsv(await res.text());
  return summarize(first, last);
}
