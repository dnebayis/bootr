import { index, onchainTable, relations } from 'ponder';

/**
 * Bootr indexer schema. Shapes follow docs/data-contract.md; columns marked "extra" are
 * additive (not in the contract) and safe for the web to ignore.
 *
 * Conventions: addresses / hashes are lowercase hex; integer amounts are `bigint` (GraphQL
 * `BigInt`, serialized as base-unit strings); `*Usd` are floats rounded to 6 dp; timestamps
 * are unix seconds (int).
 *
 * Coins come through two launch paths (`token.source`, docs/design/clanker-launch.md):
 * - `bootr`: RWAGMI v3 (docs/rwagmi-migration.md): one Uniswap v4 pool per coin, paired with WETH; the
 *   RWAGMI hook takes the swap fee in WETH only, so every fee row's `asset` is WETH. "Fees" on token /
 *   daily / platform rows are the gross swap fee (`PoolFeeTakenV3`); the per-kind splits cover Bootr's
 *   reward slots (90%), the rest is RWAGMI's protocol slot (10%).
 * - `clanker`: Clanker v4: the reward slots share 100% of the LP fee and Clanker charges 20% of it on top
 *   (the trader pays `lpFeeBps × 1.2`); fee rows come from the locker's collections (`ClaimedRewards`,
 *   `asset` WETH for the agent / creator / platform slots, the coin itself for the burn slot, whose
 *   recipient is the dead address) and claims from `ClankerFeeLocker.ClaimTokens`.
 * - `clanker-v5`: Clanker v5 (docs/design/clanker-v5-migration.md): a buy and sell tax (`lpFeeBps`, the trader
 *   pays exactly it); Clanker's share is inside it (`protocolBps`, 3333 at 1.5%) and the four slot kinds share
 *   the rest, so the five bps columns sum to 10000 like the Bootr path. Fee rows come from the hook's per-swap
 *   credits (`CreatorTaxCredited` per paid slot in the quote, native ETH = `0x0`; `BurnTaxCredited` for the
 *   burn in the coin, recipient the dead address) and claims from `FeeEscrow.Claimed`. The pool is paired with
 *   native ETH (`pairedToken` and the fee rows' `asset` the zero address) or, with token settings, USDC (6 decimals;
 *   `pairedSymbol` / `pairedDecimals`). Token settings (each side's tax, extra reward rows as the `recipient` kind,
 *   dividends, sniper tax, editable metadata): docs/design/clanker-v5-token-settings.md.
 */

// ------------------------------------------------------------------ token / agent

export const token = onchainTable(
  'token',
  (t) => ({
    id: t.hex().primaryKey(),
    chainId: t.integer().notNull(),
    /** Launch path: `bootr` (RWAGMI v3), `clanker` (Clanker v4) or `clanker-v5` (Clanker v5). */
    source: t.text().notNull(),
    name: t.text().notNull(),
    symbol: t.text().notNull(),
    image: t.text().notNull(),
    /** extra: launch metadata (`LaunchParams.metadata`, else the B20 `contractURI()` / Clanker `TokenCreated.tokenMetadata`). */
    metadata: t.text().notNull(),
    creator: t.hex().notNull(),
    kernel: t.hex().notNull(),
    /** BuybackBurner clone (bootr buyback preset) or the dead address `0x…dEaD` (clanker / clanker-v5 buyback: the burn's recipient); null otherwise. */
    burner: t.hex(),
    agentId: t.bigint().notNull(),
    poolId: t.hex().notNull(),
    /** WETH on the bootr and clanker paths; on clanker-v5 the quote: the zero address (native ETH) or USDC. */
    pairedToken: t.hex().notNull(),
    /** extra: the paired asset's symbol (`WETH`, `ETH` for native ETH, `USDC`; `?` for an asset the indexer cannot price). */
    pairedSymbol: t.text().notNull(),
    /** extra: the paired asset's decimals (18 for WETH and ETH, 6 for USDC); every price and USD figure uses it. */
    pairedDecimals: t.integer().notNull(),
    /** extra: true when the coin is currency0 of the v4 pool. */
    coinIsToken0: t.boolean().notNull(),
    /** extra: the locked LP position's range (the `pool` row's, copied at launch), used for `liquidityUsd`. */
    tickLower: t.integer().notNull(),
    tickUpper: t.integer().notNull(),
    /**
     * Swap fee of this coin's pool in hundredths of a bip (1e6 = 100%; 10_000 = 1%), per token: the RWAGMI
     * hook's static fee (bootr), `ClankerLaunched.lpFeeBps` (clanker; Clanker adds 20% of it on top) or the
     * v5 tax `ClankerV5Launched.taxBps` (clanker-v5; the trader pays exactly it).
     */
    lpFeeBps: t.integer().notNull(),
    /**
     * extra, clanker-v5 only (null elsewhere): the buy and the sell tax in `lpFeeBps` units (the token-settings
     * launcher takes each side from the creator, 1%–5%; `lpFeeBps` is the buy tax). A trade pays its side's rate.
     */
    buyTaxBps: t.integer(),
    sellTaxBps: t.integer(),
    /**
     * Locked reward split in bps of the fee: bootr `agent + creator + burn + platform = 9000` with
     * `protocolBps` (RWAGMI) = 1000 (`RwagmiLpLockerV3.launchInfo(token).rewards`); clanker the four sum to
     * 10000 and `protocolBps` is 2000 *on top* (`ClankerLpLockerFeeConversion.tokenRewards(token)`); clanker-v5
     * `agent + creator + rewards + burn + dividend + platform = 10000 - protocolBps`, Clanker's share of the tax
     * (the hook's slot weights and the burn and dividend shares, scaled to the buy tax).
     */
    agentBps: t.integer().notNull(),
    creatorBps: t.integer().notNull(),
    burnBps: t.integer().notNull(),
    platformBps: t.integer().notNull(),
    /** extra, clanker-v5: the creator's extra reward rows (`recipient` slots) together; 0 elsewhere. */
    rewardsBps: t.integer().notNull(),
    /** extra, clanker-v5: the holder dividends' part of the tax (paid to `dividendContract`, no slot); 0 elsewhere. */
    dividendBps: t.integer().notNull(),
    /** extra, clanker-v5 with dividends: Clanker's `minimumDividendHolding` (raw coin units); null otherwise. */
    minDividendHolding: t.bigint(),
    /** extra, clanker-v5 with dividends: the coin's `TaxDividend` tracker (`DividendInitialized`); null otherwise. */
    dividendContract: t.hex(),
    /** extra, clanker-v5: the dividend share credited to the tracker, in USD at each trade's prices. */
    dividendsTotalUsd: t.doublePrecision().notNull(),
    /** extra, clanker-v5: the dividend share Clanker kept because no holder qualified yet (`DividendTaxRedirected`). */
    dividendsRedirectedUsd: t.doublePrecision().notNull(),
    /** extra, clanker-v5 only (null elsewhere): Clanker's sniper tax (99% falling to the tax over 20 s) was on at launch. */
    antiSnipe: t.boolean(),
    /** extra: the coin's image and metadata JSON can still change (clanker-v5 with editable metadata, until locked). */
    metadataEditable: t.boolean().notNull(),
    /** extra: the creator locked the metadata for good (`MetadataLocked`); `metadataEditable` is false from then on. */
    metadataLocked: t.boolean().notNull(),
    /** extra: last creator edit of the image or metadata (`ImageUpdated` / `MetadataUpdated` / `MetadataLocked`). */
    metadataUpdatedAt: t.integer(),
    /** extra: the launch protocol's share: RWAGMI's reward slot (bootr), Clanker's fee on top (clanker) or Clanker's share of the tax (clanker-v5). */
    protocolBps: t.integer().notNull(),
    /** extra: RWAGMI's slot recipient (bootr); null on the Clanker paths (the hook keeps the protocol fee). */
    protocolRecipient: t.hex(),
    /** extra: platform reward-slot recipient. */
    platformRecipient: t.hex().notNull(),
    workerHash: t.hex().notNull(),
    model: t.text().notNull(),
    agentUri: t.text().notNull(),
    /** extra: informational supervisor session key from AgentLaunched. */
    supervisorSessionKey: t.hex().notNull(),
    xHandle: t.text(),
    launchedAt: t.integer().notNull(),
    launchBlock: t.bigint().notNull(),
    /** extra */
    launchTx: t.hex().notNull(),
    /** extra: total supply (base units). */
    totalSupply: t.bigint().notNull(),
    /** extra: last known pool state (from swaps, refreshed by the snapshot handler). */
    sqrtPriceX96: t.bigint().notNull(),
    tick: t.integer().notNull(),
    poolLiquidity: t.bigint().notNull(),
    /** extra: liquidity of the locked launch position (`LiquidityPlacedV3`, constant), used for `liquidityUsd`. */
    positionLiquidity: t.bigint().notNull(),
    /** extra: coin price in WETH (for a USDC-paired coin: its USD price at ETH/USD). */
    priceWeth: t.doublePrecision().notNull(),
    /** extra: coin price in the paired asset, in whole units (`pairedSymbol`; WETH / ETH coins: equal to `priceWeth`). */
    priceQuote: t.doublePrecision().notNull(),
    priceUsd: t.doublePrecision().notNull(),
    marketCapUsd: t.doublePrecision().notNull(),
    liquidityUsd: t.doublePrecision().notNull(),
    volume24hUsd: t.doublePrecision().notNull(),
    volume7dUsd: t.doublePrecision().notNull(),
    fees24hUsd: t.doublePrecision().notNull(),
    /** Price change vs the last trade at or before now-24h; null when there was none. */
    change24hPct: t.doublePrecision(),
    /** extra */
    trades24h: t.integer().notNull(),
    volumeTotalUsd: t.doublePrecision().notNull(),
    feesTotalUsd: t.doublePrecision().notNull(),
    /** extra: coins burned by the BuybackBurner (bootr) or claimed to the dead address by the burn slot (clanker, clanker-v5), base units. */
    burnedTotal: t.bigint().notNull(),
    /**
     * extra: the coin's balance at 0x…dEaD, base units, from every Transfer (Bootr's and Clanker's burns, and anyone
     * sending coins there). `marketCapUsd` leaves it out, as the aggregators do; `burnedTotal` only counts our burns.
     */
    deadBalance: t.bigint().notNull(),
    lastTradeAt: t.integer(),
    holders: t.integer().notNull(),
    graduated: t.boolean().notNull(),
    graduatedAt: t.integer(),
    /** extra: denormalized `agent.status` so `tokens(where: {agentStatus: "awake"})` works. */
    agentStatus: t.text().notNull(),
  }),
  (table) => ({
    creatorIdx: index().on(table.creator),
    kernelIdx: index().on(table.kernel),
    launchedAtIdx: index().on(table.launchedAt),
  }),
);

