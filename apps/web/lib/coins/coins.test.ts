import { describe, expect, it } from 'vitest';
import { zeroAddress, type Address } from 'viem';
import { LAUNCH_PAIRS } from '@bootr/shared/launch-pairs';
import { PLAIN_COIN_BLOCKS } from '../../components/docs/plain-coins';
import { blockToMarkdown } from '../docs/markdown';
import { poolIdOf } from '../swap/core';
import { plainCoinsEnabled } from './feature';
import { MOCK_COIN_TERMS } from './launch';
import { buildCoinContractMetadata, coinDescriptionOf, coinLinksOf, coinMetadataJson, launchIdOfContext } from './metadata';
import { mockCoins } from './mock';
import { ETH_PAIR, PRICED_LAUNCH_PAIRS, offeredPairs, pairByAddress, pairGroups, pairMatches, pairOffered, pairReadsAnswered, pairStatesFrom, type PairState } from './pairs';
import { coinBounds, coinPerTradeLines, coinSettingsProblems, coinStringProblems, coinTradeSplit, devBuyChoices, protocolFeePct, type CoinSettingsInput } from './settings';
import { circulatingCoins, coinDollars, coinFeesTotal, coinListQuery, coinMarketCap, coinPoolKey, coinPriceLabel, coinPriceNote, coinTaxLabel, coinTaxParts, coinVolume } from './view';

const CREATOR = '0x1111111111111111111111111111111111111111' as Address;
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address;
const { bounds, policy } = MOCK_COIN_TERMS;

const input = (over: Partial<CoinSettingsInput> = {}): CoinSettingsInput => ({
  pair: zeroAddress,
  buyTaxPct: 1.5,
  sellTaxPct: 1.5,
  burnPct: 0,
  dividendsPct: 0,
  minDividendHolding: 10_000,
  rewards: [{ recipient: CREATOR, admin: CREATOR, pct: 100 }],
  sniperTax: true,
  editableMetadata: true,
  privacy: false,
  ...over,
});

describe('the feature switch', () => {
  it('is on only for a launcher address', () => {
    expect(plainCoinsEnabled(undefined)).toBe(false);
    expect(plainCoinsEnabled(null)).toBe(false);
    expect(plainCoinsEnabled('')).toBe(false);
    expect(plainCoinsEnabled('1')).toBe(false);
    expect(plainCoinsEnabled('true')).toBe(false);
    expect(plainCoinsEnabled('0x1234')).toBe(false);
    expect(plainCoinsEnabled(zeroAddress)).toBe(false);
    expect(plainCoinsEnabled('0x00000000000000000000000000000000c01a0000')).toBe(true);
  });

  it('is off in the test environment, where no launcher is configured', async () => {
    const { plainCoinsOn, coinLauncher } = await import('./feature');
    expect(process.env.NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS ?? '').toBe('');
    expect(plainCoinsOn).toBe(false);
    expect(coinLauncher).toBeUndefined();
  });
});

