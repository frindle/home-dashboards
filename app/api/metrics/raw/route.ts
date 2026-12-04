// EV dashboard -> full-fidelity raw metrics export for InfluxDB/Telegraf ingestion.
// Exposes the raw keys/*.json dumps (rivian-state-debug.json, rivian-state.json,
// tesla-state.json, rivian-parallax.json, last-status.json) merged into one
// payload, scrubbed of secrets always and of location data when vacation mode is on.
// Helpers live in lib/metricsExport.ts (a Next route may only export handlers).
import { readConfig } from '@/lib/config';
import { buildMetricsRawPayload, readRawSources } from '@/lib/metricsExport';

export const dynamic = 'force-dynamic';

export async function GET() {
  return new Response(
    JSON.stringify(buildMetricsRawPayload(readRawSources(), { vacationMode: readConfig().vacationMode })),
    { headers: { 'content-type': 'application/json' } },
  );
}