export const agent = onchainTable(
  'agent',
  (t) => ({
    id: t.hex().primaryKey(),
    token: t.hex().notNull(),
    /** extra */
    agentId: t.bigint().notNull(),
    /** extra */
    creator: t.hex().notNull(),
    status: t.text().notNull(),
    /** extra: last time `status` changed (drives `/stream` agent hints). */
    statusChangedAt: t.integer().notNull(),
    /** extra */
    paused: t.boolean().notNull(),
    /** extra */
    claimed: t.boolean().notNull(),
    lastActivityAt: t.integer().notNull(),
    dormancyPeriod: t.integer().notNull(),
    dormantSince: t.integer(),
    treasuryUsdc: t.bigint().notNull(),
    treasuryWeth: t.bigint().notNull(),
    treasuryEth: t.bigint().notNull(),
    treasuryOwnToken: t.bigint().notNull(),
    /** Kernel balances plus the spender's USDC float (USDC + spenderUsdc + WETH + ETH + own coin, in USD). */
    treasuryUsd: t.doublePrecision().notNull(),
    /** extra: the agent's x402 spender EOA (pushed by the supervisor with the social stats), null until known. */
    spender: t.hex(),
    /** extra: USDC float held by `spender` (base units, 6 dp); not part of `treasuryUsdc` (kernel only). */
    spenderUsdc: t.bigint().notNull(),
    /** extra: block timestamp of the last balance refresh that changed the row (a snapshot that finds nothing moved does not write). */
    balancesUpdatedAt: t.integer(),
    fuelReceivedUsdc: t.bigint().notNull(),
    feesClaimedUsd: t.doublePrecision().notNull(),
    reputationScore: t.doublePrecision(),
    reputationCount: t.integer().notNull(),
    /** extra: sum of non-revoked feedback values (score = sum / count). */
    reputationSum: t.doublePrecision().notNull(),
    lastPostAt: t.integer(),
    postsCount24h: t.integer().notNull(),
    /** extra: last status reported by the supervisor via REST. */
    supervisorStatus: t.text(),
  }),
  (table) => ({
    tokenIdx: index().on(table.token),
    statusIdx: index().on(table.status),
  }),
);

/**
 * extra: Uniswap v4 pools of Bootr coins of both paths, from `RwagmiLauncherV3.LaunchPoolCreatedV3` (bootr) or
 * `BootrClankerLauncher.ClankerLaunched` + the locker's `TokenRewardAdded` (clanker). A `Swap` of any
 * other pool in a receipt is ignored. One pool per coin, paired with WETH.
 */
export const pool = onchainTable(
  'pool',
  (t) => ({
    id: t.hex().primaryKey(),
    token: t.hex().notNull(),
    coinIsToken0: t.boolean().notNull(),
    /** Position range: `LiquidityPlacedV3` / `TokenRewardAdded` once the launch is indexed, the expected launch range before. */
    tickLower: t.integer().notNull(),
    tickUpper: t.integer().notNull(),
    /**
     * v4 PoolKey (`LaunchPoolCreatedV3.key` / `TokenRewardAdded.poolKey`). bootr: native fee 0, the hook charges the
     * swap fee; clanker: the dynamic-fee flag (0x800000), the hook sets the LP fee.
     */
    currency0: t.hex().notNull(),
    currency1: t.hex().notNull(),
    fee: t.integer().notNull(),
    tickSpacing: t.integer().notNull(),
    hooks: t.hex().notNull(),
    pairedToken: t.hex().notNull(),
    poolIndex: t.integer().notNull(),
    /** Hook fee mode (0 static, 1 dynamic) and static fee in hundredths of a bip (the pool's `lpFeeBps`). */
    feeMode: t.integer().notNull(),
    staticFee: t.integer().notNull(),
    startingTick: t.integer().notNull(),
    depositedSupply: t.bigint().notNull(),
    launchTx: t.hex().notNull(),
  }),
  (table) => ({ tokenIdx: index().on(table.token) }),
);

/**
 * extra: Clanker-path launch facts from `BootrClankerLauncher.ClankerLaunched` (v4; plus the factory's
 * `TokenCreated` in the same receipt) or `BootrClankerLauncherV5.ClankerV5Launched` (v5; plus the factory's
 * `Launched` and the PoolManager's `Initialize`): the pool, the modules the coin was launched with, and the fee
 * actually used (per token: the platform's own coin may differ from everyone else's). One row per Clanker coin,
 * keyed by token.
 */
