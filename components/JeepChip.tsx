// Read-only header chip for the gas Jeep (lib/jeep.ts), styled like the pages'
// StatChip. The dashboards are fixed 1180×820 frames, so the Jeep lives in the
// header row and costs no vertical space. Renders nothing unless configured.
import * as React from 'react';
import type { JeepDashboard } from '@/lib/jeep';

const STALE_MS = 6 * 3_600_000; // the car's report is older than this: grey it out
const ACCENT = '#34e0c4';
const RED = '#e2685f';

function ago(ms: number): string {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

const mi = (v: number | null | undefined) => (v == null ? null : `${Math.round(v).toLocaleString()} mi`);

export const JeepChip: React.FC<{ jeep?: JeepDashboard | null }> = ({ jeep }) => {
  if (!jeep) return null;
  const s = jeep.status;
  const live = !!s && !s.noData;
  const low = live && s.fuelLow === true;
  const stale = live && !!s.updatedAt && Date.now() - s.updatedAt > STALE_MS;
  const [value, unit, dot, title] =
    jeep.reauthRequired ? ['—', 'reconnect in admin', RED, 'Jeep login stopped: reconnect it on the admin page']
    : !s ? ['—', 'waiting', '#7d8893', 'Waiting for the first update from Jeep']
    : s.noData ? ['—', 'no data', '#e0b53d', 'No data from Jeep: check the Connected Services subscription']
    : [s.fuelPct == null ? '—' : `${Math.round(s.fuelPct)}%`, mi(s.rangeMi) ? `· ${mi(s.rangeMi)}` : '', low ? RED : stale ? '#7d8893' : ACCENT,
       [s.updatedAt && `updated ${ago(s.updatedAt)}`, mi(s.odometerMi) && `odometer ${mi(s.odometerMi)}`].filter(Boolean).join(' · ')];

  return (
    <div title={title} style={{ background: '#161c22', border: `1px solid ${low ? 'rgba(226,104,95,0.28)' : 'rgba(255,255,255,0.06)'}`, borderRadius: 13, padding: '10px 15px', display: 'flex', flexDirection: 'column', gap: 3, minWidth: 106, ...(stale ? { opacity: 0.45 } : null) }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: "'JetBrains Mono',monospace", fontSize: 9.5, letterSpacing: '0.1em', color: '#7d8893' }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: dot, flexShrink: 0 }} />
        {jeep.name.toUpperCase()}{low && ' · LOW'}
      </span>
      <span style={{ fontSize: 16, fontWeight: 600, color: low ? RED : undefined }}>
        {value}<span style={{ fontSize: 11, color: '#a4afba', fontWeight: 500 }}> {unit}</span>
      </span>
    </div>
  );
};
