// Demand-aware amps for the coming nights (EV plan Rev 18). Pure: node:test loads it directly.
//
// The goal (Penn 11-12): make sure each morning has enough charge (25% home after the day's use
// x 1.1) and keep the daily demand charge as low as possible, aiming to stay under the day's peak
// outside the charging window. A charging night's draw is set by its amps, not its hours, so a
// night that charges runs the whole window at one amp setting and the car's limit stops it.
//
// Every amp setting (or no charge) is tried for tonight and the next two nights. Each plan is
// scored by, in order: charge short of a morning's need, the expected demand charge (over the
// room left under the line, averaged over the room spread, plus the cost of the charge still
// owed after the last night), the most any night goes over, then the higher morning tonight
// (charge that costs nothing now is charge that doesn't cost later). Tonight's amps come from the
// best plan; the plan is redone every write slot with the real state.

export const DEMAND_USD_PER_KW_DAY = 0.14;   // reported NV Energy rate from 2027-01-01 (Rev 14)
export const KW_PER_AMP = 240 / 1000;
export const AMP_STEP = 2;
const SHORT_USD_PER_PCT = 50;               // far above any demand cost: never short to save money
const COST_EPS = 0.005;
// The one switch for the NV Energy daily demand charge (reported $0.14/kW-day from 2027-01-01, now
// known not to be happening). Off (default): the lowest-rate EV window 00:00-08:00 at efficient amps.
// DEMAND_CHARGE=1 brings back the 2026-12-12 demand behaviour (11 h window, 11:15 forecast write,
// 8 A floor, spread, and the demand planner when RIVIAN_PEAK_PLAN=1).
export const demandChargeOn = (): boolean => process.env.DEMAND_CHARGE === '1';
// The demand planner (lib/rivianNightPlan.ts peakNightsNow): needs the switch AND its own opt-in.
export const peakPlannerOn = (): boolean => demandChargeOn() && process.env.RIVIAN_PEAK_PLAN === '1';
// The Rivian's charge window, 00:00-08:00, or 00:00-11:00 with the demand charge on (keep charging
// through the morning, which lowers the amps and so the night's grid peak). Read once at load.
// The Tesla keeps 8 h (chargePlan.ts CHARGE_WINDOW_HOURS).
export const RIVIAN_WINDOW_HOURS = demandChargeOn() ? 11 : 8;
const FULL_WINDOW_HOURS = RIVIAN_WINDOW_HOURS;
export const PEAK_HORIZON_MAX = 7;           // nights planned together: through the next work stretch, at most this many
export const BRUTE_FORCE_NIGHTS = 3;         // up to this many nights the full search runs; longer horizons use the DP
const SOC_GRID_PCT = 0.5;                    // the DP's SoC step (rounded down: never counts charge it lacks)

export interface PeakNightIn {
  aimKw: number | null;     // the line to stay under (display)
  houseKw: number | null;   // the house's night load (display)
  headroomKw: number[];     // room under the line, equal-weight scenarios; [] = unknown (no room)
}

export interface PeakHorizonNight extends PeakNightIn {
  hours: number;            // charge hours that night
  usePct: number;           // the day's expected use in %, no margin
  // A day off (Penn 2026-12-02): the night always charges, 8 A or more for the whole fixed window (11 h); it is
  // held only when 8 A for the whole window would run past the limit (never a partial night).
  offDay?: boolean;
}

export interface PeakPlanInput {
  socPct: number;           // SoC going into tonight
  limitPct: number;
  floorPct: number;
  margin: number;
  kwhPerPct: number;
  nights: PeakHorizonNight[];   // [0] = tonight
  minAmps: number;
  maxAmps: number;
}