export const clankerPool = onchainTable('clanker_pool', (t) => ({
  id: t.hex().primaryKey(),
  /** Clanker version the coin was launched through: 4 or 5. */
  version: t.integer().notNull(),
  poolId: t.hex().notNull(),
  hook: t.hex().notNull(),
  /** v4: `ClankerLpLockerFeeConversion`; v5: the `FeeEscrow`. */
  locker: t.hex().notNull(),
  /** v4: the MEV module; v5: the zero address (`antiSnipe` says whether Clanker's anti-snipe fee was on). */
  mevModule: t.hex().notNull(),
  /** v5: Clanker's anti-snipe fee (99% falling to the tax over 20 s) was on at launch. Always false on v4. */
  antiSnipe: t.boolean().notNull(),
  /** v4: `tickIfToken0IsClanker` as emitted (not flipped); v5: the pool's opening tick (`Initialize.tick`). */
  startingTick: t.integer().notNull(),
  /** v4: LP fee in hundredths of a bip (10_000 = 1%), the trader pays it plus Clanker's 20%; v5: the tax, paid as is. */
  lpFeeBps: t.integer().notNull(),
  /** `TokenCreated.tokenContext` (`{interface, platform, id}`), empty when the receipt carried none. */
  context: t.text().notNull(),
  /** v4: supply taken by extensions (dev buy etc.); the LP position holds `totalSupply - extensionsSupply`. v5: 0 (the whole supply is seeded). */
  extensionsSupply: t.bigint().notNull(),
  launchTx: t.hex().notNull(),
  blockNumber: t.bigint().notNull(),
}));

/**
 * extra: `RwagmiLauncherV3.B20LaunchCreatedV3` of launches made by BootrLauncher. Emitted inside the
 * launch tx before `AgentLaunched`, which turns it (with the pool) into the token row.
 */
export const rwagmiLaunch = onchainTable('rwagmi_launch', (t) => ({
  id: t.hex().primaryKey(),
  name: t.text().notNull(),
  symbol: t.text().notNull(),
  decimals: t.integer().notNull(),
  totalSupply: t.bigint().notNull(),
  liquiditySupply: t.bigint().notNull(),
  extensionSupply: t.bigint().notNull(),
  primaryPoolId: t.hex().notNull(),
  poolCount: t.integer().notNull(),
  hook: t.hex().notNull(),
  locker: t.hex().notNull(),
  rewardConfigurationHash: t.hex().notNull(),
  launchTx: t.hex().notNull(),
  blockNumber: t.bigint().notNull(),
}));

/**
 * extra: locked reward slots of a coin (`RwagmiLpLockerV3.launchInfo(token).rewards` on the Bootr path,
 * `ClankerLpLockerFeeConversion.tokenRewards(token)` / `TokenRewardAdded` on the Clanker path, read at launch).
 * `recipientKind`: agent | creator | burn | platform | protocol (RWAGMI's appended slot, bootr only). The
 * Clanker burn slot's recipient is the dead address.
 */
export const feeSlot = onchainTable(
  'fee_slot',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    slot: t.integer().notNull(),
    recipient: t.hex().notNull(),
    admin: t.hex().notNull(),
    bps: t.integer().notNull(),
    recipientKind: t.text().notNull(),
  }),
  (table) => ({ tokenIdx: index().on(table.token) }),
);

/**
 * extra, clanker-v5: a slot admin's change on Clanker's hook (`FeeSlotRecipientUpdated` / `FeeSlotAdminUpdated`). The
 * `feeSlot` row then holds the new recipient or admin, so later credits (and their balances) follow it; what the old
 * recipient was credited stays its own in the escrow. Only the creator's row and the extra rows can change.
 */
export const feeSlotUpdate = onchainTable(
  'fee_slot_update',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    slot: t.integer().notNull(),
    /** `recipient` | `admin` */
    field: t.text().notNull(),
    from: t.hex().notNull(),
    to: t.hex().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ tokenIdx: index().on(table.token) }),
);

/**
 * extra, clanker-v5: the holder dividends' share of one swap's tax (`DividendTaxCredited`, credited in the escrow to
 * the coin's `TaxDividend` tracker, `redirected` false) or that share sent to Clanker's protocol recipient while no
 * holder qualifies (`DividendTaxRedirected`, `redirected` true). Paid in the quote. No per-holder accounting.
 */
export const dividendCredit = onchainTable(
  'dividend_credit',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    poolId: t.hex().notNull(),
    /** The tracker (`redirected` false) or Clanker's protocol recipient (`redirected` true). */
    recipient: t.hex().notNull(),
    redirected: t.boolean().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ tokenIdx: index().on(table.token) }),
);

/**
 * extra, clanker-v5: the launcher's paired-asset allow-list per launch kind (`QuoteAllowedUpdated`), one row per
 * (launcher, kind, quote) with its latest state. Agent coins start with native ETH (`0x0`) and USDC.
 */
export const quoteAllowed = onchainTable('quote_allowed', (t) => ({
  id: t.text().primaryKey(),
  launcher: t.hex().notNull(),
  /** `agent` | `plain` (the raw `LaunchKind` number if unknown). */
  kind: t.text().notNull(),
  quote: t.hex().notNull(),
  allowed: t.boolean().notNull(),
  updatedAt: t.integer().notNull(),
  txHash: t.hex().notNull(),
}));

/** extra: ERC-8004 agentId -> kernel. */
export const agentIdentity = onchainTable('agent_identity', (t) => ({
  id: t.bigint().primaryKey(),
  kernel: t.hex().notNull(),
  token: t.hex().notNull(),
}));

// ------------------------------------------------------------------ market

export const trade = onchainTable(
  'trade',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    trader: t.hex().notNull(),
    /** extra: PoolManager `Swap.sender` (router). */
    sender: t.hex().notNull(),
    side: t.text().notNull(),
    amountToken: t.bigint().notNull(),
    amountPaired: t.bigint().notNull(),
    priceUsd: t.doublePrecision().notNull(),
    valueUsd: t.doublePrecision().notNull(),
    /** extra: swap fee charged by the RWAGMI hook (valueUsd × (Swap.fee + token.lpFeeBps) / 1e6). */
    feeUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    /** extra */
    blockNumber: t.bigint().notNull(),
    /** extra: with `blockNumber` the order of trades; a timestamp is shared by about five blocks since Denim. */
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    tokenTsIdx: index().on(table.token, table.timestamp),
    tokenBlockIdx: index().on(table.token, table.blockNumber, table.logIndex),
    tsIdx: index().on(table.timestamp),
    traderIdx: index().on(table.trader),
  }),
);

/** extra: hourly buckets backing the rolling 24h/7d windows (see src/lib/windows.ts). */
/**
 * extra, internal: how far a transaction's swaps of Bootr pools have been applied. Swaps come from the receipt of a
 * transaction in which a coin moved to or from the PoolManager (src/lib/swaps.ts), and a transaction has several
 * such transfers and other sync points: `through` is the log index of the last `Swap` applied, so each is applied
 * once and in log order. One row per transaction with at least one swap of a Bootr pool.
 */
export const swapSync = onchainTable('swap_sync', (t) => ({
  /** Transaction hash. */
  id: t.hex().primaryKey(),
  through: t.integer().notNull(),
  blockNumber: t.bigint().notNull(),
}));

