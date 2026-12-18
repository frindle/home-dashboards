// What the dashboard writes to the Rivian's charging schedule. Pure
// (process-TZ local time), so node:test can load this file.
//
// Charging stays inside the EV window, midnight to 08:00 (Penn 2026-11-07; 11:00 with DEMAND_CHARGE=1,
// widened on 2026-12-12 to spread the same energy over fewer amps): the managed schedule is always forced to EV_WINDOW and only
// its amperage moves. During the window the daily plan is frozen (SoC rises
// as it charges, which would talk the plan down mid-session); only an
// override may raise the amps then.
//
// The dashboard writes ONE schedule covering all seven days (Penn
// 2026-11-12: "control all charging, not just some of the days"). Rivian
// rejects a schedule list whose entries share a weekday, disabled ones
// included (BAD_REQUEST_ERROR / INVALID_INPUT, seen live 2026-11-13 with the
// app's every-day + weekday + weekend trio; same fix as
// bretterer/home-assistant-rivian#308), so the list sent is always a single
// entry.
import type { RivianChargingSchedule } from './rivian.ts';
import type { ChargeWindow } from './chargeOverride.ts';
import { ampsForNeed, localDayNumber, dayTimeMs, RIVIAN_WINDOW_HOURS } from './chargePlan.ts';
import { KW_PER_AMP } from './peakPlan.ts';

export const EV_WINDOW: ChargeWindow = { startMin: 0, durationMin: RIVIAN_WINDOW_HOURS * 60 };

// The schedule length the other switch setting writes (11 h off, 8 h on). Still ours: recognised, then
// rewritten as EV_WINDOW.
export const LEGACY_DURATION_MIN = (RIVIAN_WINDOW_HOURS === 11 ? 8 : 11) * 60;

// A "hold" night (plug-in rule, Penn 2026-11-13): the same single enabled entry, one minute long,
// so the car has nothing to charge in. A disabled schedule would make it charge at once at 48A.
export const HOLD_DURATION_MIN = 1;

// The room quantile a no-need night must fit 8A under: ROOM_QUANTILES[1] = p30.
export const NO_NEED_ROOM_QUANTILE_INDEX = 1;

// 8A fits when the p30 room under the forecast day peak covers it. Unknown room ([]) = no.
export function noNeedFits(headroomKw: number[], minAmps: number): boolean {
  const room = headroomKw[NO_NEED_ROOM_QUANTILE_INDEX];
  return typeof room === 'number' && Number.isFinite(room) && minAmps * KW_PER_AMP <= room;
}

export const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

// The schedule the dashboard manages: the enabled one covering the most
// weekdays, else the first. -1 when there are none.
export function managedIndex(list: RivianChargingSchedule[]): number {
  let best = -1;
  list.forEach((s, i) => {
    if (best === -1) { best = i; return; }
    const b = list[best];
    const better = (s.enabled && !b.enabled) || (s.enabled === b.enabled && s.weekDays.length > b.weekDays.length)
      || (s.enabled === b.enabled && s.weekDays.length === b.weekDays.length && shapeOf(s) !== null && shapeOf(b) === null);
    if (better) best = i;
  });
  return best;
}

export type Shape = 'charge' | 'hold';

// The two shapes the dashboard writes: the 00:00 charge window (or the other switch setting's length), or the one-minute hold.
export function shapeOf(s: RivianChargingSchedule): Shape | null {
  if (!s.enabled || s.startTime !== EV_WINDOW.startMin || !ALL_DAYS.every((d) => s.weekDays.includes(d))) return null;
  if (s.duration === EV_WINDOW.durationMin || s.duration === LEGACY_DURATION_MIN) return 'charge';
  return s.duration === HOLD_DURATION_MIN ? 'hold' : null;
}

export function inWindowShape(s: RivianChargingSchedule): boolean {
  return shapeOf(s) !== null;
}

// The car is fully under dashboard control: the managed schedule is the
// all-days EV_WINDOW one and no other schedule is enabled.
export function listInShape(list: RivianChargingSchedule[]): boolean {
  const i = managedIndex(list);
  return i >= 0 && inWindowShape(list[i]) && list.every((s, j) => j === i || !s.enabled);
}