describe('the pair picker', () => {
  it('lists every pair with a dollar price, ETH first, then USDC, the crypto tokens and the stock tokens', () => {
    const groups = pairGroups('');
    expect(groups.map((g) => g.id)).toEqual(['main', 'crypto', 'stock']);
    expect(groups[0]!.pairs.map((p) => p.symbol)).toEqual(['ETH', 'USDC']);
    expect(groups.reduce((n, g) => n + g.total, 0)).toBe(PRICED_LAUNCH_PAIRS.length);
    expect(LAUNCH_PAIRS.length).toBe(457);
    // 12 crypto pairs (ETH and USDC among them) and 19 stock pairs have a Chainlink price on Base.
    expect(PRICED_LAUNCH_PAIRS.filter((p) => p.kind === 'crypto')).toHaveLength(12);
    expect(PRICED_LAUNCH_PAIRS.filter((p) => p.kind === 'stock')).toHaveLength(19);
    expect(groups[1]!.pairs.map((p) => p.symbol)).toEqual(['cbBTC', 'cbDOGE', 'cbXRP', 'cbLTC', 'cbADA', 'cbZEC', 'cbHYPE', 'VVV', 'AERO', 'MORPHO']);
    // A pair without a price is not offered, though a coin already on it keeps its pair.
    const bnkr = LAUNCH_PAIRS.find((p) => p.symbol === 'BNKR')!;
    expect(pairOffered(bnkr, null)).toBe(false);
    expect(pairGroups('bnkr')).toEqual([]);
    expect(pairByAddress(bnkr.address)?.symbol).toBe('BNKR');
    expect(groups[2]!.pairs.every((p) => p.kind === 'stock')).toBe(true);
    expect(ETH_PAIR.address).toBe(zeroAddress);
  });

  it('searches symbol, name and address, with a symbol that starts with the query first', () => {
    const groups = pairGroups('aapl');
    expect(groups.map((g) => g.id)).toEqual(['stock']);
    expect(groups[0]!.pairs[0]!.symbol).toBe('AAPLc');
    expect(pairGroups('apple inc')[0]!.pairs.map((p) => p.symbol)).toContain('AAPLc');
    expect(pairGroups(USDC.toLowerCase())[0]!.pairs.map((p) => p.symbol)).toEqual(['USDC']);
    expect(pairGroups('no such pair anywhere')).toEqual([]);
    expect(pairMatches(ETH_PAIR, '  eth ')).toBe(true);
    // "cb" matches the wrapped assets by symbol before anything that only has it in its name.
    expect(pairGroups('cb').find((g) => g.id === 'crypto')!.pairs[0]!.symbol.startsWith('cb')).toBe(true);
  });

  it('caps a group and still says how many matched', () => {
    const stock = pairGroups('', null, { limit: 10 }).find((g) => g.id === 'stock')!;
    expect(stock.pairs).toHaveLength(10);
    expect(stock.total).toBe(19);
  });

  it('does not offer a pair the launcher blocked or the factory no longer has', () => {
    const aapl = LAUNCH_PAIRS.find((p) => p.symbol === 'AAPLc')!;
    const states = new Map<string, PairState>([
      [USDC.toLowerCase(), { blocked: true, registered: true }],
      [aapl.address.toLowerCase(), { blocked: false, registered: false }],
      [zeroAddress, { blocked: false, registered: true }],
    ]);
    expect(pairOffered(ETH_PAIR, states)).toBe(true);
    expect(pairOffered({ address: USDC }, states)).toBe(false);
    expect(pairOffered(aapl, states)).toBe(false);
    expect(pairGroups('', states)[0]!.pairs.map((p) => p.symbol)).toEqual(['ETH']);
    expect(pairGroups('aapl', states)).toEqual([]);
    expect(offeredPairs(states)).toHaveLength(PRICED_LAUNCH_PAIRS.length - 2);
    expect(coinSettingsProblems(input({ pair: USDC }), bounds, policy, states)[0]).toMatchObject({ field: 'pair', message: expect.stringContaining('USDC is not open') });
  });

  it('reads the two answers per pair, and a read that failed closes nothing', () => {
    const pairs = [ETH_PAIR, { address: USDC }];
    const states = pairStatesFrom(pairs, [
      { status: 'success', result: false },
      { status: 'success', result: [true, 18, -201_000] },
      { status: 'failure' },
      { status: 'success', result: [false, 0, 0] },
    ]);
    expect(states.get(zeroAddress)).toEqual({ blocked: false, registered: true, startTick: -201_000 });
    expect(states.get(USDC.toLowerCase())).toEqual({ registered: false });
    expect(pairOffered({ address: USDC }, states)).toBe(false);
    const silent = pairStatesFrom(pairs, [{ status: 'failure' }, { status: 'failure' }, { status: 'failure' }, { status: 'failure' }]);
    expect(pairReadsAnswered(silent)).toBe(0);
    expect(pairReadsAnswered(states)).toBe(2);
    expect(offeredPairs(silent, LAUNCH_PAIRS.slice(0, 2))).toHaveLength(2);
    expect(pairByAddress(USDC.toUpperCase().replace('0X', '0x'))?.symbol).toBe('USDC');
    expect(pairByAddress('0x000000000000000000000000000000000000dEaD')).toBeNull();
  });
});