export const tokenWindow = onchainTable('token_window', (t) => ({
  id: t.hex().primaryKey(),
  buckets: t.json().notNull(),
}));

/** extra: ERC-20 balances of Bootr coins (holders count + `/holdings`). */
export const balance = onchainTable(
  'balance',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    holder: t.hex().notNull(),
    amount: t.bigint().notNull(),
    updatedAt: t.integer().notNull(),
  }),
  (table) => ({
    holderIdx: index().on(table.holder),
    tokenIdx: index().on(table.token),
  }),
);

/**
 * extra: once-only milestones of a coin, for the platform feed (`GET /platform/feed`) and the agents'
 * `read_coin` tool: `first_swap` (the first trade after the launch transaction; `value` 0), `holders`
 * (the holder count reached `value`: 25, 100, 500, 1000) and `volume24h` (rolling 24 h volume reached
 * `value` USD: 1000, 10000). One row per (token, kind, value), written the first time it happens.
 */
export const milestone = onchainTable(
  'milestone',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    kernel: t.hex().notNull(),
    kind: t.text().notNull(),
    value: t.integer().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex(),
  }),
  (table) => ({
    tokenIdx: index().on(table.token),
    tsIdx: index().on(table.timestamp),
  }),
);

// ------------------------------------------------------------------ fees / burns / treasury

/**
 * Fee earned per Bootr reward slot. bootr: booked when the hook takes the fee (`PoolFeeTakenV3`), gross × slot
 * bps / 10_000 like the locker's per-slot credit, `asset` WETH. clanker: booked when the locker collects the
 * position's fees (`ClaimedRewards`), the exact post-conversion amount per slot, `asset` WETH (or the coin for
 * the burn slot). clanker-v5: booked per swap from the hook's credits (`CreatorTaxCredited`, `asset` the quote,
 * native ETH = `0x0`; `BurnTaxCredited`, `asset` the coin).
 */
export const feeAccrual = onchainTable(
  'fee_accrual',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    recipient: t.hex().notNull(),
    recipientKind: t.text().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    tokenIdx: index().on(table.token),
    recipientIdx: index().on(table.recipient),
  }),
);

export const feeClaim = onchainTable(
  'fee_claim',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    recipient: t.hex().notNull(),
    recipientKind: t.text().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    /** With `logIndex` the order against `feeCredit`; a timestamp is shared by about five blocks since Denim. */
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    tokenIdx: index().on(table.token),
    recipientIdx: index().on(table.recipient),
  }),
);

/**
 * extra: per (recipient, asset, coin) accrued/settled/claimed/outstanding. `settled` is what the locker
 * credited (`PoolFeesSettledV3`; on the Clanker paths `ClaimedRewards` / the v5 hook's credits, where accrued =
 * settled); a claim (`QuoteRewardsClaimedV3` / `ClaimTokens` / `Claimed`) pays out a recipient's settled balance
 * across the coins of that locker's path and is attributed by `settled - claimed`. `outstanding = accrued -
 * claimed`.
 */
export const feeBalance = onchainTable(
  'fee_balance',
  (t) => ({
    id: t.text().primaryKey(),
    recipient: t.hex().notNull(),
    asset: t.hex().notNull(),
    token: t.hex().notNull(),
    recipientKind: t.text().notNull(),
    accrued: t.bigint().notNull(),
    settled: t.bigint().notNull(),
    claimed: t.bigint().notNull(),
    outstanding: t.bigint().notNull(),
    accruedUsd: t.doublePrecision().notNull(),
    claimedUsd: t.doublePrecision().notNull(),
  }),
  (table) => ({
    ownerAssetIdx: index().on(table.recipient, table.asset),
    tokenIdx: index().on(table.token),
  }),
);

/**
 * extra: the exact amount a locker credited to a reward slot: `RwagmiLpLockerV3.PoolFeesSettledV3` (bootr, WETH;
 * RWAGMI's protocol slot is skipped), `ClankerLpLockerFeeConversion.ClaimedRewards` (clanker, per slot and side
 * after conversion) or the v5 hook's `CreatorTaxCredited` / `BurnTaxCredited` (clanker-v5, per slot and swap).
 */
export const feeCredit = onchainTable(
  'fee_credit',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    poolId: t.hex().notNull(),
    slot: t.integer().notNull(),
    recipient: t.hex().notNull(),
    recipientKind: t.text().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    /** With `logIndex` the order against `feeClaim`. */
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    tokenIdx: index().on(table.token),
    recipientIdx: index().on(table.recipient),
  }),
);

/** extra: every address that receives swap fees of a Bootr coin (cheap filter for locker claims). */
export const feeRecipient = onchainTable('fee_recipient', (t) => ({
  id: t.hex().primaryKey(),
  firstToken: t.hex().notNull(),
}));

export const burn = onchainTable(
  'burn',
  (t) => ({
    id: t.text().primaryKey(),
    token: t.hex().notNull(),
    /** extra */
    burner: t.hex().notNull(),
    amountToken: t.bigint().notNull(),
    amountWethSpent: t.bigint().notNull(),
    /** extra */
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ tokenIdx: index().on(table.token) }),
);

/** extra: BuybackBurner clone state. */
export const burner = onchainTable('burner', (t) => ({
  id: t.hex().primaryKey(),
  token: t.hex().notNull(),
  lastSwapTx: t.hex(),
  lastSwapWeth: t.bigint().notNull(),
  burnedTotal: t.bigint().notNull(),
}));

export const dormantClaim = onchainTable('dormant_claim', (t) => ({
  id: t.text().primaryKey(),
  token: t.hex().notNull(),
  kernel: t.hex().notNull(),
  usdc: t.bigint().notNull(),
  weth: t.bigint().notNull(),
  eth: t.bigint().notNull(),
  tokenBurned: t.bigint().notNull(),
  timestamp: t.integer().notNull(),
  txHash: t.hex().notNull(),
}));

/** extra: USDC transfers into agent kernels (`/fuel/:from`, `agent.fuelReceivedUsdc`). */
export const fuel = onchainTable(
  'fuel',
  (t) => ({
    id: t.text().primaryKey(),
    from: t.hex().notNull(),
    kernel: t.hex().notNull(),
    token: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    fromIdx: index().on(table.from),
    kernelIdx: index().on(table.kernel),
  }),
);

/** extra: session keys approved by the AgentGuardian admin. */
export const sessionKey = onchainTable(
  'session_key',
  (t) => ({
    id: t.text().primaryKey(),
    kernel: t.hex().notNull(),
    validationId: t.hex().notNull(),
    nonce: t.integer().notNull(),
    digest: t.hex().notNull(),
    status: t.text().notNull(), // approved | revoked | uninstalled | invalidated
    approvedAt: t.integer().notNull(),
    updatedAt: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ kernelIdx: index().on(table.kernel) }),
);

/** extra: ERC-8004 feedback entries for Bootr agents. */
export const feedback = onchainTable(
  'feedback',
  (t) => ({
    id: t.text().primaryKey(),
    agentId: t.bigint().notNull(),
    kernel: t.hex().notNull(),
    client: t.hex().notNull(),
    feedbackIndex: t.bigint().notNull(),
    value: t.doublePrecision().notNull(),
    tag1: t.text().notNull(),
    tag2: t.text().notNull(),
    revoked: t.boolean().notNull(),
    timestamp: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ kernelIdx: index().on(table.kernel) }),
);

// ------------------------------------------------------------------ rollups

