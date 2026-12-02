/**
 * The env of the agentless path (docs/design/private-launches.md step 4): `BOOTR_COIN_LAUNCHERS` with Bootr's own hook
 * and fee escrow. Unset, nothing of it is on and every other source is what it was.
 */
import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';

import { coinPathOn, enabledSources, isCoinLauncher, parseLaunchers, resolveCoinLaunchers, resolveLaunchSuite, snapshotBlockSources, type IndexerEnv } from './env';

const COIN_LAUNCHER = '0x2222222222222222222222222222222222222222';
const AGENT_LAUNCHER = '0x7ddaf2A1FC0861B288c7b0BDfA8314621C47c3a5';
const HOOK = getAddress('0x00000000000000000000000000000000000a1acc');
const ESCROW = getAddress('0x00000000000000000000000000000000000b2bbb');
const FACTORY = getAddress('0x00000000000000000000000000000000000c3bbb');
const COIN_SOURCES = ['BootrCoinLauncher', 'BootrCoin', 'LaunchHook', 'LaunchFeeEscrow', 'PrivacyWrapper'] as const;

describe('resolveLaunchSuite (BOOTR_LAUNCH_*)', () => {
  it('needs the hook and the fee escrow, takes the factory and the start block when given', () => {
    expect(resolveLaunchSuite({})).toBeNull();
    expect(resolveLaunchSuite({ BOOTR_LAUNCH_HOOK_ADDRESS: HOOK })).toBeNull();
    expect(resolveLaunchSuite({ BOOTR_LAUNCH_FEE_ESCROW_ADDRESS: ESCROW })).toBeNull();
    expect(resolveLaunchSuite({ BOOTR_LAUNCH_HOOK_ADDRESS: HOOK.toLowerCase(), BOOTR_LAUNCH_FEE_ESCROW_ADDRESS: ESCROW })).toEqual({
      hook: HOOK,
      feeEscrow: ESCROW,
      factory: null,
      startBlock: 0,
    });
    expect(
      resolveLaunchSuite({ BOOTR_LAUNCH_HOOK_ADDRESS: HOOK, BOOTR_LAUNCH_FEE_ESCROW_ADDRESS: ESCROW, BOOTR_LAUNCH_FACTORY_ADDRESS: FACTORY, BOOTR_LAUNCH_START_BLOCK: '65000000' }),
    ).toEqual({ hook: HOOK, feeEscrow: ESCROW, factory: FACTORY, startBlock: 65_000_000 });
    expect(() => resolveLaunchSuite({ BOOTR_LAUNCH_HOOK_ADDRESS: HOOK, BOOTR_LAUNCH_FEE_ESCROW_ADDRESS: ESCROW, BOOTR_LAUNCH_START_BLOCK: 'soon' })).toThrow(/BOOTR_LAUNCH_START_BLOCK/);
  });
});

describe('resolveCoinLaunchers (BOOTR_COIN_LAUNCHERS)', () => {
  const agents = parseLaunchers(`${AGENT_LAUNCHER}@53433988`);
  const suite = { hook: HOOK, feeEscrow: ESCROW, factory: null, startBlock: 65_000_000 } as const;

  it('is off when the variable is empty', () => {
    expect(resolveCoinLaunchers({}, agents, null)).toEqual({ coinLaunchers: [], coinStartBlock: 'latest' });
    expect(resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: ' ' }, agents, suite)).toEqual({ coinLaunchers: [], coinStartBlock: 'latest' });
  });

  it('starts at the earliest launcher block, never before the suite', () => {
    expect(resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: `${COIN_LAUNCHER}@65000100` }, agents, suite)).toEqual({
      coinLaunchers: [{ address: COIN_LAUNCHER, startBlock: 65_000_100 }],
      coinStartBlock: 65_000_100,
    });
    expect(resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: `${COIN_LAUNCHER}@1` }, agents, suite).coinStartBlock).toBe(65_000_000);
    expect(resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: `${COIN_LAUNCHER}@7` }, agents, null).coinStartBlock).toBe(7);
  });

  it('refuses a malformed entry, a launcher of another path, and a hook or escrow another path reads', () => {
    expect(() => resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: 'garbage' }, agents, suite)).toThrow(/BOOTR_COIN_LAUNCHERS entry "garbage"/);
    expect(() => resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: `${AGENT_LAUNCHER}@1` }, agents, suite)).toThrow(/agent launcher list/);
    expect(() => resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: `${COIN_LAUNCHER}@1` }, agents, suite, [null, HOOK.toLowerCase() as `0x${string}`])).toThrow(/BOOTR_LAUNCH_HOOK_ADDRESS/);
    expect(() => resolveCoinLaunchers({ BOOTR_COIN_LAUNCHERS: `${COIN_LAUNCHER}@1` }, agents, suite, [ESCROW])).toThrow(/BOOTR_LAUNCH_FEE_ESCROW_ADDRESS/);
  });

  it('knows its launchers', () => {
    const env = { coinLaunchers: parseLaunchers(`${COIN_LAUNCHER}@1`) };
    expect(isCoinLauncher(env, COIN_LAUNCHER.toLowerCase())).toBe(true);
    expect(isCoinLauncher(env, AGENT_LAUNCHER)).toBe(false);
  });
});