describe('the token settings of a coin without an agent', () => {
  it('take the bounds from the chain: no agent share, the platform’s share as read', () => {
    const b = coinBounds({ ...MOCK_COIN_TERMS.defaults, platformShareBps: 2750 }, policy);
    expect(b).toEqual({ minTaxBps: 10_000, maxTaxBps: 50_000, agentShareBps: 0, platformShareBps: 2750, maxRewardRows: 6 });
  });

  it('accept the defaults and name each rule the launcher would revert on', () => {
    expect(coinSettingsProblems(input(), bounds, policy)).toEqual([]);
    expect(coinSettingsProblems(input({ buyTaxPct: 0.5 }), bounds, policy)[0]).toMatchObject({ field: 'buyTaxPct', message: 'Buy tax must be 1% to 5%, in steps of 0.01%.' });
    expect(coinSettingsProblems(input({ sellTaxPct: 5.01 }), bounds, policy)[0]!.field).toBe('sellTaxPct');
    // The platform's 30% leaves 70% for the burn and the dividends together.
    expect(coinSettingsProblems(input({ burnPct: 40, dividendsPct: 31, rewards: [] }), bounds, policy).some((p) => /at most 70%, what the platform’s 30% leaves/.test(p.message))).toBe(true);
    expect(coinSettingsProblems(input({ burnPct: 40, dividendsPct: 30, rewards: [] }), bounds, policy)).toEqual([]);
    expect(coinSettingsProblems(input({ dividendsPct: 10, minDividendHolding: 9_999 }), bounds, policy)[0]!.field).toBe('minDividendHolding');
    expect(coinSettingsProblems(input({ rewards: [] }), bounds, policy)[0]!.field).toBe('rewards');
    const seven = Array.from({ length: 7 }, () => ({ recipient: CREATOR, admin: CREATOR, pct: 100 / 7 }));
    expect(coinSettingsProblems(input({ rewards: seven }), bounds, policy).some((p) => /1 to 6 recipients/.test(p.message))).toBe(true);
    expect(coinSettingsProblems(input({ rewards: [{ recipient: CREATOR, admin: CREATOR, pct: 60 }] }), bounds, policy)[0]!.message).toMatch(/Allocated: 60\/100%/);
    expect(coinSettingsProblems(input({ pair: '0x000000000000000000000000000000000000dEaD' }), bounds, policy)[0]!.field).toBe('pair');
  });

  it('never mentions an agent', () => {
    const bad = input({ pair: USDC, buyTaxPct: 9, sellTaxPct: 0, burnPct: 60, dividendsPct: 60, minDividendHolding: 1, rewards: [{ recipient: zeroAddress, admin: zeroAddress, pct: 0 }] });
    const text = [...coinSettingsProblems(bad, bounds, policy), ...coinStringProblems({ name: 'n'.repeat(200), symbol: 's'.repeat(40), image: 'i'.repeat(600), metadata: 'm'.repeat(5000), context: 'c'.repeat(600), contractURI: 'u'.repeat(600) })].map((p) => p.message).join(' ');
    expect(text).not.toMatch(/agent|fuel|persona/i);
    expect(coinStringProblems({ name: 'n'.repeat(200), symbol: 's', image: '', metadata: '', context: '', contractURI: '' })[0]).toMatchObject({ field: 'name', message: expect.stringContaining('at most 160') });
    expect(coinStringProblems({ name: 'ok', symbol: 'OK', image: '', metadata: '{}', context: '', contractURI: '' })).toEqual([]);
  });

  it('splits one trade: the protocol fee first, then the platform’s share and the creator’s choices', () => {
    expect(protocolFeePct(1.5, policy)).toBe(0.5);
    expect(protocolFeePct(8, policy)).toBeCloseTo(0.8);
    expect(protocolFeePct(20, policy)).toBe(1);
    expect(protocolFeePct(0.3, policy)).toBe(0.3);
    const t = coinTradeSplit(1.5, { platformBps: 3000, burnBps: 1000, dividendBps: 2000 }, policy);
    expect(t.protocol).toBe(0.5);
    expect(t.platform).toBeCloseTo(0.3);
    expect(t.creatorFunds).toBeCloseTo(0.4);
    expect(t.dividends).toBeCloseTo(0.2);
    expect(t.burn).toBeCloseTo(0.1);
    expect(t.protocol + t.platform + t.creatorFunds + t.dividends + t.burn).toBeCloseTo(1.5);
    expect(coinPerTradeLines(input(), bounds, policy)).toEqual(['Per trade: 0.5% protocol fee · 0.3% platform · 0.7% creator funds']);
    expect(coinPerTradeLines(input({ sellTaxPct: 3, burnPct: 10 }), bounds, policy)).toHaveLength(2);
  });

  it('offers the dev buy in ETH on an ETH pair, and in the paired token elsewhere', () => {
    expect(devBuyChoices(zeroAddress, false)).toEqual(['eth']);
    expect(devBuyChoices(USDC, false)).toEqual(['paired']);
    expect(devBuyChoices(USDC, true)).toEqual(['paired', 'eth']);
  });
});