export const dailyStat = onchainTable('daily_stat', (t) => ({
  id: t.text().primaryKey(),
  /** extra: 00:00 UTC of the day (unix s). */
  timestamp: t.integer().notNull(),
  launches: t.integer().notNull(),
  volumeUsd: t.doublePrecision().notNull(),
  /** extra */
  trades: t.integer().notNull(),
  feesUsd: t.doublePrecision().notNull(),
  feesAgentUsd: t.doublePrecision().notNull(),
  feesCreatorUsd: t.doublePrecision().notNull(),
  feesBurnUsd: t.doublePrecision().notNull(),
  feesPlatformUsd: t.doublePrecision().notNull(),
  activeAgents: t.integer().notNull(),
  awakeAgents: t.integer().notNull(),
  bootBurnedToken: t.bigint().notNull(),
  bootBurnedUsd: t.doublePrecision().notNull(),
}));

export const platformStats = onchainTable('platform_stats', (t) => ({
  id: t.text().primaryKey(),
  tokens: t.integer().notNull(),
  /** extra */
  agentsTotal: t.integer().notNull(),
  agentsAwake: t.integer().notNull(),
  volume24hUsd: t.doublePrecision().notNull(),
  volumeTotalUsd: t.doublePrecision().notNull(),
  /** extra */
  fees24hUsd: t.doublePrecision().notNull(),
  feesTotalUsd: t.doublePrecision().notNull(),
  bootToken: t.hex(),
  bootPriceUsd: t.doublePrecision().notNull(),
  bootMarketCapUsd: t.doublePrecision().notNull(),
  bootChange24hPct: t.doublePrecision().notNull(),
  bootBurnedTotal: t.bigint().notNull(),
  bootFeesToBurnUsd: t.doublePrecision().notNull(),
  graduationThresholdUsd: t.doublePrecision().notNull(),
  /** extra: ETH/USD (Chainlink) used for valuations. */
  ethPriceUsd: t.doublePrecision().notNull(),
  updatedAt: t.integer().notNull(),
}));

/**
 * extra: platform totals per launch path (`id` = `bootr` | `clanker` | `clanker-v5`), bumped by the handlers: coins, volume, the
 * gross fee traders paid, what accrued to each Bootr slot kind, and what was claimed. `platformStats` keeps the
 * sums; `GET /platform/fees` reads this table.
 */
export const sourceStats = onchainTable('source_stats', (t) => ({
  id: t.text().primaryKey(),
  tokens: t.integer().notNull(),
  volumeTotalUsd: t.doublePrecision().notNull(),
  /** Gross swap fee (bootr: including RWAGMI's 10%; clanker: including Clanker's 20% on top; clanker-v5: the whole tax). */
  feesTotalUsd: t.doublePrecision().notNull(),
  feesAgentUsd: t.doublePrecision().notNull(),
  feesCreatorUsd: t.doublePrecision().notNull(),
  feesBurnUsd: t.doublePrecision().notNull(),
  feesPlatformUsd: t.doublePrecision().notNull(),
  /** Claims of every slot kind. */
  feesClaimedUsd: t.doublePrecision().notNull(),
  /** Claims of the platform slot only. */
  feesPlatformClaimedUsd: t.doublePrecision().notNull(),
  updatedAt: t.integer().notNull(),
}));

export const platformConfig = onchainTable('platform_config', (t) => ({
  id: t.text().primaryKey(),
  graduationThresholdUsd: t.doublePrecision().notNull(),
  bootToken: t.hex(),
  /** extra: `default` | `env` | `admin` */
  source: t.text().notNull(),
  /** extra: last block whose USDC transfers into kernels were scanned. */
  fuelScannedTo: t.bigint().notNull(),
  updatedAt: t.integer().notNull(),
}));

/** extra: cached oracle prices (`ETH/USD`). */
export const priceFeed = onchainTable('price_feed', (t) => ({
  id: t.text().primaryKey(),
  priceUsd: t.doublePrecision().notNull(),
  /** Oracle `updatedAt`. */
  oracleUpdatedAt: t.integer().notNull(),
  blockNumber: t.bigint().notNull(),
}));

// ------------------------------------------------------------------ relations (GraphQL nesting)

export const tokenRelations = relations(token, ({ one, many }) => ({
  agent: one(agent, { fields: [token.kernel], references: [agent.id] }),
  clankerPool: one(clankerPool, { fields: [token.id], references: [clankerPool.id] }),
  trades: many(trade),
  feeAccruals: many(feeAccrual),
  feeClaims: many(feeClaim),
  feeCredits: many(feeCredit),
  feeSlots: many(feeSlot),
  feeSlotUpdates: many(feeSlotUpdate),
  dividendCredits: many(dividendCredit),
  burns: many(burn),
  balances: many(balance),
  milestones: many(milestone),
}));

export const agentRelations = relations(agent, ({ one, many }) => ({
  tokenRef: one(token, { fields: [agent.token], references: [token.id] }),
  sessionKeys: many(sessionKey),
  feedbacks: many(feedback),
  fuelEvents: many(fuel),
}));

export const tradeRelations = relations(trade, ({ one }) => ({
  tokenRef: one(token, { fields: [trade.token], references: [token.id] }),
}));

export const feeAccrualRelations = relations(feeAccrual, ({ one }) => ({
  tokenRef: one(token, { fields: [feeAccrual.token], references: [token.id] }),
}));

export const feeClaimRelations = relations(feeClaim, ({ one }) => ({
  tokenRef: one(token, { fields: [feeClaim.token], references: [token.id] }),
}));

export const feeCreditRelations = relations(feeCredit, ({ one }) => ({
  tokenRef: one(token, { fields: [feeCredit.token], references: [token.id] }),
}));

export const feeSlotRelations = relations(feeSlot, ({ one }) => ({
  tokenRef: one(token, { fields: [feeSlot.token], references: [token.id] }),
}));

export const feeSlotUpdateRelations = relations(feeSlotUpdate, ({ one }) => ({
  tokenRef: one(token, { fields: [feeSlotUpdate.token], references: [token.id] }),
}));

export const dividendCreditRelations = relations(dividendCredit, ({ one }) => ({
  tokenRef: one(token, { fields: [dividendCredit.token], references: [token.id] }),
}));

export const burnRelations = relations(burn, ({ one }) => ({
  tokenRef: one(token, { fields: [burn.token], references: [token.id] }),
}));

export const balanceRelations = relations(balance, ({ one }) => ({
  tokenRef: one(token, { fields: [balance.token], references: [token.id] }),
}));

export const milestoneRelations = relations(milestone, ({ one }) => ({
  tokenRef: one(token, { fields: [milestone.token], references: [token.id] }),
}));

export const sessionKeyRelations = relations(sessionKey, ({ one }) => ({
  agentRef: one(agent, { fields: [sessionKey.kernel], references: [agent.id] }),
}));

export const feedbackRelations = relations(feedback, ({ one }) => ({
  agentRef: one(agent, { fields: [feedback.kernel], references: [agent.id] }),
}));

export const fuelRelations = relations(fuel, ({ one }) => ({
  agentRef: one(agent, { fields: [fuel.kernel], references: [agent.id] }),
}));

// ------------------------------------------------------------------ coins without an agent
//
// A coin launched through `BootrCoinLauncher` on Bootr's own launch factory (docs/design/private-launches.md): no
// treasury, no identity, no agent. These coins live in tables of their own, every one below this line, and no handler of
// theirs writes a table above it. So nothing an agent coin's reader gets can change: `token`, `agent`, `trade`,
// `balance`, the fee tables, `milestone`, `dailyStat`, `platformStats` and `sourceStats` hold agent coins only, and a
// coin without an agent is never offered to anything that looks for agents. Shapes follow the tables above where the
// meaning is the same, so a page can read both with one set of components.

