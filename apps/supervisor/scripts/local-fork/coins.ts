/**
 * Launching, trading and reading a coin of `BootrCoinLauncher` on the local fork, for the rehearsal's scenario
 * (scenario.ts): the launch as the web would send it (settings, pins, a mined salt), a swap through the Universal
 * Router as a trader makes it, and what one swap's receipt says, checked against the hook's own rates and the
 * launcher's slot weights. Everything read here comes from the chain, so the record the scenario writes for the
 * indexer check is independent of the indexer.
 */
import { encodeAbiParameters, encodePacked, erc20Abi, keccak256, parseAbi, type Account, type Address, type Hex, type TransactionReceipt } from 'viem';
import { abis, chainTime, check, DEAD, eventsOf, lower, mineSalt, mulDiv, NATIVE, PERMIT2, POOL_MANAGER, read, same, send, UNIVERSAL_ROUTER, type Call, type Clients, type Deployment } from './lib.js';

/** The hook's `RATE_SCALE`: its `Rates` are fractions of 1e24. */
export const RATE_SCALE = 10n ** 24n;
const BPS = 10_000n;

export const poolManagerAbi = parseAbi([
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
  'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
]);
const routerAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const permit2Abi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

export interface RewardRow {
  recipient: Address;
  admin: Address;
  bps: number;
}

/** `BootrLaunchBase.TokenSettings` without the pins, which `launchCoin` reads from the chain as the web does. */
export interface Settings {
  quoteToken: Address;
  buyTaxBps: number;
  sellTaxBps: number;
  burnBps: number;
  dividendBps: number;
  minDividendHolding: bigint;
  rewards: RewardRow[];
  antiSnipe: boolean;
  metadataEditable: boolean;
  privacy: boolean;
  contractURI: string;
}

export interface CoinText {
  name: string;
  symbol: string;
  image: string;
  metadata: string;
  context: string;
}

export interface Slot {
  slot: number;
  recipient: Address;
  admin: Address;
  weightBps: number;
  kind: 'platform' | 'creator' | 'recipient';
}

export type CreditKind = 'platform' | 'creator' | 'recipient' | 'burn' | 'dividend' | 'dividendRedirected' | 'protocol' | 'antiSnipe';

export interface Credit {
  logIndex: number;
  kind: CreditKind;
  slot: number | null;
  recipient: Address;
  asset: Address;
  amount: bigint;
}

export interface Trade {
  label: string;
  tx: Hex;
  block: bigint;
  timestamp: bigint;
  trader: Address;
  side: 'buy' | 'sell';
  /** The pool's own amounts (the PoolManager's `Swap`): the tax is on top. */
  amountToken: bigint;
  amountPaired: bigint;
  /** `Trade.quoteFeeAmount`: the whole quote-side tax. */
  feeQuote: bigint;
  /** The burn tax, in the coin. */
  feeToken: bigint;
  swapLogIndex: number;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  credits: Credit[];
  gasUsed: bigint;
}

export interface Coin {
  key: string;
  token: Address;
  creator: Address;
  text: CoinText;
  settings: Settings;
  quoteSymbol: string;
  quoteDecimals: number;
  /** ETH and USDC have a USD price in the indexer; nothing else does. */
  priced: boolean;
  poolId: Hex;
  coinIsToken0: boolean;
  tickSpacing: number;
  startingTick: number;
  /** The band the whole supply was seeded into at launch (the PoolManager's `ModifyLiquidity`). */
  position: { tickLower: number; tickUpper: number; liquidity: bigint };
  platformShareBps: number;
  platformRecipient: Address;
  protocolRecipient: Address;
  slots: Slot[];
  /** `previewSlotWeights(settings)`: the launcher's own shares of the slot pool. */
  weights: number[];
  launchTx: Hex;
  launchBlock: bigint;
  launchedAt: bigint;
  launchFeeWei: bigint;
  launchGas: bigint;
  devBuy: { wei: bigint; quote: bigint; coins: bigint };
  dividendContract: Address | null;
  trades: Trade[];
}