// The one-entry list to write so the car runs EV_WINDOW at `amps` every day (or, with `hold`,
// the one-minute hold at `amps`). null when it already does, or there is no schedule to take the
// home location from.
export function scheduleWithAmps(list: RivianChargingSchedule[], amps: number, hold = false): RivianChargingSchedule[] | null {
  const i = managedIndex(list);
  if (i < 0) return null;
  const cur = list[i];
  if (listInShape(list) && cur.amperage === amps && shapeOf(cur) === (hold ? 'hold' : 'charge') && cur.duration !== LEGACY_DURATION_MIN) return null;
  return [{
    weekDays: [...ALL_DAYS], startTime: EV_WINDOW.startMin, duration: hold ? HOLD_DURATION_MIN : EV_WINDOW.durationMin,
    location: cur.location, amperage: amps, enabled: true,
  }];
}

export interface AmpsDecision {
  amps: number | null;   // null: leave the car's schedule alone
  reason: string;
  hold?: true;           // write the one-minute hold at `amps` instead of the charge window
}

export function inEvWindow(nowMs: number): boolean {
  const d = new Date(nowMs);
  const min = d.getHours() * 60 + d.getMinutes();
  return min >= EV_WINDOW.startMin && min < EV_WINDOW.startMin + EV_WINDOW.durationMin;
}

export type Slot = 'forecast' | 'update';

// 15 min after the window's end (08:15, or 11:15 with DEMAND_CHARGE=1): a forecast write inside the running window would change its amps mid-session.
export const FORECAST_FROM_MIN = RIVIAN_WINDOW_HOURS * 60 + 15;
const FORECAST_UNTIL_MIN = 22 * 60 + 45;
const UPDATE_FROM_MIN = 23 * 60;
const UPDATE_UNTIL_MIN = 23 * 60 + 59;

// Local day number each slot last completed (written, or already up to date).
export interface SlotsDone {
  forecast?: number | null;
  update?: number | null;
}

// The daily plan is written in two slots (Penn 2026-11-12), not every run: a
// forecast from window end + 15 min (gives up at 22:45) and an update from 23:00 (gives up
// at 23:59). The 15-minute run interval is the retry. Returns the slot a run
// at nowMs belongs to, or null: between slots, past a give-up time, or the
// slot already done today.
export function writeSlot(nowMs: number, done: SlotsDone): Slot | null {
  const d = new Date(nowMs);
  const min = d.getHours() * 60 + d.getMinutes();
  const today = localDayNumber(nowMs);
  if (min >= FORECAST_FROM_MIN && min < FORECAST_UNTIL_MIN && done.forecast !== today) return 'forecast';
  if (min >= UPDATE_FROM_MIN && min < UPDATE_UNTIL_MIN && done.update !== today) return 'update';
  return null;
}

// Late-start replan. The car isn't charging by the planned start + 15 min and
// later starts inside the window: the amps are recomputed once for the hours
// left, from the SoC the plan was aiming at. Not charging by start + 30 min
// also asks for a push.
export interface LateStartInput {
  nowMs: number;
  windowStartMs: number;
  windowEndMs: number;
  charging: boolean;
  lateSeen: boolean;
  replanned: boolean;
  targetPct: number | null;
  socPct: number | null;
  kwhPerPct: number;
  minAmps: number;
  maxAmps: number;
}

export interface LateStartStep {
  lateSeen: boolean;
  replanAmps: number | null;
  notChargingPush: boolean;
}

export function lateStartStep(p: LateStartInput): LateStartStep {
  const none: LateStartStep = { lateSeen: p.lateSeen, replanAmps: null, notChargingPush: false };
  if (p.nowMs < p.windowStartMs + 15 * 60_000 || p.nowMs >= p.windowEndMs) return none;
  if (!p.charging) return { ...none, lateSeen: true, notChargingPush: p.nowMs >= p.windowStartMs + 30 * 60_000 };
  if (!p.lateSeen || p.replanned || p.targetPct === null || p.socPct === null) return none;
  const hoursLeft = (p.windowEndMs - p.nowMs) / 3_600_000;
  const remainingPct = Math.max(0, p.targetPct - p.socPct);
  return { ...none, replanAmps: ampsForNeed(remainingPct * p.kwhPerPct, hoursLeft, p.minAmps, p.maxAmps) };
}

