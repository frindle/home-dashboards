// Runs the Tesla solar-surplus decision (teslaSolar.ts) from the /api/dashboard
// poll, which instrumentation.ts already triggers every 30 s. Off unless
// solarCharging.enabled. Reads the telemetry state that poll already holds,
// never wakes the car, never throws.
import { readConfig } from '@/lib/config';
import { readSolarLive } from '@/lib/solaredge';
import { readSiteLoadW, setChargingAmps, startCharging, stopCharging, type TeslaVehicleState } from '@/lib/tesla';
import { decideSolarCharge, DEFAULT_VOLTS } from '@/lib/teslaSolar';

// shortcut: last command time lives in memory, so a restart allows one early command; persist if that matters.
let lastCommandAtMs: number | null = null;
let lastAmps = 0;
let busy = false;

export async function runTeslaSolarControl(state: TeslaVehicleState | null, atHome: boolean | null): Promise<void> {
  if (busy || !state) return;
  busy = true;
  try {
    const cfg = readConfig();
    const sc = cfg.solarCharging;
    if (!sc.enabled) return;

    const volts = state.chargerVoltage > 0 ? state.chargerVoltage : DEFAULT_VOLTS;
    const teslaDrawW = state.isCharging
      ? (state.chargerPowerKw > 0 ? state.chargerPowerKw * 1000 : state.chargerActualCurrentA * volts)
      : 0;
    const base = {
      enabled: true, teslaDrawW, voltage: state.chargerVoltage || null, online: state.online, atHome,
      pluggedIn: state.isPluggedIn, isCharging: state.isCharging, socPct: state.chargePercent ?? null,
      limitPct: state.chargeLimit ?? null,
      currentAmps: state.isCharging ? Math.round(state.chargerActualCurrentA) : lastAmps,
      nightSocFloorPct: sc.nightSocFloorPct, nowMs: Date.now(), lastCommandAtMs,
    };

    // Grid export = solar production - house load. Only fetch the inputs once the
    // car state could possibly lead to a command (the pure function re-checks all of it).
    let gridExportW = 0;
    let action = decideSolarCharge({ ...base, gridExportW });
    if (action.type === 'none') {
      if (!base.online || atHome !== true || !base.pluggedIn) return;
      const [solar, loadW] = [await readSolarLive(), await readSiteLoadW(cfg.energySite.id)];
      if (!solar.enabled || !solar.reachable || loadW === null) return; // no trustworthy surplus: do nothing
      gridExportW = solar.acPowerW - loadW;
      action = decideSolarCharge({ ...base, gridExportW });
    }
    if (action.type === 'none') return;

    const vin = cfg.vehicles.tesla.vin;
    lastCommandAtMs = Date.now(); // stamped before sending so a failure is not retried at once
    if (action.type === 'stop') {
      await stopCharging(vin);
    } else {
      lastAmps = action.amps;
      await setChargingAmps(vin, action.amps);
      if (action.type === 'start') await startCharging(vin);
    }
    console.log(`[tesla-solar] ${action.type}${'amps' in action ? ` ${action.amps}A` : ''}`);
  } catch (e) {
    console.log(`[tesla-solar] error ${String(e).slice(0, 120)}`);
  } finally {
    busy = false;
  }
}
