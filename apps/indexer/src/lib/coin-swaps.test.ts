/**
 * Swaps of pools on Bootr's launch hook, decoded from real receipts. Bootr's hook and fee escrow are byte-identical
 * copies of a suite that is live on Base, so that suite's own transactions are the test data: four receipts saved on
 * 2026-12-02 (test/fixtures/launch-suite-receipts.json) and one from 2026-11-25 (cbb-v5-sell-late-transfer.json), each
 * read here with the ABIs generated from Bootr's own build (abis/LaunchSuite.ts).
 */
import { decodeEventLog, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { LaunchFactoryAbi, LaunchHookAbi } from '../../abis/LaunchSuite';
import lateTransferSell from '../../test/fixtures/cbb-v5-sell-late-transfer.json';
import suite from '../../test/fixtures/launch-suite-receipts.json';
import { decodeLog } from './coin-launch';
import { burnOf, coinSwapFigures, decodeHookCredit, HOOK_TOPICS, hookSwaps, matchSlots, slotCreditKind, type CoinMarket, type HookCredit, type HookSwap } from './coin-swaps';
import type { ReceiptLog } from './swaps';

const HOOK = '0x5e320ea6278107968c119942e57d876c5f922acc';
const ESCROW = '0x5dd237d1f716c65426ccd2fae82b95109825fa61';
const FACTORY = '0x572e88d3cd7f23e4241eb6cedd96667271bf09a0';
const POOL_MANAGER = '0x498581ff718922c3f8e6a244956af099b2652b2b';
const NATIVE = '0x0000000000000000000000000000000000000000';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const DEAD = '0x000000000000000000000000000000000000dead';
/** The live suite's protocol recipient (on Bootr's factory this is Bootr's treasury). */
const PROTOCOL = '0x7a2e54e3aa9c4d02f6c9b950dcd33054d2043829';

type Receipt = { txHash: string; logs: { address: string; topics: string[]; data: string; logIndex: number }[] };
const logsOf = (r: Receipt) => r.logs as ReceiptLog[];
const read = (r: Receipt) => hookSwaps(logsOf(r), { hook: HOOK, poolManager: POOL_MANAGER });
const quoteCredits = (g: HookSwap) => g.credits.filter((c) => c.kind !== 'burn');
const sum = (credits: readonly HookCredit[]) => credits.reduce((s, c) => s + c.amount, 0n);

describe('topics of the hook and the escrow', () => {
  it('are the ones on chain', () => {
    expect(HOOK_TOPICS).toEqual({
      Trade: '0x94828ef2a4522ef87a2b6e4888550121212246d1a5b67ae9e967ce88210742ea',
      ProtocolFeeCredited: '0xa8e5f10720dcc74587794e3bb86fc91e3f57eeae69c881ca974d1074f3bbc5ab',
      AntiSnipeFeeCredited: '0x29ce04680dc74f3cf2247540b5215441b2dcadad2a033086327f6cdc9dc77a82',
      CreatorTaxCredited: '0x05a13effdcee25886a79b711b2d8d68cd0e07dbe24a5510dcf650ceed2428ec1',
      BurnTaxCredited: '0x3d75951c5d4157736c9c8e6eacbf3945c732ff8b47957006293615e5f9b4fa20',
      DividendTaxCredited: '0xe1f7f02122be0548d950b11a4fb353581002bedfd508c77f5d0d718bdda4bc50',
      DividendTaxRedirected: '0xb7815cb52ad6a6140d84957f9a01648a7b63ddce54ddde16b0c1d7ea2224da88',
      IntegratorTaxCredited: '0x8393e6138943b45cb1de2c95eb729b622f2765bb269c30dcf9f82d23005dbfd3',
      FeeSlotRecipientUpdated: '0x21601fa51c5598b286360a5578d3b711d1faa76301c405a1698ba25ebb289a5e',
      FeeSlotAdminUpdated: '0xd8687f6cfc59ad4c8510848177bc8e6cbe20a7ffb557bbe9514ca40c2fc00a7e',
      Credited: '0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5',
      Claimed: '0x913c992353dc81b7a8ba31496c484e9b6306bd2f6c509a649a38fdf5e1c953b2',
    });
  });

  it('are all in the saved receipts, emitted by the hook and the escrow (IntegratorTaxCredited and FeeSlotAdminUpdated aside: no saved transaction has one)', () => {
    const seen = new Map<string, Set<string>>();
    for (const r of [...Object.values(suite), lateTransferSell] as Receipt[]) {
      for (const l of r.logs) {
        if (!seen.has(l.topics[0]!)) seen.set(l.topics[0]!, new Set());
        seen.get(l.topics[0]!)!.add(l.address);
      }
    }
    for (const [name, topic] of Object.entries(HOOK_TOPICS)) {
      if (name === 'IntegratorTaxCredited' || name === 'FeeSlotAdminUpdated') continue;
      expect([...(seen.get(topic) ?? [])], name).toEqual([name === 'Credited' || name === 'Claimed' ? ESCROW : HOOK]);
    }
  });
});

describe('hookSwaps: one swap, whole, from its receipt', () => {
  it('a sell with one fee slot and nothing else: the swap just before the Trade, the protocol share and three slot credits (tx 0x19f40935…5a45)', () => {
    const groups = read(lateTransferSell as Receipt);
    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    // Swap 17 · Trade 19 · ProtocolFeeCredited 21 · CreatorTaxCredited 23, 25, 27 · the coin's Transfer only at 28.
    expect(g.swap!.logIndex).toBe(17);
    expect(g.tradeLogIndex).toBe(19);
    expect(g.quoteCurrency).toBe(NATIVE);
    expect(g.credits.map((c) => [c.logIndex, c.kind])).toEqual([
      [21, 'protocol'],
      [23, 'slot'],
      [25, 'slot'],
      [27, 'slot'],
    ]);
    // The credits are the quote-side tax to the wei, and the tax is 1% of the pool's paired amount.
    expect(sum(g.credits)).toBe(g.quoteFee);
    expect(g.quoteFee).toBe(572929463919897n);
    expect(g.swap!.amount0).toBe(57292946391989786n);
    expect(burnOf(g)).toBe(0n);
  });

  it('a buy inside the anti-snipe window: the surcharge is its own credit, to the protocol recipient (tx 0x35eb16a8…ed10)', () => {
    const [g, ...rest] = read(suite.buyInAntiSnipeWindow);
    expect(rest).toEqual([]);
    expect(g!.credits.map((c) => [c.kind, c.recipient, c.amount])).toEqual([
      ['protocol', PROTOCOL, 495049504950495n],
      ['antiSnipe', PROTOCOL, 4851485148514851n],
      ['slot', '0x769ee19bc312cde52137e6adf427c174d7b38cc6', 495049504950495n],
    ]);
    expect(sum(g!.credits)).toBe(g!.quoteFee);
    expect(g!.credits.every((c) => c.asset === NATIVE)).toBe(true);
  });

  it('a sell with a burn and holder dividends: the burn is in the coin, after the quote credits (tx 0xd674558c…cc40)', () => {
    const [g] = read(suite.sellWithBurnAndDividend);
    expect(g!.credits.map((c) => [c.logIndex, c.kind])).toEqual([
      [58, 'protocol'],
      [60, 'slot'],
      [64, 'dividend'],
      [67, 'burn'],
    ]);
    expect(sum(quoteCredits(g!))).toBe(g!.quoteFee);
    expect(quoteCredits(g!).every((c) => c.asset === USDC)).toBe(true);
    const burn = g!.credits[3]!;
    expect(burn).toMatchObject({ recipient: DEAD, asset: '0xab4307561ab648134b5645f837ed140bced1cccc', amount: 978918003291413052348n });
    expect(burnOf(g!)).toBe(burn.amount);
    // The dividend goes to the coin's tracker, a contract of its own.
    expect(g!.credits[2]!.recipient).toBe('0xe62bda9cfa3aa9e9916af175a41a8eb8abd7a03b');
  });

  it('a sell of a coin paired with a stock token: the tax is in that token (tx 0x56768bbf…f2ba)', () => {
    const [g] = read(suite.sellForStockToken);
    expect(g!.quoteCurrency).toBe('0xb20000000000000000000078ee7ce2fe4908108c');
    expect(g!.credits.map((c) => c.kind)).toEqual(['protocol', 'slot', 'dividend']);
    expect(g!.credits.every((c) => c.asset === g!.quoteCurrency)).toBe(true);
    expect(sum(g!.credits)).toBe(g!.quoteFee);
  });

  it('a launch with a dev buy: the dividends no holder qualifies for yet are redirected to the protocol recipient (tx 0x2f774b3c…7f94)', () => {
    const [g, ...rest] = read(suite.launchWithDevBuy);
    expect(rest).toEqual([]);
    expect(g!.credits.map((c) => [c.kind, c.recipient])).toEqual([
      ['protocol', PROTOCOL],
      ['slot', '0x2497aaaa2832b6e0ade9e09ec51911a4d955b33f'],
      ['dividendRedirected', PROTOCOL],
      ['burn', DEAD],
    ]);
    expect(sum(quoteCredits(g!))).toBe(g!.quoteFee);
  });

  it('gives each Trade of a pool its own Swap when a transaction swaps twice, and nothing for a receipt without the hook', () => {
    const first = suite.sellWithBurnAndDividend.logs;
    const shift = 1000;
    const twice = [...first, ...first.map((l) => ({ ...l, logIndex: l.logIndex + shift }))] as ReceiptLog[];
    const groups = hookSwaps(twice, { hook: HOOK, poolManager: POOL_MANAGER });
    expect(groups.map((g) => [g.swap!.logIndex, g.tradeLogIndex, g.credits.length])).toEqual([
      [54, 56, 4],
      [1054, 1056, 4],
    ]);
    expect(hookSwaps(twice, { hook: FACTORY, poolManager: POOL_MANAGER })).toEqual([]);
    expect(read(suite.escrowClaim)).toEqual([]);
  });

  it('decodes every credit event by name and nothing else', () => {
    const args = { poolId: `0x${'ab'.repeat(32)}`, recipient: PROTOCOL, currency: USDC, amount: 7n };
    expect(decodeHookCredit('IntegratorTaxCredited', args, 3)).toEqual({ logIndex: 3, kind: 'integrator', poolId: args.poolId, recipient: PROTOCOL, asset: USDC, amount: 7n });
    expect(decodeHookCredit('Trade', args, 3)).toBeNull();
    expect(decodeHookCredit('FeeSlotCreated', args, 3)).toBeNull();
  });
});

describe('coinSwapFigures: the pool’s amounts and the exact tax', () => {
  const market = (over: Partial<CoinMarket>): CoinMarket => ({
    sqrtPriceX96: 0n,
    coinIsToken0: true,
    totalSupply: 10n ** 27n,
    deadBalance: 0n,
    positionLiquidity: 0n,
    poolLiquidity: 0n,
    tickLower: -887_200,
    tickUpper: 887_200,
    pairedSymbol: 'USDC',
    pairedDecimals: 6,
    ...over,
  });

  it('the dev buy: the creator paid pool amount + tax and received pool amount − burn, as the factory’s own event says', () => {
    const r = suite.launchWithDevBuy;
    const [g] = read(r);
    const f = coinSwapFigures(market({}), { ...g!, swap: g!.swap! }, 3000);
    expect(f.view).toEqual({ side: 'buy', amountToken: 1154821942077002853845110n, amountPaired: 4_635_000n });
    expect(f.feeQuote).toBe(365_000n);
    expect(f.feeToken).toBe(33635590545932121956653n);
    // `LaunchBuyExecuted(…, amountIn, amountOut, …)` of the same receipt: 5 USDC in, the coins the creator got out.
    const bought = r.logs.flatMap((l) => {
      if (l.address !== FACTORY) return [];
      const ev = decodeEventLog({ abi: LaunchFactoryAbi, data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]] });
      return ev.eventName === 'LaunchBuyExecuted' ? [ev.args] : [];
    })[0]!;
    expect(f.view.amountPaired + f.feeQuote).toBe(bought.amountIn);
    expect(f.view.amountToken - f.feeToken).toBe(bought.amountOut);
    // USDC at one dollar: 4.635 USD through the pool, and the tax is 0.365 USD plus the burned coins at the closing price.
    expect(f.valueUsd).toBe(4.635);
    expect(f.market.priceUsd).toBeGreaterThan(0);
    expect(f.feeUsd).toBeCloseTo(0.365 + 33635.590545932 * f.market.priceUsd, 6);
    // The closing price sits just above the average price of the buy that moved it.
    const average = 4.635 / 1154821.942077;
    expect(f.market.priceQuote).toBeGreaterThan(average);
    expect(f.market.priceQuote).toBeLessThan(average * 1.01);
  });

  it('a seller paid pool amount + burn and received pool amount − tax', () => {
    const [g] = read(suite.sellWithBurnAndDividend);
    const f = coinSwapFigures(market({ coinIsToken0: false }), { ...g!, swap: g!.swap! }, 3000);
    expect(f.view).toEqual({ side: 'sell', amountToken: 1565289887262969470705255n, amountPaired: 6_292_742n });
    expect(f.feeQuote).toBe(184_964n);
    // The pool paid 6,292,742 USDC and the hook kept 184,964 of it: the PoolManager's own USDC transfer in the receipt
    // (log 68, to the router) is the difference to the unit.
    const paidOut = suite.sellWithBurnAndDividend.logs.find((l) => l.logIndex === 68)!;
    expect(paidOut.address).toBe(USDC);
    expect(`0x${paidOut.topics[1]!.slice(26)}`).toBe(POOL_MANAGER);
    expect(f.view.amountPaired - f.feeQuote).toBe(BigInt(paidOut.data));
    expect(BigInt(paidOut.data)).toBe(6_107_778n);
    expect(f.valueUsd).toBe(6.292742);
  });

  it('a paired asset without a USD price leaves every USD figure at zero and keeps the price in that asset', () => {
    const [g] = read(suite.sellForStockToken);
    const f = coinSwapFigures(market({ coinIsToken0: false, pairedSymbol: '?', pairedDecimals: 6 }), { ...g!, swap: g!.swap! }, 3000);
    expect(f.view.side).toBe('sell');
    expect(f.valueUsd).toBe(0);
    expect(f.feeUsd).toBe(0);
    expect(f.market.priceUsd).toBe(0);
    expect(f.market.priceQuote).toBeGreaterThan(0);
    expect(f.feeQuote).toBe(1_419_313n);
  });
});

