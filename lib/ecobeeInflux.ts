// One Influx line per ecobee poll (lib/ecobee-sync.ts already reads the HA
// climate entity every minute). Lets the energy backtests see when the AC runs.
export const ECOBEE_MEASUREMENT = 'ecobee';

export interface HaClimateState {
  state?: string;
  attributes?: Record<string, unknown>;
}

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const esc = (s: string) => s.replace(/[\\"]/g, (c) => '\\' + c);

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
  const tag = entity.replace(/^climate\./, '').replace(/[ ,=\\]/g, '_');
  return `${ECOBEE_MEASUREMENT},entity=${tag} ${fields.join(',')} ${ts}`;
}