describe('a coin’s texts', () => {
  const links = { website: 'https://harbor.example', x: 'https://x.com/harbor', telegram: null, discord: null };

  it('writes the description and only the links that were given, and reads them back', () => {
    const json = coinMetadataJson('  A harbor coin.  ', links);
    expect(JSON.parse(json)).toEqual({ description: 'A harbor coin.', socialMediaUrls: [{ platform: 'website', url: 'https://harbor.example' }, { platform: 'x', url: 'https://x.com/harbor' }], auditUrls: [] });
    expect(coinDescriptionOf(json)).toBe('A harbor coin.');
    expect(coinLinksOf(json)).toEqual(links);
    expect(coinLinksOf('not json')).toEqual({ website: null, x: null, telegram: null, discord: null });
    expect(coinLinksOf(JSON.stringify({ socialMediaUrls: [{ platform: 'website', url: 'javascript:alert(1)' }, { platform: 'telegram', url: 'https://evil.example/t' }] }))).toEqual({ website: null, x: null, telegram: null, discord: null });
    expect(coinDescriptionOf('{"description":"  "}')).toBeNull();
  });

  it('builds the hosted contract document from the coin as indexed', () => {
    const doc = buildCoinContractMetadata({ id: '0xabc', name: 'Harbor', symbol: 'HRBR', image: 'https://img/h.png', metadata: coinMetadataJson('A harbor coin.', links) }, 'https://bootr.fun');
    expect(doc).toMatchObject({ name: 'Harbor', symbol: 'HRBR', description: 'A harbor coin.', image: 'https://img/h.png', external_link: 'https://harbor.example', website: 'https://harbor.example' });
    const bare = buildCoinContractMetadata({ id: '0xabc', name: 'Harbor', symbol: 'HRBR', image: '', metadata: '' }, 'https://bootr.fun');
    expect(bare).toMatchObject({ description: 'Harbor: a coin launched on Bootr.', external_link: 'https://bootr.fun/coin/0xabc', website: null, socialMediaUrls: [] });
    expect(JSON.stringify(bare)).not.toMatch(/agent/i);
  });

  it('finds the launch id in a coin’s context', () => {
    const id = '3f0e3d53-6b2a-4c53-9d0b-0d9a8a7b6c5d';
    expect(launchIdOfContext(JSON.stringify({ interface: 'Bootr', platform: 'bootr.fun', id }))).toBe(id);
    expect(launchIdOfContext('{"id":"../../etc"}')).toBeNull();
    expect(launchIdOfContext('')).toBeNull();
  });
});

