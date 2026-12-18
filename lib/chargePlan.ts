// Overnight charge planning from charge-history.jsonl sessions.
//
// Chosen by backtest (Feb-Oct 2026 history, 2026-11-07):
//
//  - Daily need = EWMA (7-day half-life) of daily use, where each session's
//    kWh is spread evenly over the days since that car's previous session
//    (at most MAX_SPREAD_DAYS). Charging every 2-3 days otherwise looks like
//    big days and zero days. Against the true use of the following week it
//    is as accurate as the old 6-month average (MAE 5.3 vs 5.2 kWh/day for
//    the Rivian) but follows a change in driving within days instead of
//    months.
//  - No average keeps the car topped up by itself: a day above average
//    leaves a shortfall that average-sized nights never repay (56-68% of
//    simulated mornings ended >10% of the pack short). So tonight's plan adds
//    a catch-up from the live gap below the charge limit:
//        tonight = need + max(0, gap - need) / CATCH_UP_NIGHTS
//    With 2 nights that cut short mornings to ~1% at an average of 13.4A
//    (p90 18A, max 24A) for the Rivian.
//  - Work days (shift calendar, shiftCalendar.ts) only ever raise the need:
//        planned = max(EWMA, recent kWh/day for tomorrow's kind of day)
//    Work/off rates come from a least-squares fit of each session's kWh on
//    the work and off days it covers, weighted with a 30-day half-life.
//    Since Sep 2026 that cut Rivian nights >5 kWh short from 11% to 5%, for
//    ~1.5 kWh/night more on average. Using the rates both ways (also cutting
//    before off days) tied the EWMA on error and left more short nights.
//  - Arrival floor, per vehicle (config.ts ArrivalFloorConfig; the Rivian's
//    is 25% after a day 1.1x the planned size, Penn 2026-11-07): tonight is
//    at least enough to get home at the floor, the morning SoC capped at the
//    charge limit. It only binds from a low SoC or a low limit; a day much
//    bigger than that needs an override (chargeOverride.ts).
//
// Pure functions (relative .ts imports only), so node:test can load this file directly.
import {
  demandChargeOn, KW_PER_AMP, nightCostUsd, overKwOf, PEAK_HORIZON_MAX, planNights, RIVIAN_WINDOW_HOURS,
  type PeakChoice, type PeakHorizonNight, type PeakNightIn, type PeakPlanInput,
} from './peakPlan.ts';

export const CHARGE_VOLTS = 240;
export const CHARGE_WINDOW_HOURS = 8;
// The Tesla's window (tonightPlan) stays 00:00-08:00. The Rivian's runs to 08:00, or 11:00 with
// DEMAND_CHARGE=1 (RIVIAN_WINDOW_HOURS), or until it leaves for work if that is earlier.
export const RIVIAN_WINDOW_END_HOUR = RIVIAN_WINDOW_HOURS;
export { RIVIAN_WINDOW_HOURS };
export const WORK_RATE_HALF_LIFE_DAYS = 30;
export const MIN_DAYS_PER_KIND = 5;
export const KWH_PER_AMP = (CHARGE_VOLTS * CHARGE_WINDOW_HOURS) / 1000; // 1.92 kWh per amp over 8h
export const EWMA_HALF_LIFE_DAYS = 7;
export const CATCH_UP_NIGHTS = 2;
export const MAX_SPREAD_DAYS = 7;
// 2026-12-12: owner dropped the 12 A floor; the 11:00 window does the flattening and 8 A saves about $9/yr
// (demand charge on only; off, a night at or under the daily limit runs at maxAmps, see floorNight)
export const NIGHT_FLOOR_AMPS = 8;
export const DAILY_LIMIT_PCT = 70;   // the car's daily charge limit; above it the night is a trip charge
// A session that starts before 06:00 local is the previous evening's charge.
export const USE_DAY_SHIFT_HOURS = 6;
// Daily use comes from wall-side kWh, the SoC gap is pack-side. L2 charging
// loses ~10%, so the gap is scaled up to the wall energy that refills it.
export const CHARGE_EFFICIENCY = 0.9;

const DAY_MS = 86_400_000;

export interface PlanSession {
  startedAt: string;
  energyKwh: number;
}

// Local (process TZ) calendar day of the use a session replenishes, as a day
// number (days since 1970-01-01 of that local date). null if unparseable.
export function useDayNumber(startedAt: string): number | null {
  const t = Date.parse(startedAt);
  if (!Number.isFinite(t)) return null;
  return localDayNumber(t - USE_DAY_SHIFT_HOURS * 3_600_000);
}

// Local (process TZ) calendar date of ms, as days since 1970-01-01.
export function localDayNumber(ms: number): number {
  const d = new Date(ms);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

// The day the coming Rivian charge is for: the Rivian window (00:00-08:00; 11:00 with DEMAND_CHARGE=1) that
// ends today serves today until its end, tonight's serves tomorrow after that.
export function nextUseDay(nowMs: number): number {
  return localDayNumber(nowMs + (24 - RIVIAN_WINDOW_END_HOUR) * 3_600_000);
}

// Daily use series from the first session's day through the last session's
// day. Days after the last session aren't included: their use is only known
// once the car next charges (tonightPlan's live gap covers them).
export function dailyUseSeries(sessions: PlanSession[]): { firstDay: number; use: number[] } | null {
  const byDay = new Map<number, number>();
  for (const s of sessions) {
    const day = s ? useDayNumber(s.startedAt) : null;
    const kwh = s && typeof s.energyKwh === 'number' ? s.energyKwh : NaN;
    if (day === null || !Number.isFinite(kwh) || kwh < 0) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + kwh);
  }
  const days = [...byDay.keys()].sort((a, b) => a - b);
  if (!days.length) return null;
  const firstDay = days[0];
  const use = new Array<number>(days[days.length - 1] - firstDay + 1).fill(0);
  days.forEach((day, i) => {
    const lo = i === 0 ? day : Math.max(days[i - 1] + 1, day - (MAX_SPREAD_DAYS - 1));
    const span = day - lo + 1;
    const share = byDay.get(day)! / span;
    for (let d = lo; d <= day; d++) use[d - firstDay] += share;
  });
  return { firstDay, use };
}

