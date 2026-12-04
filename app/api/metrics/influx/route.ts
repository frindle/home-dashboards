// EV dashboard -> InfluxDB line protocol of all cached source state, for
// Telegraf's inputs.http (data_format = "influx"). Same sources and scrub as
// /api/metrics/raw, but stricter: VINs, ids, names and every position-derived
// field are dropped in any mode. 204 while the cache is cold.
import { readConfig } from '@/lib/config';
import { buildInfluxLines, readRawSources } from '@/lib/metricsExport';

export const dynamic = 'force-dynamic';

export async function GET() {
  const vacationMode = readConfig().vacationMode;
  // buildInfluxLines applies its own (stricter) key deny-list, a superset of the raw route's scrub().
  const sources = readRawSources();
  const body = buildInfluxLines(sources, { vacationMode });
  if (!body) return new Response(null, { status: 204 });
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