describe('how a coin is shown', () => {
  const list = mockCoins.list({}, null, 50).items;
  const priced = list.find((c) => c.pairedSymbol === 'ETH')!;
  const fed = list.find((c) => c.pairedSymbol === 'cbBTC')!;
  const unpriced = list.find((c) => c.pairedSymbol === 'BNKR')!;

  it('uses dollars where the pair has a dollar price and the paired token elsewhere', () => {
    expect(coinPriceLabel(priced)).toMatch(/^\$/);
    expect(coinPriceLabel(unpriced)).toMatch(/ BNKR$/);
    expect(coinMarketCap(priced)).toMatchObject({ label: 'Market cap', usd: priced.marketCapUsd });
    expect(coinMarketCap(unpriced).value).toMatch(/ BNKR$/);
    expect(coinMarketCap(unpriced).usd).toBeNull();
    expect(coinVolume(priced).label).toBe('Volume 24h');
    expect(coinVolume(unpriced)).toMatchObject({ label: 'Volume, all time', usd: null });
    expect(coinPriceNote(priced)).toBeNull();
    expect(coinPriceNote(unpriced)).toBe('BNKR has no dollar price on Bootr yet, so this coin’s figures are in BNKR.');
    // cbBTC has a Chainlink price: the indexer's `usd` block turns its figures into dollars, at cbBTC's price now.
    expect(fed.pairedPriced).toBe(false);
    expect(coinPriceLabel(fed)).toMatch(/^\$/);
    expect(coinMarketCap(fed).usd).toBeCloseTo(0.92 * 50_000, 6);
    expect(coinVolume(fed).label).toBe('Volume 24h');
    expect(coinFeesTotal(fed).usd).toBeGreaterThan(0);
    expect(coinPriceNote(fed)).toBe('Dollar figures use cbBTC’s price now ($50,000) from Chainlink.');
  });

  it('an indexer without the `usd` block still gives dollars on ETH and USDC pairs and the pair token elsewhere', () => {
    const old = { ...fed, usd: undefined };
    expect(coinDollars(old)).toBeNull();
    expect(coinMarketCap(old).value).toMatch(/ cbBTC$/);
    const oldPriced = { ...priced, usd: undefined };
    expect(coinDollars(oldPriced)).toMatchObject({ source: 'indexer', marketCapUsd: priced.marketCapUsd });
    // A `usd` block of a pair whose feed went stale is no dollar figure.
    expect(coinDollars({ ...fed, usd: { ...fed.usd!, source: null, priceUsd: null, marketCapUsd: null } })).toBeNull();
    expect(circulatingCoins({ totalSupply: (10n ** 27n).toString(), deadBalance: (10n ** 26n).toString() })).toBe(900_000_000);
  });

  it('splits the tax into parts that add up to it', () => {
    for (const c of list) {
      const parts = coinTaxParts(c);
      expect(parts.reduce((n, p) => n + p.bps, 0), c.symbol).toBe(10_000);
      expect(parts.reduce((n, p) => n + p.ofVolumePct, 0), c.symbol).toBeCloseTo(c.buyTaxBps / 10_000);
      expect(parts.every((p) => p.bps > 0)).toBe(true);
    }
    expect(coinTaxLabel({ buyTaxBps: 15_000, sellTaxBps: 15_000 })).toBe('1.5%');
    expect(coinTaxLabel({ buyTaxBps: 20_000, sellTaxBps: 30_000 })).toBe('2% buy · 3% sell');
  });

  it('trades on the pool the indexer names, and on no other', () => {
    for (const c of list) {
      const key = coinPoolKey(c)!;
      expect(key, c.symbol).not.toBeNull();
      expect(poolIdOf(key)).toBe(c.poolId);
      expect(key.hooks).toBe(c.hook);
      expect(key.paired).toBe(c.pairedToken);
      expect(BigInt(key.currency0) < BigInt(key.currency1)).toBe(true);
    }
    expect(coinPoolKey({ ...priced, hook: CREATOR })).toBeNull();
    expect(coinPoolKey({ ...priced, tickSpacing: 60 })).toBeNull();
  });

  it('asks the indexer for a page of the list', () => {
    expect(coinListQuery({}, null, 48)).toBe('limit=48');
    expect(coinListQuery({ sort: 'mcap', privacy: true, creator: CREATOR.toUpperCase().replace('0X', '0x') }, '48', 48)).toBe(`limit=48&sort=mcap&privacy=true&creator=${CREATOR}&after=48`);
    expect(coinListQuery({ privacy: false }, null, 10)).toBe('limit=10&privacy=false');
  });

  it('keeps mock coins apart by privacy and gives every one an address ending in bbbb', () => {
    expect(list.length).toBeGreaterThanOrEqual(6);
    expect(list.every((c) => c.id.endsWith('bbbb'))).toBe(true);
    expect(mockCoins.list({ privacy: true }, null, 50).items.every((c) => c.privacy)).toBe(true);
    expect(mockCoins.list({ privacy: false }, null, 50).items.some((c) => c.privacy)).toBe(false);
    expect(mockCoins.detail(priced.id)?.coin.symbol).toBe(priced.symbol);
    expect(mockCoins.detail(CREATOR)).toBeNull();
  });
});