// null until there are at least two use-days (the first session's day is
// a lump with nothing before it to spread over, so it is skipped).
export function ewmaDailyKwh(sessions: PlanSession[], halfLifeDays = EWMA_HALF_LIFE_DAYS): number | null {
  const series = dailyUseSeries(sessions);
  if (!series || series.use.length < 2) return null;
  const alpha = 1 - 0.5 ** (1 / halfLifeDays);
  let m = series.use[1];
  for (let i = 2; i < series.use.length; i++) m = alpha * series.use[i] + (1 - alpha) * m;
  return m;
}

export interface WorkOffRates {
  workKwh: number;   // kWh/day on work days
  offKwh: number;    // kWh/day on off days
}

// Weighted least squares: session kWh ~ work * (work days covered) + off *
// (off days covered), spans as in dailyUseSeries (the first session, with
// nothing before it, is skipped). null without MIN_DAYS_PER_KIND of each, or
// when a rate comes out non-positive.
export function workOffRates(
  sessions: PlanSession[], workDays: Set<number>, nowDay: number, halfLifeDays = WORK_RATE_HALF_LIFE_DAYS,
): WorkOffRates | null {
  const byDay = new Map<number, number>();
  for (const s of sessions) {
    const day = s ? useDayNumber(s.startedAt) : null;
    const kwh = s && typeof s.energyKwh === 'number' ? s.energyKwh : NaN;
    if (day === null || !Number.isFinite(kwh) || kwh < 0) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + kwh);
  }
  const days = [...byDay.keys()].sort((a, b) => a - b);
  let sww = 0, swo = 0, soo = 0, swk = 0, sok = 0, nWork = 0, nOff = 0;
  for (let i = 1; i < days.length; i++) {
    const day = days[i];
    let w = 0, o = 0;
    for (let d = Math.max(days[i - 1] + 1, day - (MAX_SPREAD_DAYS - 1)); d <= day; d++) {
      if (workDays.has(d)) w++; else o++;
    }
    const k = byDay.get(day)!;
    const wt = 0.5 ** (Math.max(0, nowDay - day) / halfLifeDays);
    sww += wt * w * w; swo += wt * w * o; soo += wt * o * o; swk += wt * w * k; sok += wt * o * k;
    nWork += w; nOff += o;
  }
  const det = sww * soo - swo * swo;
  if (nWork < MIN_DAYS_PER_KIND || nOff < MIN_DAYS_PER_KIND || !(det > 0)) return null;
  const workKwh = (swk * soo - sok * swo) / det;
  const offKwh = (sok * sww - swk * swo) / det;
  return workKwh > 0 && offKwh > 0 ? { workKwh, offKwh } : null;
}

export interface NeedEstimate {
  ewmaKwh: number;
  rates: WorkOffRates | null;
  nextDayWork: boolean | null;   // null without a calendar
  plannedKwh: number;            // what tonight's plan uses
}

// null until ewmaDailyKwh has enough history. workDays null = no calendar.
export function needEstimate(sessions: PlanSession[], workDays: Set<number> | null, nowMs: number): NeedEstimate | null {
  const ewmaKwh = ewmaDailyKwh(sessions);
  if (ewmaKwh === null) return null;
  if (!workDays) return { ewmaKwh, rates: null, nextDayWork: null, plannedKwh: ewmaKwh };
  const rates = workOffRates(sessions, workDays, localDayNumber(nowMs));
  const nextDayWork = workDays.has(nextUseDay(nowMs));
  const plannedKwh = rates ? Math.max(ewmaKwh, nextDayWork ? rates.workKwh : rates.offKwh) : ewmaKwh;
  return { ewmaKwh, rates, nextDayWork, plannedKwh };
}

// Amps (2A steps, rounded up) that add `kwh` over `hours` (default the 8h
// window), clamped. Zero hours can't charge anything: maxAmps.
export function ampsFor(kwh: number, minAmps = 0, maxAmps = 48, hours = CHARGE_WINDOW_HOURS): number {
  if (!(hours > 0)) return maxAmps;
  const raw = Math.ceil(Math.max(0, kwh) / ((CHARGE_VOLTS / 1000) * hours) / 2) * 2;
  return Math.min(maxAmps, Math.max(minAmps, raw));
}

export interface TonightInput {
  dailyKwh: number;
  socPct: number | null | undefined;
  limitPct: number | null | undefined;
  packKwh: number;
  minAmps: number;
  maxAmps: number;
  arrivalFloorPct?: number | null;   // get home after the next day at no less than this
  arrivalDriveMargin?: number;       // ...after a day this many times dailyKwh (default 1)
}