/** The settings every coin of the scenario starts from: one row, the creator's own. */
export function baseSettings(quote: Address, creator: Address): Settings {
  return {
    quoteToken: quote,
    buyTaxBps: 15_000,
    sellTaxBps: 15_000,
    burnBps: 0,
    dividendBps: 0,
    minDividendHolding: 0n,
    rewards: [{ recipient: creator, admin: creator, bps: 10_000 }],
    antiSnipe: true,
    metadataEditable: false,
    privacy: false,
    contractURI: 'https://bootr.fun/tokens/local-fork.json',
  };
}

const symbolAbi = parseAbi(['function symbol() view returns (string)']);

export interface LaunchArgs {
  key: string;
  creator: Account;
  text: CoinText;
  settings: Settings;
  devBuyWei?: bigint;
  devBuyQuote?: bigint;
  seed: number;
}

/** Launch a coin as the web would: read the pins, mine the salt, send `launch`, then read the launch back from the chain. */
export async function launchCoin(c: Clients, d: Deployment, a: LaunchArgs): Promise<Coin> {
  const prepared = await prepareLaunch(c, d, a);
  return prepared.finish(await send(c, a.creator, prepared.call));
}

/**
 * Everything of a launch up to the transaction itself (`call`, to be sent by the creator), and `finish`, which reads
 * the launch back from its receipt and checks it. Split so that a launch can share a block with other transactions.
 */
