import { NextRequest } from 'next/server';
import { jeepLogin, writeJeepTokens, readJeepTokens, jeepConnected, refreshJeepIfDue, JeepAuthError } from '@/lib/jeep';
import { readConfig, writeConfig } from '@/lib/config';
import { clearJeepReauthRequired, readFlags } from '@/lib/sessionFlags';

export const dynamic = 'force-dynamic';

// POST /api/jeep/auth
// Body: { email, password }
// Logs in ONCE (a failed login is never retried: lockout risk), stores the
// credentials in config and clears the reauth flag.
export async function POST(req: NextRequest) {
  try {
    const { email, password } = await req.json() as { email: string; password: string };
    if (!email || !password) {
      return Response.json({ error: 'email and password required' }, { status: 400 });
    }
    // A mistyped password must not halt a connection that still works.
    const wasFlagged = !!readFlags().jeep_reauth_required;
    try {
      writeJeepTokens(await jeepLogin(email, password));
    } catch (e) {
      if (!wasFlagged) clearJeepReauthRequired();
      throw e;
    }
    const cfg = readConfig();
    cfg.vehicles.jeep = { ...cfg.vehicles.jeep, email, password };
    writeConfig(cfg);
    clearJeepReauthRequired();
    void refreshJeepIfDue();
    return Response.json({ type: 'success' });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : 'login failed' }, { status: e instanceof JeepAuthError ? 401 : 502 });
  }
}

// GET /api/jeep/auth — check connection status
export async function GET() {
  return Response.json({ connected: jeepConnected(), savedAt: readJeepTokens()?.savedAt ?? null });
}