describe('enabledSources with the agentless path', () => {
  const stack = { launcher: AGENT_LAUNCHER, hook: AGENT_LAUNCHER, locker: AGENT_LAUNCHER, startBlock: 1 };
  const agentEnv = {
    guardian: AGENT_LAUNCHER,
    addresses: { erc8004: { reputationRegistry: AGENT_LAUNCHER } },
    launchers: parseLaunchers(`${AGENT_LAUNCHER}@53433988`),
    clankerLaunchers: [],
    rwagmi: stack,
    clanker: null,
    clankerV5: null,
  } as unknown as IndexerEnv;
  const suite = { hook: HOOK, feeEscrow: ESCROW, factory: null, startBlock: 0 } as const;
  const coinLaunchers = parseLaunchers(`${COIN_LAUNCHER}@65000100`);

  it('is off unless a coin launcher and the suite are both set', () => {
    for (const env of [agentEnv, { ...agentEnv, coinLaunchers: [], launchSuite: null }, { ...agentEnv, coinLaunchers, launchSuite: null }, { ...agentEnv, coinLaunchers: [], launchSuite: suite }]) {
      expect(coinPathOn(env)).toBe(false);
      const on = enabledSources(env as IndexerEnv);
      for (const name of COIN_SOURCES) expect(on[name]).toBe(false);
    }
    const on = enabledSources({ ...agentEnv, coinLaunchers, launchSuite: suite });
    for (const name of COIN_SOURCES) expect(on[name]).toBe(true);
  });

  it('turns no other source on or off', () => {
    const others = (env: IndexerEnv) => Object.fromEntries(Object.entries(enabledSources(env)).filter(([name]) => !(COIN_SOURCES as readonly string[]).includes(name)));
    const without = others({ ...agentEnv, coinLaunchers: [], launchSuite: null });
    expect(others({ ...agentEnv, coinLaunchers, launchSuite: suite })).toEqual(without);
    // The agentless path alone: none of the agent sources starts (no agent coins, no guardian, no reputation).
    const alone = others({ ...agentEnv, launchers: [], coinLaunchers, launchSuite: suite });
    expect(Object.values(alone).every((v) => v === false)).toBe(true);
  });

  it('moves the snapshot start only when it is on and earlier than the agent paths', () => {
    const base = { ...agentEnv, chainId: 8453, snapshotInterval: 300, startBlock: 65_000_000, clankerStartBlock: 'latest' } as unknown as IndexerEnv;
    const off = snapshotBlockSources({ ...base, coinLaunchers: [], launchSuite: null, coinStartBlock: 'latest' });
    expect(snapshotBlockSources({ ...base, coinLaunchers, launchSuite: null, coinStartBlock: 64_000_000 })).toEqual(off);
    expect(snapshotBlockSources({ ...base, coinLaunchers, launchSuite: suite, coinStartBlock: 66_000_000 })).toEqual(off);
    expect(snapshotBlockSources({ ...base, coinLaunchers, launchSuite: suite, coinStartBlock: 64_000_000 }).main.startBlock).toBeLessThanOrEqual(64_000_000);
  });
});