export interface PeakChoice {
  amps: Array<number | null>;   // per night; null = no charge
  morningPct: number[];
  requiredPct: number[];        // lowest morning per night that keeps every later morning reachable
  overKw: number[];             // middle scenario: kW over the line, 0 = under it
  costUsd: number[];            // expected demand charge per night
  totalUsd: number;             // the nights plus the charge still owed after them
  shortPct: number;             // morning charge missing over the horizon (0 unless even 48A can't)
  // The day-off whole-night rule could not be kept without a morning going short, so the rule was
  // dropped for this plan (the safety exception: low-SoC floor / the next work day's need).
  relaxed?: boolean;
}

const scenarios = (n: PeakNightIn) => (n.headroomKw.length ? n.headroomKw : [0]);
const middle = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

export function nightCostUsd(amps: number | null, headroomKw: number[]): number {
  if (!amps) return 0;
  const hs = headroomKw.length ? headroomKw : [0];
  return hs.reduce((s, h) => s + DEMAND_USD_PER_KW_DAY * Math.max(0, amps * KW_PER_AMP - Math.max(0, h)), 0) / hs.length;
}

export function overKwOf(amps: number | null, headroomKw: number[]): number {
  if (!amps) return 0;
  return Math.max(0, amps * KW_PER_AMP - Math.max(0, middle(headroomKw.length ? headroomKw : [0])));
}

export function ampSteps(minAmps: number, maxAmps: number): number[] {
  const out: number[] = [];
  for (let a = minAmps; a < maxAmps; a += AMP_STEP) out.push(a);
  out.push(maxAmps);
  return out;
}

const gainPct = (amps: number, hours: number, kwhPerPct: number) => (amps * KW_PER_AMP * hours) / kwhPerPct;

// The amp choices for a night at `soc` (SoC at the night's start). A day off with the rule on must
// charge (hold only when nothing fits), at an amp setting at `amps` when that amp setting for the whole fixed 11 h still fits under
// the limit: charging stops at the limit, which would make it a partial night.
function optionsFor(night: PeakHorizonNight, soc: number, p: PeakPlanInput, steps: number[], rule: boolean): Array<number | null> {
  if (!(night.hours > 0) || soc >= p.limitPct) return [null];
  if (!rule || !night.offDay) return [null, ...steps];
  // Days off always charge, for the whole window at 8 A or more; they hold only when even the
  // minimum 8 A for the whole window would run past the limit.
  const fits = steps.filter((a) => soc + gainPct(a, FULL_WINDOW_HOURS, p.kwhPerPct) <= p.limitPct + 1e-9);
  return fits.length ? fits : [null];
}

export function morningOf(soc: number, amps: number | null, hours: number, limit: number, kwhPerPct: number): number {
  if (!amps || hours <= 0 || soc >= limit) return soc;
  return Math.min(limit, soc + gainPct(amps, hours, kwhPerPct));
}

// Lowest amps (in steps) that add `pct` over `hours`; maxAmps when even that falls short.
function ampsToAdd(pct: number, hours: number, p: PeakPlanInput): number | null {
  if (pct <= 1e-9) return null;
  for (const a of ampSteps(p.minAmps, p.maxAmps)) if (gainPct(a, hours, p.kwhPerPct) >= pct - 1e-9) return a;
  return p.maxAmps;
}

export function requiredMornings(p: PeakPlanInput): number[] {
  const n = p.nights;
  const need = n.map((x) => Math.min(p.limitPct, p.floorPct + Math.max(0, x.usePct) * p.margin));
  const req = need.slice();
  for (let k = n.length - 2; k >= 0; k--) {
    const nextMax = n[k + 1].hours > 0 ? gainPct(p.maxAmps, n[k + 1].hours, p.kwhPerPct) : 0;
    req[k] = Math.min(p.limitPct, Math.max(need[k], req[k + 1] - nextMax + Math.max(0, n[k].usePct) * p.margin));
  }
  return req;
}

interface Scored { amps: Array<number | null>; morning: number[]; cost: number[]; total: number; short: number; maxOver: number; sumAmps: number }