describe('matchSlots: which slot a CreatorTaxCredited pays', () => {
  const platform = '0x00000000000000000000000000000000000000f1' as Address;
  const creator = '0x00000000000000000000000000000000000000c1' as Address;
  const friend = '0x00000000000000000000000000000000000000b2' as Address;
  const slots = [
    { slot: 0, recipient: platform, kind: 'platform' },
    { slot: 1, recipient: creator, kind: 'creator' },
    { slot: 2, recipient: creator, kind: 'recipient' },
    { slot: 3, recipient: friend, kind: 'recipient' },
  ];
  const credit = (recipient: Address, logIndex: number): HookCredit => ({ logIndex, kind: 'slot', poolId: `0x${'01'.repeat(32)}` as Hex, recipient, asset: NATIVE as Address, amount: 1n });

  it('follows the hook’s order, so one wallet holding two rows has each credit on its own row', () => {
    const matched = matchSlots([credit(platform, 4), credit(creator, 6), credit(creator, 8), credit(friend, 10)], slots);
    expect(matched.map((s) => s?.slot)).toEqual([0, 1, 2, 3]);
    expect(matched.map(slotCreditKind)).toEqual(['platform', 'creator', 'recipient', 'recipient']);
  });

  it('skips a slot whose share rounded to zero, and leaves a credit to nobody’s slot unmatched', () => {
    expect(matchSlots([credit(platform, 4), credit(friend, 6)], slots).map((s) => s?.slot)).toEqual([0, 3]);
    const stranger = '0x00000000000000000000000000000000000000ee' as Address;
    const matched = matchSlots([credit(stranger, 4), credit(creator, 6)], slots);
    expect(matched.map((s) => s?.slot ?? null)).toEqual([null, 1]);
    expect(slotCreditKind(matched[0]!)).toBe('recipient');
  });

  it('matches the real hook’s credits to the slots its own FeeSlotCreated named', () => {
    const r = suite.launchWithDevBuy;
    const created = r.logs.flatMap((l) => {
      const ev = l.address === HOOK ? decodeLog(LaunchHookAbi, l as ReceiptLog) : null;
      return ev?.eventName === 'FeeSlotCreated' ? [{ slot: Number(ev.args.slotIndex), recipient: (ev.args.recipient as string).toLowerCase(), kind: 'creator' }] : [];
    });
    expect(created).toHaveLength(1);
    const [g] = read(r);
    const slotCredits = g!.credits.filter((c) => c.kind === 'slot');
    expect(matchSlots(slotCredits, created).map((s) => s?.slot)).toEqual([0]);
  });
});