describe('the docs section of coins without an agent', () => {
  const text = PLAIN_COIN_BLOCKS.flatMap((b) => ('items' in b ? b.items : 'text' in b ? [b.text] : [])).join('\n');

  it('has its own anchors and renders to Markdown', () => {
    const ids = PLAIN_COIN_BLOCKS.flatMap((b) => (b.t === 'h2' || b.t === 'h3' ? [b.id] : []));
    expect(ids).toEqual(['plain-coins', 'privacy-switch', 'private-balance']);
    const md = PLAIN_COIN_BLOCKS.map((b) => blockToMarkdown(b, 'launch')).join('\n\n');
    expect(md).toContain('## Coins without an agent');
    expect(md).toContain('### The Privacy switch');
    expect(md).toContain('### A holder’s private balance');
    expect((text.match(/\`/g) ?? []).length % 2).toBe(0);
  });

  it('says what privacy does, what stays public and that it is one way, in plain words', () => {
    expect(text).toMatch(/the amounts are hidden/);
    expect(text).toMatch(/every trade in the pool/);
    expect(text).toMatch(/Nobody can switch it off/);
    expect(text).toMatch(/earns no dividend on coins they keep private/);
    expect(text).not.toMatch(/anonymous|untraceable/i);
    expect(text).toContain('with a dollar price on Base (31 pairs)');
    expect(text).toContain('a pair without one is not offered');
    expect(text).toContain('ends in \`bbbb\`');
  });

  it('describes what a holder can do and what stays public, as built', () => {
    expect(text).toMatch(/Private balances are an experiment/);
    expect(text).toMatch(/The amount moved in is public/);
    expect(text).toMatch(/The amount taken out is public/);
    expect(text).toMatch(/your address and the recipient’s are public/);
    expect(text).toMatch(/Inco can see it too/);
    expect(text).toContain('`getFee()`');
    expect(text).toContain('`/wallet`');
    expect(text).not.toMatch(/later step/);
  });

  it('names none of the private routes and no internal word', () => {
    expect(text).not.toMatch(/\/internal|\/api\/admin/);
    expect(text).not.toMatch(/wrapper|session key/i);
  });
});