export async function prepareLaunch(
  c: Clients,
  d: Deployment,
  a: LaunchArgs,
): Promise<{ call: Call; /** The coin the launch will create, enough of it to build a swap of its pool beforehand. */ coming: Coin; finish: (receipt: TransactionReceipt) => Promise<Coin> }> {
  const launcher = d.coinLauncher;
  const s = a.settings;
  const devBuyWei = a.devBuyWei ?? 0n;
  const devBuyQuote = a.devBuyQuote ?? 0n;
  // the pins: what the creator read before signing
  const [defaults, launchFeeWei, configVersion, tickSpacing] = await Promise.all([
    read<readonly [number, Address, number, number, number]>(c, { address: launcher, abi: abis.launcher, functionName: 'coinDefaults' }),
    read<bigint>(c, { address: launcher, abi: abis.launcher, functionName: 'launchFeeWei' }),
    read<bigint>(c, { address: d.factory, abi: abis.factory, functionName: 'configVersion' }),
    read<number>(c, { address: d.factory, abi: abis.factory, functionName: 'tickSpacing' }),
  ]);
  const settings = {
    ...s,
    minDevBuyOut: devBuyWei + devBuyQuote > 0n ? 1n : 0n,
    expectedConfigVersion: configVersion,
    maxLaunchFeeWei: launchFeeWei,
    expectedAgentShareBps: 0,
    expectedPlatformShareBps: defaults[0],
  };
  const params = { ...a.text, salt: `0x${'00'.repeat(32)}` as Hex, devBuyWei, devBuyQuote };
  const initCodeHash = await read<Hex>(c, { address: launcher, abi: abis.launcher, functionName: 'tokenInitCodeHash', args: [params, settings] });
  const mined = mineSalt({ launcher, creator: a.creator.address, tokenDeployer: d.tokenDeployer, initCodeHash, seed: a.seed });
  params.salt = mined.salt;
  const predicted = await read<Address>(c, { address: launcher, abi: abis.launcher, functionName: 'predictToken', args: [a.creator.address, params, settings] });
  if (!same(predicted, mined.token)) throw new Error(`${a.key}: the launcher predicts ${predicted}, the mined salt gives ${mined.token}`);
  const weights = (await read<readonly number[]>(c, { address: launcher, abi: abis.launcher, functionName: 'previewSlotWeights', args: [settings] })).map(Number);

  if (devBuyQuote > 0n) await send(c, a.creator, { address: s.quoteToken, abi: erc20Abi, functionName: 'approve', args: [launcher, devBuyQuote] });
  const treasuryBefore = await c.pub.getBalance({ address: defaults[1] });
  const call: Call = { address: launcher, abi: abis.launcher, functionName: 'launch', args: [params, settings], value: devBuyWei + launchFeeWei };
  const finish = async (receipt: TransactionReceipt): Promise<Coin> => {
    const block = await c.pub.getBlock({ blockNumber: receipt.blockNumber });

    const own = eventsOf(receipt, launcher, abis.launcher);
    const launched = own.find((e) => e.eventName === 'CoinLaunched');
    const ls = own.find((e) => e.eventName === 'LaunchSettings');
    if (!launched || !ls) throw new Error(`${a.key}: the launch receipt has no CoinLaunched / LaunchSettings`);
    const token = launched.args.token as Address;
    const poolId = ls.args.poolId as Hex;
    const coinIsToken0 = BigInt(token) < BigInt(s.quoteToken);
    const key = poolKeyOf(token, s.quoteToken, tickSpacing, d.hook);
    const init = eventsOf(receipt, POOL_MANAGER, poolManagerAbi).find((e) => e.eventName === 'Initialize' && same(e.args.id as string, poolId));
    const seeded = eventsOf(receipt, POOL_MANAGER, poolManagerAbi).filter((e) => e.eventName === 'ModifyLiquidity' && same(e.args.id as string, poolId));
    if (seeded.length !== 1) throw new Error(`${a.key}: ${seeded.length} liquidity changes in the launch receipt, one band was expected`);
    const onChainSlots = await read<readonly { recipient: Address; admin: Address; weightBps: number }[]>(c, { address: d.hook, abi: abis.hook, functionName: 'poolFeeSlots', args: [poolId] });
    let creatorSeen = false;
    const slots: Slot[] = onChainSlots.map((x, slot) => {
      const kind = same(x.admin, launcher) ? 'platform' : creatorSeen ? 'recipient' : 'creator';
      if (kind === 'creator') creatorSeen = true;
      return { slot, recipient: lower(x.recipient), admin: lower(x.admin), weightBps: Number(x.weightBps), kind };
    });
    const policy = await read<{ protocolFeeConfiguration: { protocolFeeRecipient: Address } }>(c, { address: d.factory, abi: abis.factory, functionName: 'taxPolicy' });
    const dividendContract = s.dividendBps > 0 ? lower(await read<Address>(c, { address: d.factory, abi: abis.factory, functionName: 'dividendOf', args: [token] })) : null;
    const native = same(s.quoteToken, NATIVE);
    const quoteSymbol = native ? 'ETH' : await read<string>(c, { address: s.quoteToken, abi: symbolAbi, functionName: 'symbol' });
    const [, quoteDecimals] = await read<readonly [boolean, number, number]>(c, { address: d.factory, abi: abis.factory, functionName: 'quoteConfig', args: [s.quoteToken] });
    const coins = await read<bigint>(c, { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a.creator.address] });

    const coin: Coin = {
      key: a.key,
      token: lower(token),
      creator: lower(a.creator.address),
      text: a.text,
      settings: s,
      quoteSymbol,
      quoteDecimals: Number(quoteDecimals),
      priced: native || quoteSymbol === 'USDC',
      poolId: lower(poolId),
      coinIsToken0,
      tickSpacing: Number(tickSpacing),
      startingTick: Number(init?.args.tick ?? 0),
      position: { tickLower: Number(seeded[0]!.args.tickLower), tickUpper: Number(seeded[0]!.args.tickUpper), liquidity: seeded[0]!.args.liquidityDelta as bigint },
      platformShareBps: Number(defaults[0]),
      platformRecipient: lower(defaults[1]),
      protocolRecipient: lower(policy.protocolFeeConfiguration.protocolFeeRecipient),
      slots,
      weights,
      launchTx: receipt.transactionHash,
      launchBlock: receipt.blockNumber,
      launchedAt: block.timestamp,
      launchFeeWei,
      launchGas: receipt.gasUsed,
      devBuy: { wei: devBuyWei, quote: devBuyQuote, coins },
      dividendContract,
      trades: [],
    };

    const item = `launch ${a.key}`;
    check(`${item}: address ends in bbbb`, token.toLowerCase().endsWith('bbbb') && same(token, predicted), `${token} (salt found in ${mined.tries} tries), gas ${receipt.gasUsed}`);
    check(`${item}: pool on Bootr's hook, paired with ${quoteSymbol}`, !!init && same(key.hooks, ls.args.hook as string) && same(ls.args.quoteToken as string, s.quoteToken) && poolIdOf(key) === lower(poolId), `pool ${poolId}, opening tick ${coin.startingTick}, spacing ${tickSpacing}`);
    check(`${item}: slot weights are the launcher's`, slots.length === weights.length && slots.every((x, i) => x.weightBps === weights[i]) && same(slots[0]!.recipient, defaults[1]) && slots[0]!.kind === 'platform', `weights ${weights.join(' / ')} of 10000, slot 0 pays the treasury`);
    check(`${item}: launch fee reached the treasury`, (await c.pub.getBalance({ address: defaults[1] })) - treasuryBefore === launchFeeWei, `${launchFeeWei} wei`);
    if (devBuyWei + devBuyQuote > 0n) {
      const dev = tradesOf(c, d, coin, receipt, block.timestamp, `${a.key} dev buy`);
      coin.trades.push(...dev);
      check(`${item}: dev buy delivered to the creator`, coins > 0n && dev.length === 1 && dev[0]!.side === 'buy', `${devBuyWei > 0n ? `${devBuyWei} wei` : `${devBuyQuote} of ${quoteSymbol}`} in, ${coins} coins out`);
    } else {
      check(`${item}: no dev buy`, coins === 0n, 'the creator holds no coins');
    }
    return coin;
  };
  const coming = { key: a.key, token: lower(predicted), settings: s, tickSpacing: Number(tickSpacing) } as Coin;
  return { call, coming, finish };
}

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export function poolKeyOf(token: Address, quote: Address, tickSpacing: number, hook: Address): PoolKey {
  const [currency0, currency1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  return { currency0, currency1, fee: 0, tickSpacing: Number(tickSpacing), hooks: hook };
}

const POOL_KEY = [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' },
] as const;

export const poolIdOf = (key: PoolKey): Hex => keccak256(encodeAbiParameters([{ type: 'tuple', components: POOL_KEY }], [key]));

const CREDIT_KINDS: Record<string, 'slot' | 'burn' | 'dividend' | 'dividendRedirected' | 'protocol' | 'antiSnipe'> = {
  CreatorTaxCredited: 'slot',
  BurnTaxCredited: 'burn',
  DividendTaxCredited: 'dividend',
  DividendTaxRedirected: 'dividendRedirected',
  ProtocolFeeCredited: 'protocol',
  AntiSnipeFeeCredited: 'antiSnipe',
};

/** Every swap of the coin's pool in `receipt`: the PoolManager's `Swap`, the hook's `Trade` after it, and the credits that follow. */
export function tradesOf(c: Clients, d: Deployment, coin: Coin, receipt: TransactionReceipt, timestamp: bigint, label: string): Trade[] {
  void c;
  const swaps = eventsOf(receipt, POOL_MANAGER, poolManagerAbi).filter((e) => e.eventName === 'Swap' && same(e.args.id as string, coin.poolId));
  const hook = eventsOf(receipt, d.hook, abis.hook).filter((e) => same(String(e.args.poolId ?? ''), coin.poolId));
  const out: Trade[] = [];
  let current: Trade | null = null;
  let nextSlot = 0;
  for (const e of hook) {
    if (e.eventName === 'Trade') {
      const swap = [...swaps].reverse().find((s) => s.logIndex < e.logIndex && !out.some((t) => t.swapLogIndex === s.logIndex));
      if (!swap) throw new Error(`${label}: a Trade of the hook without a Swap of the pool before it`);
      const amount0 = swap.args.amount0 as bigint;
      const amount1 = swap.args.amount1 as bigint;
      const coinDelta = coin.coinIsToken0 ? amount0 : amount1;
      const pairedDelta = coin.coinIsToken0 ? amount1 : amount0;
      const abs = (x: bigint) => (x < 0n ? -x : x);
      current = {
        label,
        tx: receipt.transactionHash,
        block: receipt.blockNumber,
        timestamp,
        trader: lower(receipt.from),
        side: coinDelta > 0n ? 'buy' : 'sell',
        amountToken: abs(coinDelta),
        amountPaired: abs(pairedDelta),
        feeQuote: e.args.quoteFeeAmount as bigint,
        feeToken: 0n,
        swapLogIndex: swap.logIndex,
        sqrtPriceX96: swap.args.sqrtPriceX96 as bigint,
        tick: Number(swap.args.tick),
        liquidity: swap.args.liquidity as bigint,
        credits: [],
        gasUsed: receipt.gasUsed,
      };
      nextSlot = 0;
      out.push(current);
      continue;
    }
    const kind = CREDIT_KINDS[e.eventName];
    if (!kind || !current) continue;
    const amount = e.args.amount as bigint;
    if (kind === 'burn') {
      current.feeToken += amount;
      current.credits.push({ logIndex: e.logIndex, kind, slot: null, recipient: lower(e.args.sink as Address), asset: lower(e.args.token as Address), amount });
    } else if (kind === 'dividend') {
      current.credits.push({ logIndex: e.logIndex, kind, slot: null, recipient: lower(e.args.dividend as Address), asset: lower(e.args.currency as Address), amount });
    } else if (kind === 'slot') {
      // the hook credits the slots in order and skips one whose share rounds to zero
      const recipient = lower(e.args.recipient as Address);
      const slot = coin.slots.find((s) => s.slot >= nextSlot && same(s.recipient, recipient));
      if (!slot) throw new Error(`${label}: a slot credit to ${recipient} matches no slot`);
      nextSlot = slot.slot + 1;
      current.credits.push({ logIndex: e.logIndex, kind: slot.kind, slot: slot.slot, recipient, asset: lower(e.args.currency as Address), amount });
    } else {
      current.credits.push({ logIndex: e.logIndex, kind, slot: null, recipient: lower(e.args.recipient as Address), asset: lower(e.args.currency as Address), amount });
    }
  }
  return out;
}

interface Rates {
  quoteRate: bigint;
  burnRate: bigint;
  protocolRate: bigint;
  creatorRate: bigint;
  dividendRate: bigint;
  integratorRate: bigint;
  surchargeRate: bigint;
}

const sum = (list: readonly Credit[], ...kinds: CreditKind[]) => list.filter((x) => kinds.includes(x.kind)).reduce((n, x) => n + x.amount, 0n);

export interface Leg {
  coin: Coin;
  side: 'buy' | 'sell';
  /** Exact input: of the paired asset for a buy, of the coin for a sell. */
  amountIn: bigint;
  label: string;
}

const pair = [{ type: 'address' }, { type: 'uint256' }] as const;

/** The Universal Router input of one exact-input swap on the coin's pool (v4-periphery SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL). */
function swapInput(d: Deployment, leg: Leg): Hex {
  const quote = leg.coin.settings.quoteToken;
  const tokenIn = leg.side === 'buy' ? quote : leg.coin.token;
  const tokenOut = leg.side === 'buy' ? leg.coin.token : quote;
  const key = poolKeyOf(leg.coin.token, quote, leg.coin.tickSpacing, d.hook);
  const actions = encodePacked(['uint8', 'uint8', 'uint8'], [0x06, 0x0c, 0x0f]);
  const swapParams = encodeAbiParameters(
    [{ type: 'tuple', components: [{ name: 'poolKey', type: 'tuple', components: POOL_KEY }, { name: 'zeroForOne', type: 'bool' }, { name: 'amountIn', type: 'uint128' }, { name: 'amountOutMinimum', type: 'uint128' }, { name: 'hookData', type: 'bytes' }] }],
    [{ poolKey: key, zeroForOne: same(tokenIn, key.currency0), amountIn: leg.amountIn, amountOutMinimum: 1n, hookData: '0x' }],
  );
  return encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, [swapParams, encodeAbiParameters(pair, [tokenIn, leg.amountIn]), encodeAbiParameters(pair, [tokenOut, 1n])]]);
}