// A vehicle's floor settings from config, with bad values dropped: floor
// 0..100 or none, margin >= 1.
export function arrivalFloorOf(v: { arrivalFloorPct?: unknown; arrivalDriveMargin?: unknown } | null | undefined):
  { arrivalFloorPct: number | null; arrivalDriveMargin: number } {
  const f = v?.arrivalFloorPct;
  const m = v?.arrivalDriveMargin;
  return {
    arrivalFloorPct: typeof f === 'number' && Number.isFinite(f) && f > 0 && f <= 100 ? f : null,
    arrivalDriveMargin: typeof m === 'number' && Number.isFinite(m) && m >= 1 ? m : 1,
  };
}

export interface TonightPlan {
  gapKwh: number | null;   // wall kWh to refill the gap below the charge limit; null if SoC/limit unknown
  // wall kWh that gets home at arrivalFloorPct after a day of
  // arrivalDriveMargin x dailyKwh (morning
  // SoC capped at the limit); null if SoC/limit unknown or no floor given
  floorKwh: number | null;
  tonightKwh: number;
  tonightAmps: number;
}

export function tonightPlan(p: TonightInput): TonightPlan {
  const soc = p.socPct;
  const limit = p.limitPct;
  const known = typeof soc === 'number' && typeof limit === 'number' && Number.isFinite(soc) && Number.isFinite(limit)
    && soc > 0 && limit > 0;
  const gapKwh = known ? Math.max(0, ((limit! - soc!) / 100) * p.packKwh) / CHARGE_EFFICIENCY : null;
  const catchUpKwh = p.dailyKwh + (gapKwh === null ? 0 : Math.max(0, gapKwh - p.dailyKwh) / CATCH_UP_NIGHTS);
  let floorKwh: number | null = null;
  if (known && typeof p.arrivalFloorPct === 'number' && Number.isFinite(p.arrivalFloorPct)) {
    const margin = typeof p.arrivalDriveMargin === 'number' && Number.isFinite(p.arrivalDriveMargin) ? Math.max(1, p.arrivalDriveMargin) : 1;
    const dayPct = (Math.max(0, p.dailyKwh) * margin * CHARGE_EFFICIENCY / p.packKwh) * 100;
    const morningPct = Math.min(limit!, p.arrivalFloorPct + dayPct);
    floorKwh = Math.max(0, ((morningPct - soc!) / 100) * p.packKwh) / CHARGE_EFFICIENCY;
  }
  const tonightKwh = Math.max(catchUpKwh, floorKwh ?? 0);
  return { gapKwh, floorKwh, tonightKwh, tonightAmps: ampsFor(tonightKwh, p.minAmps, p.maxAmps) };
}

// ---------------------------------------------------------------------------
// Shift-aware night plan, in battery % (EV charge plan #1/#2, Penn 2026-11-12).
//
// The car's schedule is always 00:00 and RIVIAN_WINDOW_HOURS long; the plan only *counts* the hours
// Penn can really charge in. The Rivian plan works in % and turns it into wall
// kWh with kwhPerPct (measured at the charger, so it already holds pack size
// and charging losses; the Tesla keeps tonightPlan above).
//
//  - With an arrival floor (the Rivian, 25%), the target is what tomorrow's
//    forecast driving needs: floor + day x margin, so the car gets home at
//    the floor (Penn 2026-11-13: "it should look at what tomorrow's forecast
//    driving is and plan to get us to that, using minimum amps it can").
//    The amps are the lowest that reach it. The car runs its schedule for the
//    whole window at those amps and stops at its own limit (70%), which is
//    the upper buffer ("use the car as the limiter"); so a night already past
//    the target still gets the minimum amps, and endPct is where the morning
//    really lands. The heat top-up cap doesn't apply here. This replaced the
//    put-back on work nights and the catch-up on off nights (2026-11-07).
//    Days off get the same floor and margin; their use is the average of
//    past days off minus outliers or the calendar, whichever is more
//    (needModels.offDayNeed + tripPlan.adjustForTrip; Penn: "or our
//    calendar, whichever is more ... plus the same buffers as a work day").
//  - Without a floor: work nights put back the day x margin (capped by the
//    heat top-up), off nights the day plus half of the rest of the gap.
//  - Never above the limit; a reach target above it sets raiseLimitTo.
//  - Short-night buffer: when the next night has < 11 planned hours, tonight
//    adds next need x hours lost / 11, if the limit has room.
// A peak cap (EV charge plan #9b) belongs in ampsForNeed, the one place the
// needed amps are computed.
// ---------------------------------------------------------------------------

export const HOME_BUFFER_MIN = 20;       // home this long after a shift ends
export const DEPART_BUFFER_MIN = 60;     // leaves this long before a shift starts
export const HEAT_FORECAST_HIGH_F = 90;  // Rev 11: at or above this tomorrow...
export const HEAT_TOPUP_LIMIT_PCT = 60;  // ...work nights stop topping up here
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

export interface Shift {
  day: number;       // local start date (days since 1970-01-01)
  startMs: number;
  endMs: number;
  uid?: string;
}

// Local wall-clock time on a day number, as epoch ms.
export function dayTimeMs(day: number, hour = 0, minute = 0): number {
  const d = new Date(day * DAY_MS);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute).getTime();
}

export interface WindowReading {
  startMs: number;
  endMs: number;
  hours: number;
}

