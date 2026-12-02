'use client';

import { useEffect, useState } from 'react';

interface Status { first: string | null; last: string | null; complete: boolean; nextFrom: string | null }

const fmt = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

// "Data through <date>": the newest NV Energy day in InfluxDB and where the next request should start.
// `refresh` changes after an import so the line updates without a reload.
export default function NveDataThrough({ refresh = 0 }: { refresh?: number }) {
  const [s, setS] = useState<Status | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    fetch('/api/energy-upload/status', { cache: 'no-store' })
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error ?? 'HTTP ' + r.status); return j as Status; })
      .then(j => { if (live) { setS(j); setErr(''); } })
      .catch(e => { if (live) setErr(e instanceof Error ? e.message : 'unavailable'); });
    return () => { live = false; };
  }, [refresh]);

  if (err) return <div className="form-hint">Imported data: could not read ({err}).</div>;
  if (!s) return <div className="form-hint">Imported data: checking…</div>;
  if (!s.last) return <div className="form-hint">No NV Energy data imported yet.</div>;
  return (
    <div className="nve-through">
      <span className="nve-k">Data through</span>{' '}
      <span className="nve-v mono">{fmt(s.last)}</span>
      {!s.complete && <span className="form-hint"> (partial day)</span>}
      {s.nextFrom && <span className="form-hint"> · next request from <span className="mono">{fmt(s.nextFrom)}</span></span>}
      {s.first && <span className="form-hint"> · since {fmt(s.first)}</span>}
    </div>
  );
}
