// One Influx line per ecobee poll (lib/ecobee-sync.ts already reads the HA
// climate entity every minute). Lets the energy backtests see when the AC runs.
export const ECOBEE_MEASUREMENT = 'ecobee';

export interface HaClimateState {
  state?: string;
  attributes?: Record<string, unknown>;
}

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const esc = (s: string) => s.replace(/[\\"]/g, (c) => '\\' + c);
const tagv = (s: string) => s.replace(/[ ,=\\]/g, '_');

export function ecobeeLine(entity: string, body: HaClimateState, ts: number): string | null {
  const a = body?.attributes ?? {};
  const fields: string[] = [];
  const add = (k: string, v: unknown) => { const n = num(v); if (n !== null) fields.push(`${k}=${n}`); };
  add('temp', a.current_temperature);
  add('setpoint', a.temperature);
  add('setpoint_low', a.target_temp_low);
  add('setpoint_high', a.target_temp_high);
  add('humidity', a.current_humidity);
  if (!fields.length) return null; // entity unavailable: write nothing
  const action = typeof a.hvac_action === 'string' ? a.hvac_action : '';
  fields.push(`cooling=${action === 'cooling' ? 1 : 0}`, `heating=${action === 'heating' ? 1 : 0}`);
  if (typeof body.state === 'string') fields.push(`mode="${esc(body.state)}"`);
  if (typeof a.equipment_running === 'string') fields.push(`equipment="${esc(a.equipment_running)}"`);
  if (typeof a.climate_mode === 'string') fields.push(`comfort="${esc(a.climate_mode)}"`); // Home/Away/Sleep program
  if (a.fan === 'on' || a.fan === 'off') fields.push(`fan_on=${a.fan === 'on' ? 1 : 0}`);
  return `${ECOBEE_MEASUREMENT},entity=${tagv(entity.replace(/^climate\./, ''))} ${fields.join(',')} ${ts}`;
}

// Every other ecobee entity (remote sensors, occupancy, weather, air quality), as
// rendered by EXTRAS_TEMPLATE: {id, s: state, u: unit, t/h: weather temp/humidity}.
export const EXTRAS_TEMPLATE =
  "{% set ns = namespace(o=[]) %}{% for e in integration_entities('ecobee') if not e.startswith('climate.') %}" +
  "{% set ns.o = ns.o + [{'id': e, 's': states(e), 'u': state_attr(e, 'unit_of_measurement'), " +
  "'t': state_attr(e, 'temperature'), 'h': state_attr(e, 'humidity')}] %}{% endfor %}{{ ns.o | to_json }}";

export interface EcobeeExtra { id: string; s?: unknown; u?: unknown; t?: unknown; h?: unknown }


export function ecobeeExtraLines(rows: EcobeeExtra[], ts: number): string[] {
  const out: string[] = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (typeof r?.id !== 'string') continue;
    if (r.id.startsWith('weather.')) {
      const f = [['temp', num(r.t)], ['humidity', num(r.h)]].filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`);
      if (f.length) out.push(`ecobee_weather,entity=${tagv(r.id)} ${f.join(',')} ${ts}`);
      continue;
    }
    const v = r.s === 'on' ? 1 : r.s === 'off' ? 0 : typeof r.s === 'string' && r.s.trim() !== '' ? Number(r.s) : NaN;
    if (!Number.isFinite(v)) continue; // unavailable/unknown/text states
    const unit = typeof r.u === 'string' && r.u ? `,unit=${tagv(r.u)}` : '';
    out.push(`ecobee_sensor,entity=${tagv(r.id)}${unit} value=${v} ${ts}`);
  }
  return out;
}