export interface NightWindow extends WindowReading {
  conflict: boolean;           // shifts on the day (or the day before) disagree
  readings: WindowReading[];   // one per reading of the calendar; the safe one is the top-level window
}

function distinctShifts(list: Shift[]): Shift[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = `${s.startMs}|${s.endMs}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// The hours counted for the charge that serves `day` (the 00:00-window end window
// on the morning of `day`): from the previous day's shift end + 20 min (never
// before 00:00) to the day's shift start - 1h (never after the window end). Several
// shifts that disagree set `conflict` and give one reading each; the
// top-level window is the safe one, the fewest hours.
export function nightWindow(day: number, shifts: Shift[]): NightWindow {
  const midnight = dayTimeMs(day, 0);
  const windowEnd = dayTimeMs(day, RIVIAN_WINDOW_END_HOUR);
  const today = distinctShifts(shifts.filter((s) => s.day === day));
  const prev = distinctShifts(shifts.filter((s) => s.day === day - 1 && s.endMs + HOME_BUFFER_MIN * MIN_MS > midnight));
  const starts = prev.length ? prev.map((s) => s.endMs + HOME_BUFFER_MIN * MIN_MS) : [midnight];
  const ends = today.length ? today.map((s) => s.startMs - DEPART_BUFFER_MIN * MIN_MS) : [windowEnd];
  const readings: WindowReading[] = [];
  const seen = new Set<string>();
  for (const a of starts) {
    for (const b of ends) {
      const startMs = Math.max(midnight, a);
      const endMs = Math.min(windowEnd, b);
      const hours = Math.max(0, Math.min(RIVIAN_WINDOW_HOURS, (endMs - startMs) / HOUR_MS));
      const k = `${startMs}|${endMs}`;
      if (seen.has(k)) continue;
      seen.add(k);
      readings.push({ startMs, endMs, hours });
    }
  }
  const safe = readings.reduce((best, r) => (r.hours < best.hours ? r : best), readings[0]);
  return { ...safe, conflict: today.length > 1 || prev.length > 1, readings };
}

// The one place the needed amps come from (see the note above).
export function ampsForNeed(kwh: number, hours: number, minAmps: number, maxAmps: number): number {
  return ampsFor(kwh, minAmps, maxAmps, hours);
}

// The nightly plan rounds amps up to the next 2A step. When the step below it (never under
// minAmps) would end the night at most this many percentage points short of the need, that
// lower step is used instead: a 0.2% miss is not worth running the car 2A harder all night.
// Not used for overrides, trips, the late-start replan or the fill, which keep rounding up.
export const PLAN_SHORT_TOLERANCE_PCT = 0.5;

export function planAmpsForNeed(kwh: number, hours: number, minAmps: number, maxAmps: number, kwhPerPct: number): number {
  const up = ampsForNeed(kwh, hours, minAmps, maxAmps);
  const lower = up - 2;
  if (!(hours > 0) || !(kwhPerPct > 0) || lower < minAmps || lower <= 0) return up;
  const shortPct = (Math.max(0, kwh) - lower * (CHARGE_VOLTS / 1000) * hours) / kwhPerPct;
  return shortPct <= PLAN_SHORT_TOLERANCE_PCT ? lower : up;
}

export interface NightNext {
  hours: number;     // next night's planned hours
  usePct: number;    // next day's expected use, % of the battery
  isWork: boolean;
}

export interface NightPlanInput {
  isWork: boolean;
  socPct: number | null | undefined;     // SoC the plan starts from
  limitPct: number | null | undefined;
  usePct: number;                        // the day's expected use in %, no margin
  margin?: number;                       // x use for put-back and reach (default 1)
  floorPct?: number | null;              // arrival floor; null/absent = none
  topUpLimitPct?: number | null;         // work nights stop topping up here (heat cap); plans without a floor only
  windowHours: number;
  next?: NightNext | null;
  kwhPerPct: number;
  minAmps: number;
  maxAmps: number;
}

export interface NightPlan {
  isWork: boolean;
  windowHours: number;
  nextWindowHours: number | null;
  needPct: number;            // own need, % gained
  bufferPct: number;          // short-night buffer added
  totalPct: number;
  targetPct: number | null;   // SoC the morning should reach (soc + totalPct)
  reachPct: number | null;    // arrival floor + the day's use x margin (what the morning needs); null without a floor
  endPct: number | null;      // SoC the car really ends at: the whole window at `amps`, stopped by the limit
  gapPct: number | null;      // limit - soc
  kwh: number;                // totalPct x kwhPerPct, wall kWh
  amps: number | null;        // null when the window has no hours
  raiseLimitTo: number | null;
  shortfallPct: number;       // what can't be put in at maxAmps (tonight + the short night)
  shortfall: boolean;
  // Penn 2026-12-02: a day-off night always charges, for the whole window at minAmps or more. It is
  // held (offSkip) only when minAmps for the whole fixed window would run past the limit; later nights
  // carry the need.
  offSkip: boolean;
  offSafety: OffSafety | null;   // set when a safety exception kept or changed an off-night charge
  peak?: PeakView | null;     // Rev 18: set when the demand-aware planner chose tonight's amps
  heat?: boolean;             // tomorrow's forecast high is HEAT_FORECAST_HIGH_F+ (topUpLimitPct set)
}

// What the demand-aware planner (lib/peakPlan.ts) did with tonight.
export interface PeakView {
  charge: boolean;                 // tonight should charge (false: no need to plug in; the schedule still holds minAmps)
  plannedAmps: Array<number | null>;   // tonight and the next nights, null = no charge
  morningPct: number[];
  aimKw: number | null;            // forecast day peak outside the EV window x margin: the line tonight aims to stay under
  houseKw: number | null;          // the house's own night load
  headroomKw: number | null;       // room under the line (middle of the spread)
  evKw: number;                    // tonight's charger draw
  overKw: number;                  // how far tonight goes over the line, 0 = under it
  costUsd: number;                 // tonight's expected demand charge
  horizonUsd: number;              // the planned nights plus the charge still owed after them
}

const known = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

function needFor(p: {
  isWork: boolean; soc: number | null; limit: number | null; usePct: number; margin: number;
  floorPct: number | null; topUp: number | null;
}): { needPct: number; reachTargetPct: number | null; gapPct: number | null } {
  const day = Math.max(0, p.usePct);
  const reach = p.floorPct === null ? null : p.floorPct + day * p.margin;
  if (p.soc === null || p.limit === null) {
    return { needPct: p.isWork || reach !== null ? day * p.margin : day, reachTargetPct: reach, gapPct: null };
  }
  const gap = Math.max(0, p.limit - p.soc);
  let target: number;
  if (reach !== null) {
    target = Math.min(reach, p.limit);   // reach only; a reach above the limit sets raiseLimitTo
  } else if (p.isWork) {
    const cap = p.topUp === null ? p.limit : Math.min(p.limit, p.topUp);
    const putBack = Math.min(p.soc + day * p.margin, cap);
    target = putBack;
  } else {
    const catchUp = day + Math.max(0, gap - day) / CATCH_UP_NIGHTS;
    target = Math.min(p.soc + catchUp, Math.max(p.limit, p.soc));
  }
  return { needPct: Math.max(0, target - p.soc), reachTargetPct: reach, gapPct: gap };
}

// Amps the need would take spread over `hours` at the charger's voltage, before the minimum.
export function rawAmpsFor(kwh: number, hours: number): number {
  return hours > 0 ? Math.max(0, kwh) / ((CHARGE_VOLTS / 1000) * hours) : Infinity;
}

// Look-ahead (owner design, 2026-12-12): each upcoming day's need is spread only over the nights before
// it. For day k (1 = tomorrow, served by tonight) the charge needed through night k is the cumulative
// reach (day use x margin, summed) less what is banked above the floor; tonight takes the highest
// per-night rate over the next MAX_SPREAD_DAYS days. k = 1 is the plain reach-only need, so it never
// goes lower. Returns the % to add tonight (before the limit and amps), 0 when nothing is owed.
export function spreadAddPct(soc: number, floorPct: number, margin: number, usePct: number[]): number {
  let sum = 0, best = 0;
  for (let k = 1; k <= Math.min(MAX_SPREAD_DAYS, usePct.length); k++) {
    sum += Math.max(0, usePct[k - 1]) * margin;
    best = Math.max(best, (sum - (soc - floorPct)) / k);
  }
  return best;
}

// Tonight's plan with the look-ahead rate (see spreadAddPct): never below the plan's own need, never
// past the limit (the car stops there; what it can't take carries into tomorrow's banked energy).
export function spreadNight(
  plan: NightPlan, soc: number, limit: number, floorPct: number, margin: number, usePct: number[],
  kwhPerPct: number, minAmps: number, maxAmps: number,
): NightPlan {
  const hours = plan.windowHours;
  if (!(hours > 0)) return plan;
  const totalPct = Math.max(plan.totalPct, Math.min(spreadAddPct(soc, floorPct, margin, usePct), Math.max(0, limit - soc)));
  if (totalPct <= plan.totalPct + 1e-9) return plan;
  const amps = planAmpsForNeed(totalPct * kwhPerPct, hours, minAmps, maxAmps, kwhPerPct);
  return {
    ...plan, totalPct, bufferPct: Math.max(0, totalPct - plan.needPct), targetPct: soc + totalPct, kwh: totalPct * kwhPerPct, amps,
    endPct: amps === null ? soc : Math.max(soc, Math.min(limit, soc + (amps * (CHARGE_VOLTS / 1000) * hours) / kwhPerPct)),
  };
}

// Raise a charging night to NIGHT_FLOOR_AMPS (clamped to maxAmps). With the demand charge off, a
// night whose limit is the daily one runs at maxAmps instead (flat energy price: fewer hours at the
// car's fixed overhead = fewer losses); a trip charge above it keeps need-sized amps. Holds (offSkip), no-amps nights
// and a full car are untouched; the car's own limit still stops the night, so totalPct is capped there.
export function floorNight(
  plan: NightPlan, soc: number, limit: number, kwhPerPct: number, maxAmps: number, floorAmps?: number,
): NightPlan {
  const hours = plan.windowHours;
  if (plan.amps === null || plan.offSkip || !(hours > 0) || !(soc < limit)) return plan;
  // Demand charge off: a night with nothing to put in stays as planned (the plug-in rule holds it).
  if (floorAmps === undefined && !demandChargeOn() && !(plan.totalPct > 1e-9)) return plan;
  // Demand charge off, 90F+ tomorrow: no fill, the need-sized charge ends at reach. Calendar aging rises
  // with both SoC and heat, so a hot day parks at the lowest SoC that still makes the trip.
  if (floorAmps === undefined && !demandChargeOn() && plan.heat) return plan;
  // The fill to the limit is not a requirement: bufferPct (the plug-in rule's reach + buffer) stays as planned.
  const fill = floorAmps === undefined && !demandChargeOn() && limit <= DAILY_LIMIT_PCT;
  const floor = floorAmps ?? (fill ? maxAmps : NIGHT_FLOOR_AMPS);
  const amps = Math.min(maxAmps, Math.max(plan.amps, floor));
  if (amps === plan.amps) return plan;
  const gain = (amps * (CHARGE_VOLTS / 1000) * hours) / kwhPerPct;
  const totalPct = Math.max(plan.totalPct, Math.min(gain, limit - soc));
  return {
    ...plan, amps, totalPct, bufferPct: fill ? plan.bufferPct : Math.max(0, totalPct - plan.needPct), targetPct: soc + totalPct, kwh: totalPct * kwhPerPct,
    endPct: Math.max(soc, Math.min(limit, soc + gain)),
  };
}

// Day-off nights (Penn 2026-12-02): "nights before days off need to charge at 8a or more if more is
// required to meet our driving goal". The planner (peakPlan, withPeak) charges every such night for
// the whole fixed window at 8 A or more, and holds it only when the limit can't take 8 A for
// the whole window. 'floor' / 'next-night' / 'week' mark a charge kept by a safety exception.
export type OffSafety = 'floor' | 'next-night' | 'soc-unknown' | 'week' | 'limit';

export function nightPlan(p: NightPlanInput): NightPlan {
  const soc = known(p.socPct) ? p.socPct : null;
  const limit = known(p.limitPct) ? p.limitPct : null;
  const margin = typeof p.margin === 'number' && p.margin >= 1 ? p.margin : 1;
  const floorPct = typeof p.floorPct === 'number' && p.floorPct > 0 ? p.floorPct : null;
  const topUp = p.isWork && typeof p.topUpLimitPct === 'number' ? p.topUpLimitPct : null;
  const own = needFor({ isWork: p.isWork, soc, limit, usePct: p.usePct, margin, floorPct, topUp });

  const raiseLimitTo = own.reachTargetPct !== null && limit !== null && own.reachTargetPct > limit
    ? Math.min(100, Math.ceil(own.reachTargetPct)) : null;

  const hours = Math.max(0, p.windowHours);
  const maxPct = (h: number) => (p.maxAmps * (CHARGE_VOLTS / 1000) * h) / p.kwhPerPct;
  const tonightMaxPct = maxPct(hours);

  // Short-night buffer: the next night's need, from the SoC left after tonight
  // and the day between, in proportion to the hours it loses.
  let bufferPct = 0, nextShort = 0;
  if (p.next) {
    const after = soc !== null && limit !== null
      ? Math.min(soc + own.needPct, Math.max(limit, soc)) - Math.max(0, p.usePct) * margin : null;
    const nextNeed = needFor({
      isWork: p.next.isWork, soc: after === null ? null : Math.max(0, after), limit, usePct: p.next.usePct, margin, floorPct, topUp,
    }).needPct;
    const lost = Math.max(0, RIVIAN_WINDOW_HOURS - p.next.hours);
    if (lost > 0 && soc !== null && limit !== null) {
      const room = Math.max(0, limit - (soc + own.needPct));
      const canCharge = Math.max(0, tonightMaxPct - own.needPct);
      bufferPct = Math.min((nextNeed * lost) / RIVIAN_WINDOW_HOURS, room, canCharge);
    }
    nextShort = Math.max(0, nextNeed - maxPct(Math.max(0, p.next.hours)) - bufferPct);
  }

  const totalPct = own.needPct + bufferPct;
  const kwh = totalPct * p.kwhPerPct;
  const amps = hours > 0 ? planAmpsForNeed(kwh, hours, p.minAmps, p.maxAmps, p.kwhPerPct) : null;
  const shortfallPct = Math.max(0, own.needPct - tonightMaxPct) + nextShort;
  return {
    offSkip: false, offSafety: null, heat: typeof p.topUpLimitPct === 'number',
    isWork: p.isWork,
    windowHours: hours,
    nextWindowHours: p.next ? p.next.hours : null,
    needPct: own.needPct,
    bufferPct,
    totalPct,
    targetPct: soc === null ? null : soc + totalPct,
    reachPct: own.reachTargetPct,
    endPct: soc === null || amps === null ? null
      : Math.max(soc, Math.min(limit ?? 100, soc + (amps * (CHARGE_VOLTS / 1000) * hours) / p.kwhPerPct)),
    gapPct: own.gapPct,
    kwh,
    amps,
    raiseLimitTo,
    shortfallPct,
    shortfall: shortfallPct > 1e-9,
  };
}

// Work-day or off-day expected kWh from a NeedEstimate (raise-only vs the EWMA).
export function plannedFor(est: Pick<NeedEstimate, 'ewmaKwh' | 'rates'>, isWork: boolean): number {
  return est.rates ? Math.max(est.ewmaKwh, isWork ? est.rates.workKwh : est.rates.offKwh) : est.ewmaKwh;
}

// Rev 11: work nights top up only to 60% when tomorrow's forecast high is 90F+.
export function topUpLimitFor(forecastHighF: number | null | undefined): number | null {
  return typeof forecastHighF === 'number' && forecastHighF >= HEAT_FORECAST_HIGH_F ? HEAT_TOPUP_LIMIT_PCT : null;
}

export interface TonightInputs {
  day: number;                   // the day the coming charge serves
  shifts: Shift[];
  workDays: Set<number> | null;  // null = no calendar: every day plans as an off day
  usePctWork: number;            // expected use per kind of day, in %
  usePctOff: number;
  // Days with a typed need: the day's total driving in %. It only raises the work/off figure for
  // that day (max), for tonight and for the next night's short-night buffer.
  usePctByDay?: Record<number, number> | null;
  socPct: number | null | undefined;
  limitPct: number | null | undefined;
  margin?: number;
  floorPct?: number | null;
  topUpLimitPct?: number | null;
  kwhPerPct: number;
  minAmps: number;
  maxAmps: number;
  // Rev 18: room under the day peak for tonight and the next nights (lib/peakForecast.ts). Absent or
  // null: the plain lowest-amps plan.
  peak?: PeakNightIn[] | null;
}

export interface TonightResult {
  day: number;
  isWork: boolean;
  window: NightWindow;
  nextWindow: NightWindow;
  conflict: boolean;
  plan: NightPlan;        // tonight's: the reading that needs the most amps
  readings: NightPlan[];  // one per reading of the calendar
  // The demand planner's inputs without the SoC, so the plug-in decision can rerun it from the
  // car's real SoC. null when it didn't run (off, no limit or no floor).
  peakInput: Omit<PeakPlanInput, 'socPct'> | null;
}

// nightPlan for tonight, run once per reading of a conflicting calendar
// (window and next night); tonight uses whichever needs the most charge.
export function planTonight(p: TonightInputs): TonightResult {
  const isWork = !!p.workDays?.has(p.day);
  const nextIsWork = !!p.workDays?.has(p.day + 1);
  const window = nightWindow(p.day, p.shifts);
  const nextWindow = nightWindow(p.day + 1, p.shifts);
  const useOn = (day: number, work: boolean) => Math.max(work ? p.usePctWork : p.usePctOff, p.usePctByDay?.[day] ?? 0);
  const readings: NightPlan[] = [];
  for (const w of window.readings) {
    for (const n of nextWindow.readings) {
      readings.push(nightPlan({
        isWork, socPct: p.socPct, limitPct: p.limitPct, usePct: useOn(p.day, isWork),
        margin: p.margin, floorPct: p.floorPct, topUpLimitPct: p.topUpLimitPct, windowHours: w.hours,
        next: { hours: n.hours, usePct: useOn(p.day + 1, nextIsWork), isWork: nextIsWork },
        kwhPerPct: p.kwhPerPct, minAmps: p.minAmps, maxAmps: p.maxAmps,
      }));
    }
  }
  const rank = (x: NightPlan) => (x.amps === null ? -1 : x.amps);
  let plan = readings.reduce((best, r) => (rank(r) > rank(best) || (rank(r) === rank(best) && r.totalPct > best.totalPct) ? r : best), readings[0]);

  // Rev 18: the demand-aware amps over tonight and the next two nights (safe windows).
  const limit = known(p.limitPct) ? p.limitPct : null;
  const floor = typeof p.floorPct === 'number' && p.floorPct > 0 ? p.floorPct : null;
  let peakInput: Omit<PeakPlanInput, 'socPct'> | null = null;
  if (p.peak && limit !== null && floor !== null) {
    // Tonight through the end of the next work stretch (Penn 2026-12-02: days off bank charge at
    // low amps for the work week), at least the old three nights, at most PEAK_HORIZON_MAX.
    const count = horizonNights(p.day, p.workDays);
    const hours = Array.from({ length: count }, (_, k) => (k === 0 ? window.hours : k === 1 ? nextWindow.hours : nightWindow(p.day + k, p.shifts).hours));
    const nights: PeakHorizonNight[] = hours.map((h, k) => ({
      ...(p.peak![k] ?? { aimKw: null, houseKw: null, headroomKw: [] }),
      hours: h,
      usePct: useOn(p.day + k, !!p.workDays?.has(p.day + k)),
      offDay: p.workDays ? !p.workDays.has(p.day + k) : false,
    }));
    const margin = typeof p.margin === 'number' && p.margin >= 1 ? p.margin : 1;
    peakInput = { limitPct: limit, floorPct: floor, margin, kwhPerPct: p.kwhPerPct, nights, minAmps: p.minAmps, maxAmps: p.maxAmps };
    if (known(p.socPct)) plan = withPeak(plan, planNights({ ...peakInput, socPct: p.socPct }), nights[0], p.socPct, limit, p.kwhPerPct, p.minAmps, p.maxAmps);
  } else if (known(p.socPct) && limit !== null) {
    // The 7-day spread and the day-off bank charge ahead of need to flatten the peak: demand charge only.
    if (floor !== null && demandChargeOn()) {
      const margin = typeof p.margin === 'number' && p.margin >= 1 ? p.margin : 1;
      const uses = Array.from({ length: MAX_SPREAD_DAYS }, (_, k) => useOn(p.day + k, !!p.workDays?.has(p.day + k)));
      plan = spreadNight(plan, p.socPct, limit, floor, margin, uses, p.kwhPerPct, p.minAmps, p.maxAmps);
    }
    if (!isWork && demandChargeOn()) plan = offNightWithoutPeak(plan, p.socPct, limit, p.kwhPerPct, p.minAmps, p.maxAmps);
    plan = floorNight(plan, p.socPct, limit, p.kwhPerPct, p.maxAmps);
  }
  return { day: p.day, isWork, window, nextWindow, conflict: window.conflict || nextWindow.conflict, plan, readings, peakInput };
}

// Nights the demand planner looks at: serve day through the last day of the next work stretch,
// 3 at least (the old horizon), PEAK_HORIZON_MAX at most; 3 without a calendar.
export function horizonNights(day: number, workDays: Set<number> | null): number {
  if (!workDays) return 3;
  let first = -1;
  for (let k = 0; k < PEAK_HORIZON_MAX; k++) if (workDays.has(day + k)) { first = k; break; }
  if (first < 0) return 3;
  let end = first;
  while (end + 1 < PEAK_HORIZON_MAX && workDays.has(day + end + 1)) end++;
  return Math.max(3, Math.min(PEAK_HORIZON_MAX, end + 1));
}

// Day-off night with no peak forecast (Penn 2026-12-02): the same rule as the planner. If minAmps for
// the whole fixed window fits under the limit, charge at least that much, the target at that morning;
// otherwise hold (offSkip) unless the night has a need of its own.
export function offNightWithoutPeak(
  plan: NightPlan, soc: number, limit: number, kwhPerPct: number, minAmps: number, maxAmps: number,
): NightPlan {
  const hours = plan.windowHours;
  if (!(hours > 0)) return plan;
  const bankPct = (minAmps * (CHARGE_VOLTS / 1000) * RIVIAN_WINDOW_HOURS) / kwhPerPct;
  if (soc + bankPct > limit + 1e-9) {
    return plan.needPct > 1e-9 ? plan : { ...plan, offSkip: true };
  }
  const totalPct = Math.max(plan.totalPct, bankPct);
  const amps = planAmpsForNeed(totalPct * kwhPerPct, hours, minAmps, maxAmps, kwhPerPct);
  return {
    ...plan, totalPct, bufferPct: Math.max(0, totalPct - plan.needPct), targetPct: soc + totalPct, kwh: totalPct * kwhPerPct, amps,
    endPct: amps === null ? soc : Math.max(soc, Math.min(limit, soc + (amps * (CHARGE_VOLTS / 1000) * hours) / kwhPerPct)),
  };
}

// The 0.5-point shortfall tolerance (planAmpsForNeed) does not apply when the peak planner is on:
// its shortfall cost picks the higher step.
// Tonight's plan with the demand planner's amps. It never goes below what tonight's own need
// takes; a night that needs no charge still holds the minimum on the schedule (a disabled
// schedule would charge at once) and says no need to plug in. The target becomes the lowest
// morning that keeps the next nights reachable (it replaces the short-night buffer).
export function withPeak(
  plan: NightPlan, c: PeakChoice, night: PeakHorizonNight, soc: number, limit: number,
  kwhPerPct: number, minAmps: number, maxAmps: number,
): NightPlan {
  const hours = plan.windowHours;
  if (!(hours > 0)) return plan;
  const ownAmps = plan.needPct > 1e-9 ? planAmpsForNeed(plan.needPct * kwhPerPct, hours, minAmps, maxAmps, kwhPerPct) : null;
  const pick = c.amps[0];
  const charge = pick !== null || ownAmps !== null;
  const amps = Math.max(pick ?? 0, ownAmps ?? 0, minAmps);
  // The target is the planner's chosen morning, so the whole night runs and banks what the later
  // nights were planned to rely on (a partial charge would stop at the minimum and bank nothing).
  const planned = pick !== null ? Math.min(limit, c.morningPct[0]) - soc : 0;
  const totalPct = Math.max(plan.needPct, c.requiredPct[0] - soc, planned, 0);
  // The peak plan can ask for more than the plain need (the morning the next nights require).
  // A day off is held only when the limit can't take 8 A for the whole window (no own need, no charge picked).
  const offSkip = !plan.isWork && !charge;
  const room = night.headroomKw.length ? [...night.headroomKw].sort((a, b) => a - b)[Math.floor(night.headroomKw.length / 2)] : null;
  return {
    ...plan,
    offSkip,
    offSafety: plan.offSafety ?? (c.relaxed && !plan.isWork && charge ? 'week' : null),
    bufferPct: Math.max(0, totalPct - plan.needPct),
    totalPct,
    targetPct: soc + totalPct,
    kwh: totalPct * kwhPerPct,
    amps,
    endPct: charge ? Math.max(soc, Math.min(limit, soc + (amps * (CHARGE_VOLTS / 1000) * hours) / kwhPerPct)) : soc,
    peak: {
      charge,
      plannedAmps: c.amps,
      morningPct: c.morningPct,
      aimKw: night.aimKw,
      houseKw: night.houseKw,
      headroomKw: room,
      evKw: charge ? amps * KW_PER_AMP : 0,
      overKw: charge ? overKwOf(amps, night.headroomKw) : 0,
      costUsd: charge ? nightCostUsd(amps, night.headroomKw) : 0,
      horizonUsd: c.totalUsd,
    },
  };
}

// #6b: Midknight-only history. Rows from before `since` (YYYY-MM-DD, local
// midnight) are the previous Rivian's. No/garbled `since` keeps everything.
export function historyStartMs(since: unknown): number | null {
  const m = typeof since === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(since) : null;
  return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : null;
}

export function sinceHistoryStart<T extends { startedAt: string }>(rows: T[], since: unknown): T[] {
  const from = historyStartMs(since);
  if (from === null) return rows;
  return rows.filter((r) => Date.parse(r.startedAt) >= from);
}