/**
 * The router call of one transaction that makes every leg's swap in order (one V4_SWAP command each), after the
 * approvals an ERC-20 input needs (the token to Permit2, Permit2 to the router), which are sent here.
 */
export async function swapCall(c: Clients, d: Deployment, trader: Account, legs: readonly Leg[]): Promise<Call> {
  const now = await chainTime(c);
  let value = 0n;
  const erc20In = new Map<Address, bigint>();
  for (const leg of legs) {
    const tokenIn = leg.side === 'buy' ? leg.coin.settings.quoteToken : leg.coin.token;
    if (same(tokenIn, NATIVE)) value += leg.amountIn;
    else erc20In.set(tokenIn, (erc20In.get(tokenIn) ?? 0n) + leg.amountIn);
  }
  for (const [token, amount] of erc20In) {
    await send(c, trader, { address: token, abi: erc20Abi, functionName: 'approve', args: [PERMIT2, amount] });
    await send(c, trader, { address: PERMIT2, abi: permit2Abi, functionName: 'approve', args: [token, UNIVERSAL_ROUTER, amount, Number(now) + 86_400] });
  }
  const commands = `0x${'10'.repeat(legs.length)}` as Hex; // V4_SWAP per leg
  return { address: UNIVERSAL_ROUTER, abi: routerAbi, functionName: 'execute', args: [commands, legs.map((leg) => swapInput(d, leg)), now + 86_400n], ...(value > 0n ? { value } : {}) };
}