function planBrute(p: PeakPlanInput, rule: boolean): PeakChoice {
  const n = p.nights;
  const steps = ampSteps(p.minAmps, p.maxAmps);
  const need = n.map((x) => Math.min(p.limitPct, p.floorPct + Math.max(0, x.usePct) * p.margin));
  const meanUse = n.reduce((s, x) => s + Math.max(0, x.usePct), 0) / Math.max(1, n.length);
  const owedNeed = Math.min(p.limitPct, p.floorPct + meanUse * p.margin);
  const pooled = n.flatMap((x) => scenarios(x));

  let best: Scored | null = null;
  const better = (a: Scored, b: Scored): boolean => {
    if (Math.abs(a.short - b.short) > 1e-6) return a.short < b.short;
    if (Math.abs(a.total - b.total) > COST_EPS) return a.total < b.total;
    if (Math.abs(a.maxOver - b.maxOver) > 1e-6) return a.maxOver < b.maxOver;
    if (Math.abs(a.morning[0] - b.morning[0]) > 1e-6) return a.morning[0] > b.morning[0];
    return a.sumAmps < b.sumAmps;
  };

  const amps: Array<number | null> = new Array(n.length).fill(null);
  const morning: number[] = new Array(n.length).fill(0);
  const walk = (k: number, soc: number) => {
    if (k === n.length) {
      let short = 0, total = 0, maxOver = 0, sumAmps = 0;
      const cost: number[] = [];
      for (let i = 0; i < n.length; i++) {
        short += Math.max(0, need[i] - morning[i]);
        const c = nightCostUsd(amps[i], scenarios(n[i]));
        cost.push(c);
        total += c;
        maxOver = Math.max(maxOver, overKwOf(amps[i], scenarios(n[i])));
        sumAmps += amps[i] ?? 0;
      }
      // The charge still owed after the last night, as one full night at the pooled room.
      const owed = Math.max(0, owedNeed - soc);
      const owedAmps = ampsToAdd(owed, FULL_WINDOW_HOURS, p);
      total += nightCostUsd(owedAmps, pooled);
      const owedShort = owedAmps === null ? 0 : Math.max(0, owed - gainPct(owedAmps, FULL_WINDOW_HOURS, p.kwhPerPct));
      total += SHORT_USD_PER_PCT * (short + 0.5 * owedShort);
      const s: Scored = { amps: amps.slice(), morning: morning.slice(), cost, total, short, maxOver, sumAmps };
      if (!best || better(s, best)) best = s;
      return;
    }
    const opts = optionsFor(n[k], soc, p, steps, rule);
    for (const a of opts) {
      amps[k] = a;
      morning[k] = morningOf(soc, a, n[k].hours, p.limitPct, p.kwhPerPct);
      walk(k + 1, Math.max(0, morning[k] - Math.max(0, n[k].usePct) * p.margin));
    }
    amps[k] = null;
  };
  walk(0, p.socPct);

  const b = best as unknown as Scored;
  return {
    amps: b.amps,
    morningPct: b.morning,
    requiredPct: requiredMornings(p),
    overKw: b.amps.map((a, i) => overKwOf(a, scenarios(n[i]))),
    costUsd: b.cost,
    totalUsd: b.total,
    shortPct: b.short,
  };
}


// ---- longer horizons: DP over the SoC grid --------------------------------------------------
// Scored like planBrute, except the order is: shortfall, then the lowest amp level every night can
// stay under (the flattest week), then the demand charge, then the higher morning tonight. The
// level is found by trying each cap in turn (at most ~21), each a DP over (night, SoC step) with
// ~22 choices: about 7 x 200 x 22 x 21 cheap steps per run.
interface Cell { value: number; short: number; from: number; amps: number | null; morning: number; soc: number }