/**
 * A coin without an agent. The pool is paired with any asset the factory has registered (`pairedToken`; native ETH is
 * the zero address): ETH and USDC have a USD price here (`pairedPriced`), any other asset does not yet, so its coins
 * carry `priceQuote` and zero USD figures.
 *
 * Tax. `buyTaxBps` / `sellTaxBps` are hundredths of a bip (15_000 = 1.5%) and a trade pays its side's rate, taken by
 * the hook on top of the pool's amounts. The six `*Bps` split columns are bps of the buy tax and sum to 10_000:
 * `protocolBps` (the factory's protocol share, which on Bootr's factory is Bootr's own), `platformBps` (the launcher's
 * locked slot), `creatorBps` (the creator's own row), `rewardsBps` (the extra reward rows), `burnBps` (taken in the coin
 * for the dead address) and `dividendBps` (holders, through the coin's dividend tracker). `burnShareBps`,
 * `dividendShareBps` and `platformShareBps` are the launch settings as given: bps of what is left after the protocol
 * share.
 */
export const coin = onchainTable(
  'coin',
  (t) => ({
    id: t.hex().primaryKey(),
    chainId: t.integer().notNull(),
    /** The `BootrCoinLauncher` that launched it. */
    launcher: t.hex().notNull(),
    name: t.text().notNull(),
    symbol: t.text().notNull(),
    /** The coin's `image` and `metadata` keys, as the chain has them now (the creator may edit them while editable). */
    image: t.text().notNull(),
    metadata: t.text().notNull(),
    /** `LaunchContext.context` (`{"interface":"Bootr","platform":"bootr.fun","id":<draft>}`), empty when none. */
    context: t.text().notNull(),
    creator: t.hex().notNull(),
    poolId: t.hex().notNull(),
    hook: t.hex().notNull(),
    feeEscrow: t.hex().notNull(),
    pairedToken: t.hex().notNull(),
    /** The paired asset's own `symbol()` (`ETH` for native ETH), `?` when it could not be read. */
    pairedSymbol: t.text().notNull(),
    pairedDecimals: t.integer().notNull(),
    /** True when the paired asset has a USD price here (ETH at ETH/USD, USDC at one dollar); false: USD figures are 0. */
    pairedPriced: t.boolean().notNull(),
    coinIsToken0: t.boolean().notNull(),
    tickSpacing: t.integer().notNull(),
    /** The pool's opening tick, in the pool's own frame. */
    startingTick: t.integer().notNull(),
    /** The seeded band (the whole supply, single-sided). */
    tickLower: t.integer().notNull(),
    tickUpper: t.integer().notNull(),
    buyTaxBps: t.integer().notNull(),
    sellTaxBps: t.integer().notNull(),
    burnShareBps: t.integer().notNull(),
    dividendShareBps: t.integer().notNull(),
    platformShareBps: t.integer().notNull(),
    protocolBps: t.integer().notNull(),
    platformBps: t.integer().notNull(),
    creatorBps: t.integer().notNull(),
    rewardsBps: t.integer().notNull(),
    burnBps: t.integer().notNull(),
    dividendBps: t.integer().notNull(),
    /** Who the protocol share is credited to (`LaunchTaxConfigured`, else the first `ProtocolFeeCredited`); null until known. */
    protocolRecipient: t.hex(),
    /** The platform slot's recipient at launch (`CoinLaunched.platformRecipient`). */
    platformRecipient: t.hex().notNull(),
    /** With dividends: the least holding that earns them (raw coin units) and the coin's tracker; null otherwise. */
    minDividendHolding: t.bigint(),
    dividendContract: t.hex(),
    /** The factory's anti-snipe fee on the first buys was on at launch. */
    antiSnipe: t.boolean().notNull(),
    /** The creator may still change image and metadata; false once locked (`metadataLocked`) or when launched fixed. */
    metadataEditable: t.boolean().notNull(),
    metadataLocked: t.boolean().notNull(),
    metadataUpdatedAt: t.integer(),
    /** The launcher's flat launch fee this launch paid (`LaunchFeePaid`), wei; 0 when none. */
    launchFeeWei: t.bigint().notNull(),
    launchedAt: t.integer().notNull(),
    launchBlock: t.bigint().notNull(),
    launchTx: t.hex().notNull(),
    /** Log index of `CoinLaunched`: the launch transaction's earlier logs are replayed by the launch handler. */
    launchLogIndex: t.integer().notNull(),
    totalSupply: t.bigint().notNull(),
    sqrtPriceX96: t.bigint().notNull(),
    tick: t.integer().notNull(),
    poolLiquidity: t.bigint().notNull(),
    positionLiquidity: t.bigint().notNull(),
    /** Coin price in ETH (0 without a USD price), in the paired asset (whole units) and in USD. */
    priceWeth: t.doublePrecision().notNull(),
    priceQuote: t.doublePrecision().notNull(),
    priceUsd: t.doublePrecision().notNull(),
    marketCapUsd: t.doublePrecision().notNull(),
    liquidityUsd: t.doublePrecision().notNull(),
    volume24hUsd: t.doublePrecision().notNull(),
    volume7dUsd: t.doublePrecision().notNull(),
    fees24hUsd: t.doublePrecision().notNull(),
    change24hPct: t.doublePrecision(),
    trades24h: t.integer().notNull(),
    /** Every trade so far. */
    tradeCount: t.integer().notNull(),
    volumeTotalUsd: t.doublePrecision().notNull(),
    /** The same volume in the paired asset's base units: exact, and there for coins without a USD price. */
    volumeTotalQuote: t.bigint().notNull(),
    /** The whole tax traders paid (quote side and burn), in USD at each trade's prices. */
    feesTotalUsd: t.doublePrecision().notNull(),
    /** Its quote side in the paired asset's base units, exact. */
    feesTotalQuote: t.bigint().notNull(),
    /** What was credited to the protocol's recipient: the protocol share, anti-snipe surcharges and redirected dividends. */
    feesProtocolUsd: t.doublePrecision().notNull(),
    dividendsTotalUsd: t.doublePrecision().notNull(),
    dividendsRedirectedUsd: t.doublePrecision().notNull(),
    /** Coins the burn tax set aside (`BurnTaxCredited`), and of those the ones already paid out to the dead address. */
    burnCreditedTotal: t.bigint().notNull(),
    burnedTotal: t.bigint().notNull(),
    /** The coin's balance at 0x…dEaD from every Transfer; left out of `marketCapUsd`. */
    deadBalance: t.bigint().notNull(),
    lastTradeAt: t.integer(),
    holders: t.integer().notNull(),
    /**
     * Privacy (design note section 3.1): whether the launcher has recorded a private version of the coin, which
     * contract it is (`privacyWrapper`, Inco's wrapper of this coin), the vault that holds the wrapped coins, when it
     * was switched on and whether that was in the launch transaction. Once on it never goes off.
     */
    privacy: t.boolean().notNull(),
    privacyWrapper: t.hex(),
    privacyVault: t.hex(),
    privacyEnabledAt: t.integer(),
    privacyAtLaunch: t.boolean().notNull(),
    privacyTx: t.hex(),
    /**
     * Coins wrapped less coins unwrapped, from the wrapper's own events since the launcher recorded it. The vault's
     * balance of the coin (`coinBalance` of `privacyVault`) is the backing on chain and can be higher: anyone may send
     * coins to the vault, and a wrapper someone created before the switch may have taken wraps the indexer did not see.
     */
    wrappedTotal: t.bigint().notNull(),
    wraps: t.integer().notNull(),
    unwraps: t.integer().notNull(),
    /** Private sends seen (sender and receiver are public, amounts are not). */
    privateTransfers: t.integer().notNull(),
  }),
  (table) => ({
    creatorIdx: index().on(table.creator),
    launchedAtIdx: index().on(table.launchedAt),
    privacyIdx: index().on(table.privacy),
  }),
);

