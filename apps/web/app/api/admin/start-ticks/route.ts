import { NextResponse, type NextRequest } from 'next/server';
import { startTickHealthFrom } from '@/lib/coins/admin';
import { supervisorEnv } from '@/lib/server/env';
import { verifyAdminSession } from '@/lib/server/session';
import { ADMIN_COOKIE } from '@/lib/server/session-core';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/admin/start-ticks: the start-tick mirror's last run, for the admin console's launch factory panel. Read
 * server-side from the supervisor's public `/health` (`startTicks`, apps/supervisor/src/api.ts) at `SUPERVISOR_URL`,
 * which the browser cannot reach. Admin session cookie only; read-only. `{reachable, startTicks}`: `reachable` false
 * when the supervisor is not configured or did not answer, `startTicks` null while the mirror is off or has not run.
 */
export async function GET(req: NextRequest) {
  const admin = await verifyAdminSession(req.cookies.get(ADMIN_COOKIE)?.value);
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE });
  const { url } = supervisorEnv();
  if (!url) return NextResponse.json({ reachable: false, startTicks: null }, { headers: NO_STORE });
  try {
    const res = await fetch(`${url}/health`, { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return NextResponse.json({ reachable: false, startTicks: null }, { headers: NO_STORE });
    return NextResponse.json({ reachable: true, startTicks: startTickHealthFrom(await res.json()) }, { headers: NO_STORE });
  } catch (err) {
    console.warn('admin start-ticks: supervisor health failed', (err as Error).message);
    return NextResponse.json({ reachable: false, startTicks: null }, { headers: NO_STORE });
  }
}