// At-home rewrite. A write slot (usually the 23:00 update) can run while the car is still driving
// home, so the plan starts from an estimated SoC (the real one minus the drive left). Once the car
// is home and its SoC is fresh, the amps are recomputed once from the real SoC and written, raise
// or lower. It runs only from the update slot's hours until the charge window opens (EV_WINDOW
// start, midnight), once per serve day (store.homeRewritten). Once the window is open it never
// writes: tonight's charging is already raising the SoC while the plan still assumes the whole
// window, so a rewrite then would talk the plan down mid-charge (the plan is frozen in the window).
// The day is marked done (done: true) as soon as the rewrite was evaluated from a fresh real SoC
// with the car home and plugged in, whether or not it wrote, so a later poll cannot lower it.
//
// Who wins: an override, a trip target, forecast-off fill, a hold or no-need night, an open or
// just-fixed shift conflict, and the late-start replan (once the car was seen not charging at the
// planned start, the replan owns the night) all keep their paths and this stays out. decideAmps
// output other than "no write" also wins on the same poll. The rewrite only ever runs from the
// plan's own basis (the amps the slot wrote). If the car's amps differ from that basis, another
// writer (a conflict-fix raise, an override) changed them after the slot; that writer wins, the
// rewrite never overwrites it (it is newer and was made for a reason this plan does not know).
export const HOME_REWRITE_STALE_MS = 20 * 60_000;   // the car's SoC must be this fresh

export interface WriteBasis {
  serveDay: number;
  slot: Slot;
  amps: number;           // the plain daily-plan amps the slot left on the car
  estimated: boolean;     // the SoC was an estimate (car away or driving, or the drive left taken off)
}

export interface HomeRewriteInput {
  nowMs: number;
  controlEnabled: boolean;
  forecastOff: boolean;
  overrideActive: boolean;        // stored override or trip target
  noNeedOrHold: boolean;          // no-need night or hold: not a plain daily plan
  conflict: boolean;              // a shift conflict is open or was just fixed
  serveDay: number | null;
  // undefined: written before the basis was kept (a deploy mid-night); the update slot's day is
  // then taken from updateDoneDay and the SoC counted as possibly estimated.
  basis: WriteBasis | null | undefined;
  updateDoneDay: number | null;
  rewrittenDay: number | null;    // serve day already rewritten
  lateSeenDay: number | null;     // serve day the car was found not charging at the start
  replannedDay: number | null;    // serve day the late-start replan ran
  atHome: boolean | null;
  pluggedIn: boolean | null;      // the car's own plugged-in flag (same signal as the arrival alerts)
  midDrive: boolean;
  stateAgeMs: number | null;      // age of the cached car state; null = unknown
  realSocAmps: number | null;     // the plain plan's amps from the real SoC
  carAmps: number | null;         // amps on the car's schedule now
  carHold: boolean;               // the car's schedule is the one-minute hold
}

export interface HomeRewriteStep { amps: number | null; reason: string; done?: boolean }

export function homeRewriteStep(p: HomeRewriteInput): HomeRewriteStep {
  const no = (reason: string, done = false): HomeRewriteStep => ({ amps: null, reason, done });
  if (!p.controlEnabled) return no('writing off');
  if (p.forecastOff) return no('forecast off');
  if (p.overrideActive) return no('override or trip target');
  if (p.noNeedOrHold || p.carHold) return no('no-need or hold night');
  if (p.conflict) return no('shift conflict');
  if (p.serveDay === null) return no('no plan');
  // Between the update slot and the window start only: today from 23:00, and before the window
  // opens. Inside the window (or after) the plan is frozen.
  const eve = p.serveDay - 1;   // the serve day's eve
  if (p.nowMs < dayTimeMs(eve, 23, 0)) return no('before the update slot hours');
  if (p.nowMs >= dayTimeMs(p.serveDay, 0, 0) + EV_WINDOW.startMin * 60_000) return no('charge window open, plan frozen');
  if (p.basis === undefined) {
    if (p.updateDoneDay !== eve) return no('update slot not done');
  } else {
    if (!p.basis || p.basis.serveDay !== p.serveDay || p.basis.slot !== 'update' || p.updateDoneDay !== eve) return no('update slot not done');
    if (!p.basis.estimated) return no('real SoC already used');
  }
  if (p.rewrittenDay === p.serveDay) return no('already rewritten');
  if (p.lateSeenDay === p.serveDay || p.replannedDay === p.serveDay) return no('late-start replan owns the night');
  if (p.atHome !== true || p.midDrive) return no('car not home');
  if (p.pluggedIn !== true) return no('car not plugged in');
  if (p.stateAgeMs === null || p.stateAgeMs > HOME_REWRITE_STALE_MS) return no('SoC stale');
  if (p.realSocAmps === null || p.carAmps === null) return no('no plan or no schedule');
  // Evaluated with a real, fresh SoC, home and plugged in: from here the day is done either way.
  if (p.basis && p.carAmps !== p.basis.amps) return no('car amps changed since the slot (another writer wins)', true);
  if (p.realSocAmps === p.carAmps) return no('amps unchanged', true);
  return { amps: p.realSocAmps, reason: 'home rewrite, real SoC', done: true };
}