/**
 * What the receipt of a swap transaction says about each leg, held against the chain's own numbers:
 * - the whole tax against the hook's rates for that side at that block (`effectiveFeeRates`);
 * - the protocol share and any anti-snipe surcharge against those rates, both credited to the treasury;
 * - every slot's credit against the launcher's slot weights (`previewSlotWeights`), the last slot taking the wei left.
 * The trades are added to their coins' records.
 */
export async function checkSwaps(c: Clients, d: Deployment, receipt: TransactionReceipt, legs: readonly Leg[]): Promise<Trade[]> {
  const block = await c.pub.getBlock({ blockNumber: receipt.blockNumber });
  const out: Trade[] = [];
  const taken = new Map<Coin, number>();
  for (const leg of legs) {
    const { coin, side, amountIn, label } = leg;
    const nth = taken.get(coin) ?? 0;
    taken.set(coin, nth + 1);
    const t = tradesOf(c, d, coin, receipt, block.timestamp, label)[nth];
    if (!t) throw new Error(`${label}: the receipt has no swap ${nth + 1} of the coin's pool`);
    coin.trades.push(t);
    out.push(t);

    const [rate] = await read<readonly [Rates, boolean]>(c, { address: d.hook, abi: abis.hook, functionName: 'effectiveFeeRates', args: [coin.poolId, side === 'buy'], blockNumber: receipt.blockNumber });
    const expectedQuoteFee = side === 'buy' ? mulDiv(amountIn, rate.quoteRate, RATE_SCALE) : mulDiv(t.amountPaired, rate.quoteRate, RATE_SCALE - rate.burnRate);
    const expectedBurn = side === 'buy' ? mulDiv(t.amountToken, rate.burnRate, RATE_SCALE - rate.quoteRate) : mulDiv(amountIn, rate.burnRate, RATE_SCALE);
    const protocol = sum(t.credits, 'protocol');
    const surcharge = sum(t.credits, 'antiSnipe');
    const slotsTotal = sum(t.credits, 'platform', 'creator', 'recipient');
    const dividends = sum(t.credits, 'dividend', 'dividendRedirected');
    const expectedProtocol = mulDiv(t.feeQuote, rate.protocolRate, rate.quoteRate);
    const expectedSurcharge = mulDiv(t.feeQuote, rate.surchargeRate, rate.quoteRate);
    const remaining = t.feeQuote - expectedProtocol - expectedSurcharge;
    const expectedSlots = rate.dividendRate === 0n ? remaining : mulDiv(remaining, rate.creatorRate, rate.creatorRate + rate.dividendRate);
    const pct = (n: bigint) => `${(Number((n * 1_000_000n) / RATE_SCALE) / 10_000).toFixed(4)}%`;

    check(`${label}: side and the whole tax`, t.side === side && t.feeQuote === expectedQuoteFee && t.feeToken === expectedBurn, `${t.feeQuote} of ${coin.quoteSymbol} (rate ${pct(rate.quoteRate)}) + ${t.feeToken} coins burn tax, pool amounts ${t.amountPaired} / ${t.amountToken}, gas ${receipt.gasUsed}`);
    check(
      `${label}: protocol share to the treasury`,
      protocol === expectedProtocol && surcharge === expectedSurcharge && t.credits.filter((x) => x.kind === 'protocol' || x.kind === 'antiSnipe' || x.kind === 'dividendRedirected').every((x) => same(x.recipient, d.treasury)),
      `${protocol} (${pct(rate.protocolRate)} of the trade)${surcharge > 0n ? ` + anti-snipe surcharge ${surcharge} (${pct(rate.surchargeRate)})` : ''}`,
    );
    // the slots: each its weight of the slots' part, the last one the remainder
    const slotCredits = coin.slots.map((s) => t.credits.find((x) => x.slot === s.slot)?.amount ?? 0n);
    let given = 0n;
    const slotsOk = coin.slots.every((s, i) => {
      const expected = i + 1 === coin.slots.length ? expectedSlots - given : (expectedSlots * BigInt(coin.weights[i]!)) / BPS;
      given += expected;
      return slotCredits[i] === expected && same(t.credits.find((x) => x.slot === s.slot)?.recipient ?? s.recipient, s.recipient);
    });
    check(`${label}: slots paid by the launcher's weights`, slotsOk && slotsTotal === expectedSlots && dividends === remaining - expectedSlots, `${slotCredits.join(' / ')} (weights ${coin.weights.join(' / ')})${rate.dividendRate > 0n ? `, dividends ${dividends}` : ''}`);
  }
  return out;
}

