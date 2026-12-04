import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, newSessionId, signToken } from '@/lib/server/session-core';
import { GET } from './route';

/**
 * `GET /api/admin/start-ticks`: the start-tick mirror's last run for the console, read server-side from the
 * supervisor's `/health`. Owner-only, read-only, never cached; a supervisor that is missing or does not answer is
 * `reachable: false`, never an error page.
 */
const ADMIN = '0x4000000000000000000000000000000000000004';
const STRANGER = '0x5000000000000000000000000000000000000005';
const RUN = { at: '2026-12-04T11:48:00.000Z', ran: true, dryRun: false, tracked: 457, equal: 452, planned: 3, updated: 3, capped: 1, misaligned: 0, unlisted: 1, failure: null, sourceQuietDays: 2 };

const cookie = (address: string, ttlSec = 600) => signToken({ a: address, e: Math.floor(Date.now() / 1000) + ttlSec, k: 'admin', s: newSessionId() });
const request = (token?: string) => new NextRequest('https://bootr.fun/api/admin/start-ticks', token ? { headers: { cookie: `${ADMIN_COOKIE}=${token}` } } : undefined);

let upstream: string[];
let answer: () => Response | Promise<Response>;
beforeEach(() => {
  vi.stubEnv('SESSION_SECRET', 'a-session-secret-of-enough-length');
  vi.stubEnv('ADMIN_ADDRESSES', ADMIN);
  vi.stubEnv('SUPERVISOR_URL', 'http://supervisor:3004/');
  upstream = [];
  answer = () => Response.json({ ok: true, chainId: 8453, startTicks: RUN, providerHold: null });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    upstream.push(`${init?.method ?? 'GET'} ${url}`);
    return answer();
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GET /api/admin/start-ticks', () => {
  it('answers nobody but a signed-in admin, and asks the supervisor nothing for anyone else', async () => {
    expect((await GET(request())).status).toBe(401);
    expect((await GET(request(await cookie(STRANGER)))).status).toBe(401);
    expect((await GET(request(await cookie(ADMIN, -10)))).status).toBe(401);
    expect(upstream).toEqual([]);
  });

  it('reads /health once and passes on its startTicks alone, never cached', async () => {
    const res = await GET(request(await cookie(ADMIN)));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ reachable: true, startTicks: RUN });
    expect(upstream).toEqual(['GET http://supervisor:3004/health']);
  });

  it('a mirror that is off, a supervisor that fails or is not configured', async () => {
    answer = () => Response.json({ ok: true, startTicks: null });
    expect(await (await GET(request(await cookie(ADMIN)))).json()).toEqual({ reachable: true, startTicks: null });
    answer = () => new Response('down', { status: 503 });
    expect(await (await GET(request(await cookie(ADMIN)))).json()).toEqual({ reachable: false, startTicks: null });
    answer = () => {
      throw new Error('ECONNREFUSED');
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await (await GET(request(await cookie(ADMIN)))).json()).toEqual({ reachable: false, startTicks: null });
    vi.stubEnv('SUPERVISOR_URL', '');
    upstream = [];
    expect(await (await GET(request(await cookie(ADMIN)))).json()).toEqual({ reachable: false, startTicks: null });
    expect(upstream).toEqual([]);
  });
});