function planDp(p: PeakPlanInput, rule: boolean): PeakChoice {
  const n = p.nights;
  const steps = ampSteps(p.minAmps, p.maxAmps);
  const need = n.map((x) => Math.min(p.limitPct, p.floorPct + Math.max(0, x.usePct) * p.margin));
  const G = Math.floor(100 / SOC_GRID_PCT) + 1;
  const gridOf = (soc: number) => Math.max(0, Math.min(G - 1, Math.floor(soc / SOC_GRID_PCT + 1e-9)));
  const costTab = n.map((x) => new Map<number, number>(steps.map((a) => [a, nightCostUsd(a, scenarios(x))])));

  const run = (cap: number) => {
    const layers: Array<Array<Cell | null>> = [new Array<Cell | null>(G).fill(null)];
    layers[0][gridOf(p.socPct)] = { value: 0, short: 0, from: -1, amps: null, morning: p.socPct, soc: p.socPct };
    for (let k = 0; k < n.length; k++) {
      const next = new Array<Cell | null>(G).fill(null);
      for (let g = 0; g < G; g++) {
        const cur = layers[k][g];
        if (!cur) continue;
        const opts = optionsFor(n[k], cur.soc, p, steps, rule).filter((a) => a === null || a <= cap);
        for (const a of opts) {
          const morning = morningOf(cur.soc, a, n[k].hours, p.limitPct, p.kwhPerPct);
          const short = Math.max(0, need[k] - morning);
          const cost = a === null ? 0 : (costTab[k].get(a) as number);
          const after = Math.max(0, morning - Math.max(0, n[k].usePct) * p.margin);
          const ng = gridOf(after);
          const value = cur.value + SHORT_USD_PER_PCT * short + cost - (k === 0 ? 1e-4 * morning : 0) + 1e-7 * (a ?? 0);
          const old = next[ng];
          if (!old || value < old.value - 1e-12) next[ng] = { value, short: cur.short + short, from: g, amps: a, morning, soc: after };
        }
      }
      layers.push(next);
    }
    let endG = -1;
    layers[n.length].forEach((c, g) => { if (c && (endG < 0 || c.value < (layers[n.length][endG] as Cell).value)) endG = g; });
    return endG < 0 ? null : { layers, endG, short: (layers[n.length][endG] as Cell).short };
  };

  const open = run(p.maxAmps) as NonNullable<ReturnType<typeof run>>;
  let pick = open;
  for (const cap of steps) {
    if (cap >= p.maxAmps) break;
    const r = run(cap);
    if (r && r.short <= open.short + 1e-6) { pick = r; break; }
  }
  const amps: Array<number | null> = new Array(n.length).fill(null);
  const morning: number[] = new Array(n.length).fill(0);
  let g = pick.endG;
  for (let k = n.length; k >= 1; k--) {
    const c = pick.layers[k][g] as Cell;
    amps[k - 1] = c.amps; morning[k - 1] = c.morning; g = c.from;
  }
  const costs = amps.map((a, i) => nightCostUsd(a, scenarios(n[i])));
  return {
    amps, morningPct: morning, requiredPct: requiredMornings(p),
    overKw: amps.map((a, i) => overKwOf(a, scenarios(n[i]))),
    costUsd: costs, totalUsd: costs.reduce((x, c) => x + c, 0), shortPct: pick.short,
  };
}

// Tonight and the nights after it, through the next work stretch (at most PEAK_HORIZON_MAX). Up to
// BRUTE_FORCE_NIGHTS nights the full search runs (unchanged); longer horizons use the DP. The day-off
// whole-night rule is dropped for the plan (relaxed) when keeping it leaves a morning short.
export function planNights(p: PeakPlanInput): PeakChoice {
  const nights = p.nights.slice(0, PEAK_HORIZON_MAX);
  const q = { ...p, nights };
  const solve = (rule: boolean) => (nights.length <= BRUTE_FORCE_NIGHTS ? planBrute(q, rule) : planDp(q, rule));
  const ruled = solve(true);
  if (ruled.shortPct <= 1e-6 || !nights.some((x) => x.offDay)) return ruled;
  const free = solve(false);
  return free.shortPct < ruled.shortPct - 1e-6 ? { ...free, relaxed: true } : ruled;
}
