import { NextResponse } from 'next/server';
import { loadNveStatus } from '@/lib/nveStatus';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// How far the imported NV Energy data reaches, for Settings and the import page.
export async function GET() {
  try {
    const status = await loadNveStatus();
    if (!status) return NextResponse.json({ error: 'InfluxDB is not configured.' }, { status: 503 });
    return NextResponse.json(status, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Influx query failed' }, { status: 502 });
  }
}