/** Pool id to coin, for the hook's events (which name the pool), with the v4 pool key. */
export const coinPool = onchainTable('coin_pool', (t) => ({
  id: t.hex().primaryKey(),
  coin: t.hex().notNull(),
  currency0: t.hex().notNull(),
  currency1: t.hex().notNull(),
  fee: t.integer().notNull(),
  tickSpacing: t.integer().notNull(),
  hooks: t.hex().notNull(),
}));

/**
 * A trade of a coin without an agent. `amountToken` and `amountPaired` are the pool's own amounts, as in `trade`; the
 * tax is on top and exact here: `feeQuote` in the paired asset (the protocol share and any anti-snipe surcharge
 * included) and `feeToken` in the coin (the burn). A buyer paid `amountPaired + feeQuote` and received `amountToken -
 * feeToken`; a seller paid `amountToken + feeToken` and received `amountPaired - feeQuote`.
 */
export const coinTrade = onchainTable(
  'coin_trade',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    /** The transaction's sender. */
    trader: t.hex().notNull(),
    /** PoolManager `Swap.sender` (a router). */
    sender: t.hex().notNull(),
    side: t.text().notNull(),
    amountToken: t.bigint().notNull(),
    amountPaired: t.bigint().notNull(),
    priceQuote: t.doublePrecision().notNull(),
    priceUsd: t.doublePrecision().notNull(),
    valueUsd: t.doublePrecision().notNull(),
    feeQuote: t.bigint().notNull(),
    feeToken: t.bigint().notNull(),
    feeUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    coinTsIdx: index().on(table.coin, table.timestamp),
    coinBlockIdx: index().on(table.coin, table.blockNumber, table.logIndex),
    tsIdx: index().on(table.timestamp),
    traderIdx: index().on(table.trader),
  }),
);

/** Hourly buckets behind a coin's rolling 24 h and 7 d figures (src/lib/windows.ts). */
export const coinWindow = onchainTable('coin_window', (t) => ({
  id: t.hex().primaryKey(),
  buckets: t.json().notNull(),
}));

/** ERC-20 balances of coins without an agent (holder counts, the vault's balance, holdings). */
export const coinBalance = onchainTable(
  'coin_balance',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    holder: t.hex().notNull(),
    amount: t.bigint().notNull(),
    updatedAt: t.integer().notNull(),
  }),
  (table) => ({
    holderIdx: index().on(table.holder),
    coinIdx: index().on(table.coin),
  }),
);

/**
 * A coin's fee slots on the hook, in slot order: `platform` (slot 0, locked: the launcher is its admin), `creator` (the
 * creator's own row) and `recipient` (an extra reward row), each with the admin who may change its recipient and admin
 * on the hook. `weightBps` is the hook's weight among the slots (sum 10_000), `bps` the slot's part of the buy tax.
 */
export const coinFeeSlot = onchainTable(
  'coin_fee_slot',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    slot: t.integer().notNull(),
    recipient: t.hex().notNull(),
    admin: t.hex().notNull(),
    weightBps: t.integer().notNull(),
    bps: t.integer().notNull(),
    /** `platform` | `creator` | `recipient`; null for a slot the launcher's layout does not explain. */
    kind: t.text(),
  }),
  (table) => ({ coinIdx: index().on(table.coin) }),
);

/** A slot admin's change on the hook (`FeeSlotRecipientUpdated` / `FeeSlotAdminUpdated`); `coinFeeSlot` holds the result. */
export const coinFeeSlotUpdate = onchainTable(
  'coin_fee_slot_update',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    slot: t.integer().notNull(),
    /** `recipient` | `admin` */
    field: t.text().notNull(),
    from: t.hex().notNull(),
    to: t.hex().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ coinIdx: index().on(table.coin) }),
);

/**
 * Every credit the hook booked in the fee escrow for a swap of a coin, exact and per swap. `kind`: a slot's
 * (`platform`, `creator`, `recipient`, with `slot`), `burn` (in the coin, for the dead address), `dividend` (to the
 * coin's tracker), `dividendRedirected` (that share sent to the protocol's recipient while no holder qualifies),
 * `protocol` (the protocol share, to the protocol's recipient: Bootr's treasury on Bootr's factory), `antiSnipe` (the
 * surcharge of the first seconds, to the same recipient) or `integrator` (unused by Bootr's launcher).
 */
export const coinFeeCredit = onchainTable(
  'coin_fee_credit',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    poolId: t.hex().notNull(),
    kind: t.text().notNull(),
    slot: t.integer(),
    recipient: t.hex().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    /** The `coinTrade` this credit belongs to. */
    tradeId: t.text().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    coinIdx: index().on(table.coin),
    recipientIdx: index().on(table.recipient),
    kindIdx: index().on(table.kind),
  }),
);

/**
 * What the escrow owes and has paid, per (recipient, asset, coin, kind). The escrow pays a recipient's whole balance
 * of one asset at once, across every coin and kind, so a claim is split over these rows by what each still has
 * outstanding; kept per kind, a wallet holding two kinds (the treasury as platform slot and protocol recipient) has
 * each told apart exactly.
 */
export const coinFeeBalance = onchainTable(
  'coin_fee_balance',
  (t) => ({
    id: t.text().primaryKey(),
    recipient: t.hex().notNull(),
    asset: t.hex().notNull(),
    coin: t.hex().notNull(),
    kind: t.text().notNull(),
    credited: t.bigint().notNull(),
    claimed: t.bigint().notNull(),
    outstanding: t.bigint().notNull(),
    creditedUsd: t.doublePrecision().notNull(),
    claimedUsd: t.doublePrecision().notNull(),
  }),
  (table) => ({
    ownerAssetIdx: index().on(table.recipient, table.asset),
    coinIdx: index().on(table.coin),
  }),
);

/** One coin's and kind's part of an escrow payout (`Claimed`). `destination` is where the money went. */
export const coinFeeClaim = onchainTable(
  'coin_fee_claim',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    recipient: t.hex().notNull(),
    destination: t.hex().notNull(),
    kind: t.text().notNull(),
    asset: t.hex().notNull(),
    amount: t.bigint().notNull(),
    amountUsd: t.doublePrecision().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    coinIdx: index().on(table.coin),
    recipientIdx: index().on(table.recipient),
  }),
);

/**
 * Totals over every coin without an agent (`id` = `global`): what the path launched, traded and paid, and what of it
 * reached Bootr (`feesProtocolUsd`: everything credited to the protocol's recipient; `feesPlatformUsd`: the locked
 * platform slots). Kept apart from `platformStats` and `sourceStats`, which stay agent coins only.
 */
