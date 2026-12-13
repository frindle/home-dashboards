// Pure decision for solar-surplus charging of the Tesla. No I/O: the runner
// (teslaSolarRun.ts) gathers inputs and sends the returned action.
import { pacificFields } from './pacificTime.ts';

export const MIN_AMPS = 5;
export const MAX_AMPS = 32;
export const MIN_STEP_AMPS = 2;
export const MIN_COMMAND_GAP_MS = 5 * 60_000;
export const DEFAULT_VOLTS = 240;
// shortcut: fixed Pacific daylight window instead of sun position; upgrade if shoulder-season hours matter.
export const DAY_START_HOUR = 8;
export const DAY_END_HOUR = 18;
const NIGHT_GUARD_MINUTES = 10; // 00:01..00:10, wider than the 30 s poll

export interface SolarChargeInput {
  enabled: boolean;
  gridExportW: number;          // positive = exporting to the grid
  teslaDrawW: number;           // the car's current draw (0 when not charging)
  voltage: number | null;       // charger-reported, null/0 = unknown
  online: boolean;
  atHome: boolean | null;
  pluggedIn: boolean;
  isCharging: boolean;
  socPct: number | null;
  limitPct: number | null;
  currentAmps: number;          // amps the car is charging at / was last set to
  nightSocFloorPct: number;
  nowMs: number;
  lastCommandAtMs: number | null;
}

export type SolarChargeAction =
  | { type: 'none' }
  | { type: 'start'; amps: number }
  | { type: 'set_amps'; amps: number }
  | { type: 'stop'; reason: 'surplus' | 'night_guard' };

const NONE: SolarChargeAction = { type: 'none' };

export function decideSolarCharge(i: SolarChargeInput): SolarChargeAction {
  if (!i.enabled || !i.online || i.atHome !== true || !i.pluggedIn) return NONE;
  const { hour, minute } = pacificFields(i.nowMs);
  const gapOk = i.lastCommandAtMs === null || i.nowMs - i.lastCommandAtMs >= MIN_COMMAND_GAP_MS;

  // Night guard: the 00:01 schedule starts charging; stop it if the car is already full enough.
  if (hour === 0 && minute >= 1 && minute < 1 + NIGHT_GUARD_MINUTES) {
    return i.isCharging && gapOk && i.socPct !== null && i.socPct >= i.nightSocFloorPct
      ? { type: 'stop', reason: 'night_guard' } : NONE;
  }

  if (hour < DAY_START_HOUR || hour >= DAY_END_HOUR) return NONE;
  if (i.socPct === null || i.limitPct === null || i.socPct >= i.limitPct) return NONE;
  if (!gapOk) return NONE;

  // The house meter includes the car's own draw while it charges, so add it back.
  const availableW = i.gridExportW + (i.isCharging ? i.teslaDrawW : 0);
  const volts = i.voltage && i.voltage > 0 ? i.voltage : DEFAULT_VOLTS;
  const target = Math.min(MAX_AMPS, Math.floor(availableW / volts));

  if (target < MIN_AMPS) return i.isCharging ? { type: 'stop', reason: 'surplus' } : NONE;
  if (!i.isCharging) return { type: 'start', amps: target };
  return Math.abs(target - i.currentAmps) >= MIN_STEP_AMPS ? { type: 'set_amps', amps: target } : NONE;
}