/**
 * One swap by `trader` through the Universal Router with an exact input, checked as `checkSwaps` does, and then the
 * escrow's balance of every recipient against the sum of its credits.
 */
export async function swap(c: Clients, d: Deployment, coin: Coin, trader: Account, side: 'buy' | 'sell', amountIn: bigint, label: string): Promise<Trade> {
  const quote = coin.settings.quoteToken;
  const leg: Leg = { coin, side, amountIn, label };
  const call = await swapCall(c, d, trader, [leg]);
  const recipients = [...new Set([coin.protocolRecipient, ...coin.slots.map((s) => s.recipient), ...(coin.dividendContract ? [coin.dividendContract] : [])])];
  const owed = (who: Address, asset: Address) => read<bigint>(c, { address: d.feeEscrow, abi: abis.escrow, functionName: 'owed', args: [who, asset] });
  const before = await Promise.all(recipients.map((r) => owed(r, quote)));
  const burnBefore = await owed(DEAD, coin.token);
  const receipt = await send(c, trader, call);
  const [t] = await checkSwaps(c, d, receipt, [leg]);
  const after = await Promise.all(recipients.map((r) => owed(r, quote)));
  const escrowOk = recipients.every((r, i) => after[i]! - before[i]! === t!.credits.filter((x) => same(x.recipient, r) && same(x.asset, quote)).reduce((n, x) => n + x.amount, 0n));
  const burnOk = (await owed(DEAD, coin.token)) - burnBefore === t!.feeToken;
  check(`${label}: escrow balances grew by the credits`, escrowOk && burnOk, `treasury +${after[0]! - before[0]!} of ${coin.quoteSymbol} (protocol share and platform slot)`);
  return t!;
}