export const coinStats = onchainTable('coin_stats', (t) => ({
  id: t.text().primaryKey(),
  coins: t.integer().notNull(),
  privacyCoins: t.integer().notNull(),
  trades: t.integer().notNull(),
  volumeTotalUsd: t.doublePrecision().notNull(),
  feesTotalUsd: t.doublePrecision().notNull(),
  feesProtocolUsd: t.doublePrecision().notNull(),
  feesPlatformUsd: t.doublePrecision().notNull(),
  /** The creators' own rows and the extra reward rows together. */
  feesCreatorUsd: t.doublePrecision().notNull(),
  feesBurnUsd: t.doublePrecision().notNull(),
  feesDividendUsd: t.doublePrecision().notNull(),
  feesClaimedUsd: t.doublePrecision().notNull(),
  /** Flat launch fees paid to the platform, wei. */
  launchFeesWei: t.bigint().notNull(),
  /** Rolling sums over the coins, refreshed by the snapshot. */
  volume24hUsd: t.doublePrecision().notNull(),
  fees24hUsd: t.doublePrecision().notNull(),
  wraps: t.integer().notNull(),
  unwraps: t.integer().notNull(),
  /**
   * ETH/USD (Chainlink) as this path's handlers last read it, and the block of that read. Kept here and not in
   * `priceFeed`, whose refresh times decide the prices agent coins are valued at.
   */
  ethPriceUsd: t.doublePrecision().notNull(),
  ethPriceBlock: t.bigint().notNull(),
  updatedAt: t.integer().notNull(),
}));

/**
 * A coin launcher's own settings, as its events last said: the terms of future launches (`CoinDefaultsUpdated`), the
 * flat launch fee (`LaunchFeeUpdated`) and the contract that creates private versions (`WrapperFactoryUpdated`; the
 * zero address: launches with privacy and switch-ons are off).
 */
export const coinLauncher = onchainTable('coin_launcher', (t) => ({
  id: t.hex().primaryKey(),
  platformShareBps: t.integer(),
  platformRecipient: t.hex(),
  minTaxBps: t.integer(),
  maxTaxBps: t.integer(),
  maxRewardRows: t.integer(),
  launchFeeWei: t.bigint(),
  wrapperFactory: t.hex(),
  updatedAt: t.integer().notNull(),
}));

/** A paired asset the owner took off a coin launcher, or admitted again (`QuoteBlockedUpdated`): its latest state. */
export const coinQuoteBlocked = onchainTable('coin_quote_blocked', (t) => ({
  id: t.text().primaryKey(),
  launcher: t.hex().notNull(),
  quote: t.hex().notNull(),
  blocked: t.boolean().notNull(),
  updatedAt: t.integer().notNull(),
  txHash: t.hex().notNull(),
}));

// ------------------------------------------------------------------ privacy (Inco wrappers of coins with privacy)

/**
 * A coin's private version as the launcher recorded it (`PrivacyEnabled`): the wrapper contract (one per coin), the
 * shared vault its wrapped coins sit in, the factory that made it and whether this launch or switch-on created it
 * (`created` false: someone had created it before, and its earlier activity is not in `privacyActivity`).
 */
export const privacyWrapper = onchainTable(
  'privacy_wrapper',
  (t) => ({
    id: t.hex().primaryKey(),
    coin: t.hex().notNull(),
    vault: t.hex(),
    wrapperFactory: t.hex().notNull(),
    created: t.boolean().notNull(),
    atLaunch: t.boolean().notNull(),
    enabledAt: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({ coinIdx: index().on(table.coin) }),
);

/**
 * What a wrapper's events make public, one row each (design note section 4):
 * - `wrap`: `account` received a private balance of `amount` coins that `counterparty` paid into the vault.
 * - `unwrap`: `account` gave up `amount` of its private balance and `counterparty` received the coins.
 * - `transfer`: `account` sent a private amount to `counterparty`. The amount is not public and `amount` is null:
 *   the row says that a send happened between the two, nothing more.
 * `handle` is the event's encrypted-amount reference (wrap and transfer), which only someone with access can decrypt;
 * it is not an amount. `disclosed` is set when that reference was later made public on chain (`AmountDisclosed`).
 */
export const privacyActivity = onchainTable(
  'privacy_activity',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    wrapper: t.hex().notNull(),
    /** `wrap` | `unwrap` | `transfer` */
    kind: t.text().notNull(),
    account: t.hex().notNull(),
    counterparty: t.hex().notNull(),
    amount: t.bigint(),
    handle: t.hex(),
    disclosed: t.bigint(),
    /** The transaction's sender (a router's user). */
    txFrom: t.hex().notNull(),
    timestamp: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    coinIdx: index().on(table.coin, table.blockNumber, table.logIndex),
    accountIdx: index().on(table.account),
    counterpartyIdx: index().on(table.counterparty),
    handleIdx: index().on(table.handle),
  }),
);

/**
 * An account's public record with one coin's private version: coins wrapped to it, coins it unwrapped, and how many
 * private sends it made and received. `wrappedIn - unwrappedOut` is not its private balance: private sends move
 * balances without a public amount.
 */
export const privacyAccount = onchainTable(
  'privacy_account',
  (t) => ({
    id: t.text().primaryKey(),
    coin: t.hex().notNull(),
    account: t.hex().notNull(),
    wrappedIn: t.bigint().notNull(),
    unwrappedOut: t.bigint().notNull(),
    wraps: t.integer().notNull(),
    unwraps: t.integer().notNull(),
    transfersOut: t.integer().notNull(),
    transfersIn: t.integer().notNull(),
    firstAt: t.integer().notNull(),
    lastAt: t.integer().notNull(),
  }),
  (table) => ({
    accountIdx: index().on(table.account),
    coinIdx: index().on(table.coin),
  }),
);

export const coinRelations = relations(coin, ({ one, many }) => ({
  trades: many(coinTrade),
  feeSlots: many(coinFeeSlot),
  feeSlotUpdates: many(coinFeeSlotUpdate),
  feeCredits: many(coinFeeCredit),
  feeClaims: many(coinFeeClaim),
  feeBalances: many(coinFeeBalance),
  balances: many(coinBalance),
  wrapper: one(privacyWrapper, { fields: [coin.privacyWrapper], references: [privacyWrapper.id] }),
  privacyActivity: many(privacyActivity),
  privacyAccounts: many(privacyAccount),
}));

export const coinTradeRelations = relations(coinTrade, ({ one }) => ({
  coinRef: one(coin, { fields: [coinTrade.coin], references: [coin.id] }),
}));

export const coinFeeSlotRelations = relations(coinFeeSlot, ({ one }) => ({
  coinRef: one(coin, { fields: [coinFeeSlot.coin], references: [coin.id] }),
}));

export const coinFeeSlotUpdateRelations = relations(coinFeeSlotUpdate, ({ one }) => ({
  coinRef: one(coin, { fields: [coinFeeSlotUpdate.coin], references: [coin.id] }),
}));

export const coinFeeCreditRelations = relations(coinFeeCredit, ({ one }) => ({
  coinRef: one(coin, { fields: [coinFeeCredit.coin], references: [coin.id] }),
}));

export const coinFeeClaimRelations = relations(coinFeeClaim, ({ one }) => ({
  coinRef: one(coin, { fields: [coinFeeClaim.coin], references: [coin.id] }),
}));

export const coinFeeBalanceRelations = relations(coinFeeBalance, ({ one }) => ({
  coinRef: one(coin, { fields: [coinFeeBalance.coin], references: [coin.id] }),
}));

export const coinBalanceRelations = relations(coinBalance, ({ one }) => ({
  coinRef: one(coin, { fields: [coinBalance.coin], references: [coin.id] }),
}));

export const privacyActivityRelations = relations(privacyActivity, ({ one }) => ({
  coinRef: one(coin, { fields: [privacyActivity.coin], references: [coin.id] }),
}));

export const privacyAccountRelations = relations(privacyAccount, ({ one }) => ({
  coinRef: one(coin, { fields: [privacyAccount.coin], references: [coin.id] }),
}));