export function decideAmps(p: {
  nowMs: number;
  current: RivianChargingSchedule | null;
  dailyAmps: number | null;
  overrideAmps: number | null;
  slot: Slot | null;
  replanAmps?: number | null;      // late-start replan: may raise inside the window
  fixRaiseAmps?: number | null;    // a shift conflict fixed after 23:00: raise, never lower
  inShape?: boolean;               // the whole list is in shape (listInShape); default: current alone
  // No-need night (plugDecision.needed === false, no override): the write slots put the night
  // at minAmps, as the 8A charge when it fits under the forecast peak, else as the hold.
  noNeed?: { fits: boolean; minAmps: number };
  // Inside the window on a hold: the car's real SoC says tonight IS needed (the 23:00 write was
  // missed or the need changed), so the hold is lifted to these amps. Used only from a hold.
  holdLiftAmps?: number | null;
}): AmpsDecision {
  const { current, dailyAmps, overrideAmps } = p;
  if (!current) return { amps: null, reason: 'no charging schedule on the car' };
  const kind = shapeOf(current);
  const isHold = kind === 'hold';
  // A hold counts as out of shape for the charge write: any raise rewrites it as the window.
  const inShape = (p.inShape ?? inWindowShape(current)) && !isHold;
  // The other setting's schedule length is ours but out of date: a slot or override rewrites it even at the same amps.
  const shaped = inShape && current.duration !== LEGACY_DURATION_MIN;
  const raises: Array<[number | null | undefined, string]> = [
    [overrideAmps, 'override, raised mid-window'],
    [p.replanAmps, 'late-start replan'],
    [p.fixRaiseAmps, 'shift conflict fixed, raised'],
  ];
  if (inEvWindow(p.nowMs)) {
    // Inside the window charge -> hold is never written; hold -> charge only as a raise.
    let best: AmpsDecision = { amps: null, reason: isHold ? 'hold night, window running' : 'charge window running' };
    if (isHold && (p.inShape ?? true)) {
      for (const [a, reason] of [...raises, [p.holdLiftAmps, 'needed tonight, hold lifted'] as [number | null | undefined, string]]) {
        if (typeof a === 'number' && a > 0 && a > (best.amps ?? 0)) best = { amps: a, reason: `${reason} (from hold)` };
      }
    } else if (inShape) {
      for (const [a, reason] of raises) {
        if (typeof a === 'number' && a > current.amperage && a > (best.amps ?? 0)) best = { amps: a, reason };
      }
    }
    return best;
  }
  if (p.slot !== null && p.noNeed && !(typeof overrideAmps === 'number' && overrideAmps > 0)) {
    const hold = !p.noNeed.fits;
    const want = p.noNeed.minAmps;
    const same = (p.inShape ?? inWindowShape(current)) && kind === (hold ? 'hold' : 'charge') && current.amperage === want && current.duration !== LEGACY_DURATION_MIN;
    if (same) return { amps: null, reason: 'up to date' };
    return hold ? { amps: want, hold: true, reason: `${p.slot} slot, no-need night, hold` }
      : { amps: want, reason: `${p.slot} slot, no-need night, ${want}A fits under the forecast peak` };
  }
  if (p.slot !== null) {
    const desired = Math.max(dailyAmps ?? 0, overrideAmps ?? 0);
    // No plan and the car is held: lift the hold to the charge window at the same amps, so a
    // failed plan never leaves the car unable to charge.
    if (!(desired > 0)) return isHold ? { amps: current.amperage, reason: `${p.slot} slot, no plan, hold lifted` } : { amps: null, reason: 'no plan yet' };
    const source = overrideAmps !== null && overrideAmps >= (dailyAmps ?? 0) ? 'override' : 'daily plan';
    if (desired !== current.amperage || !shaped) return { amps: desired, reason: `${p.slot} slot, ${source}` };
    return { amps: null, reason: 'up to date' };
  }
  // Between slots an override still writes right away and a fixed conflict
  // may raise tonight's amps; the daily plan waits for its slot.
  const offs = [overrideAmps, p.fixRaiseAmps].filter((a): a is number => typeof a === 'number' && a > 0);
  const want = offs.length ? Math.max(...offs) : 0;
  if (want > 0 && (want > current.amperage || !shaped)) {
    return { amps: want, reason: overrideAmps !== null && want === overrideAmps ? 'override' : 'shift conflict fixed, raised' };
  }
  return { amps: null, reason: 'waiting for the next write slot' };
}
