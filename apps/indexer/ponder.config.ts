import { createConfig, factory } from 'ponder';
import { getAbiItem } from 'viem';

import { AgentGuardianAbi } from './abis/AgentGuardian';
import { BootrClankerLauncherAbi } from './abis/BootrClankerLauncher';
import { BootrCoinLauncherAbi } from './abis/BootrCoinLauncher';
import { LaunchFeeEscrowAbi, LaunchHookAbi, LaunchTokenAbi } from './abis/LaunchSuite';
import { PrivacyWrapperAbi } from './abis/PrivacyWrapper';
import { ClankerV5LaunchedEvent, ClankerV5MetadataEvents, QuoteAllowedUpdatedEvent } from './abis/BootrClankerLauncherV5';
import { BootrLauncherAbi } from './abis/BootrLauncher';
import { BuybackBurnerAbi } from './abis/BuybackBurner';
import { B20TokenAbi } from './abis/B20Token';
import { ClankerFeeLockerAbi } from './abis/ClankerFeeLocker';
import { ClankerLpLockerFeeConversionAbi } from './abis/ClankerLpLockerFeeConversion';
import { ClankerV5FeeEscrowAbi, ClankerV5HookAbi } from './abis/ClankerV5';
import { ReputationRegistryAbi } from './abis/ReputationRegistry';
import { RwagmiHookV3Abi } from './abis/RwagmiHookV3';
import { RwagmiLauncherV3Abi } from './abis/RwagmiLauncherV3';
import { RwagmiLpLockerV3Abi } from './abis/RwagmiLpLockerV3';
import { indexerRpc } from './rpc-budget';
import { enabledSources, indexerEnv, snapshotBlockSources } from './src/lib/env';

/**
 * Single-chain config selected by CHAIN_ID (84532 Base Sepolia by default, 8453 Base).
 *
 * Coins come from two launch paths (docs/design/clanker-launch.md):
 *
 * - Bootr path: `BootrLauncher` launches through the RWAGMI v3 launcher (B20 tokens in Uniswap v4 pools, swap fee
 *   taken in WETH by the RWAGMI hook, reward ledger in the RWAGMI LP locker; docs/rwagmi-migration.md). Needs
 *   `BOOTR_LAUNCHERS` (or `BOOTR_LAUNCHER_ADDRESS`) and the RWAGMI v3 stack (Base mainnet only).
 * - Clanker path: `BootrClankerLauncher` launches through Clanker v4 and `BootrClankerLauncherV5` through Clanker
 *   v5 (`BOOTR_CLANKER_LAUNCHERS=addr@block,...` lists both kinds, empty = off). Both wrappers emit the same
 *   `AgentLaunched`; v4 adds `ClankerLaunched` (pool id, hook, locker, fee) and v5 `ClankerV5Launched` (pool id,
 *   hook, escrow, quote, tick spacing, tax), which is how the launch handler tells them apart. v4 rewards are
 *   collected by `ClankerLpLockerFeeConversion` (`ClaimedRewards`, per slot, after conversion) and paid out by
 *   `ClankerFeeLocker` (`ClaimTokens`); v5 taxes are credited per swap by the `TaxLaunchHook`
 *   (`CreatorTaxCredited` per slot, `BurnTaxCredited` in the coin) and paid out by the `FeeEscrow` (`Claimed`).
 *   The lockers, the hook and the escrow are single public contracts: Ponder's log filter cannot take a dynamic
 *   token set, so the handlers drop events of coins that are not ours (as the Bootr path does for the RWAGMI
 *   hook / locker). docs/design/clanker-launch.md (v4), docs/design/clanker-v5-migration.md (v5).
 *
 * Swaps: the Uniswap v4 PoolManager is not a source. Its `Swap` has the pool id as an event argument, Ponder 0.18
 * filters arguments by static values only (`factory()` works for `address` alone), and unfiltered it is every v4
 * swap on Base. The coins' own `Transfer` (`BootrToken`) carries the signal instead; see src/lib/swaps.ts.
 *
 * When neither path is configured every launch-derived source is skipped with a warning and only the periodic
 * snapshot block handler runs (ETH/USD + platform rollups), so `ponder dev` still boots.
 *
 * RWAGMI is a public launcher: `B20LaunchCreatedV3` is filtered on `creator == BootrLauncher` (the launcher is the
 * RWAGMI caller), and the pool / fee / claim handlers drop everything that is not a Bootr pool or fee recipient.
 *
 * Several launcher deployments can be followed at once per path: the launcher sources and the coin factory take
 * the whole address lists, the RWAGMI filter accepts any Bootr launcher as `creator`, and every source starts at
 * the earliest deploy block of its path. Handlers read `event.log.address` for the emitting launcher. The address
 * lists are part of Ponder's build id, so adding a launcher means a new DATABASE_SCHEMA and a backfill (served
 * mostly from Ponder's RPC cache); see README "Adding a launcher".
 *
 * Coins without an agent are a third path with nothing in common with the two above
 * (docs/design/private-launches.md): `BootrCoinLauncher` (`BOOTR_COIN_LAUNCHERS=addr@block,...`) launches on Bootr's
 * own launch factory suite, whose hook and fee escrow come from the env alone (`BOOTR_LAUNCH_HOOK_ADDRESS`,
 * `BOOTR_LAUNCH_FEE_ESCROW_ADDRESS`; no address is built in). Its five sources are registered only when all of that is
 * set: the launcher, its coins (`BootrCoin`, a factory on `CoinLaunched`), the hook (`LaunchHook`: one `Trade` per
 * swap, which is how swaps are found, never the PoolManager), the escrow (`LaunchFeeEscrow`) and the coins' privacy
 * wrappers (`PrivacyWrapper`, a factory on `PrivacyEnabled`). Unset, this config is exactly what it was without them.
 */
const env = indexerEnv();
const chain = env.chainName;
const startBlock = env.startBlock;
const rwagmiStartBlock = env.rwagmiStartBlock;
const clankerStartBlock = env.clankerStartBlock;
const clankerV5StartBlock = env.clankerV5StartBlock;
const anyStartBlock = env.anyStartBlock;

const launcherAddresses = env.launchers.map((l) => l.address);
const clankerLauncherAddresses = env.clankerLaunchers.map((l) => l.address);
const hasLauncher = launcherAddresses.length > 0;
const hasClankerLauncher = clankerLauncherAddresses.length > 0;
const enabled = enabledSources(env);

if (!hasLauncher && !hasClankerLauncher) {
  console.warn(
    '[indexer] no launcher configured (BOOTR_LAUNCHERS / BOOTR_LAUNCHER_ADDRESS / BOOTR_CLANKER_LAUNCHERS empty): skipping every launch-derived source (coins, burners, fees, swaps, reputation).',
  );
}
if (hasLauncher && !env.rwagmi) {
  console.warn(
    `[indexer] no RWAGMI v3 launch stack for chain ${env.chainId} (set RWAGMI_LAUNCHER_V3_ADDRESS, RWAGMI_HOOK_V3_ADDRESS, RWAGMI_LOCKER_V3_ADDRESS): skipping BootrLauncher and the Bootr path.`,
  );
}
if (hasClankerLauncher && !env.clanker) {
  console.warn(
    `[indexer] no Clanker v4 stack for chain ${env.chainId} (set CLANKER_FACTORY_ADDRESS, CLANKER_HOOK_ADDRESS, CLANKER_LOCKER_ADDRESS, CLANKER_FEE_LOCKER_ADDRESS): skipping the Clanker v4 fee sources.`,
  );
}
if (hasClankerLauncher && !env.clankerV5) {
  console.warn(
    `[indexer] no Clanker v5 stack for chain ${env.chainId} (set CLANKER_V5_FACTORY_ADDRESS, CLANKER_V5_HOOK_ADDRESS, CLANKER_V5_FEE_ESCROW_ADDRESS): skipping the Clanker v5 fee sources.`,
  );
}
if ((enabled.BootrLauncher || enabled.BootrClankerLauncher) && !env.guardian) {
  console.warn('[indexer] BOOTR_GUARDIAN_ADDRESS is empty: skipping AgentGuardian (activity, pause, dormancy).');
}
if (hasLauncher && startBlock === 'latest') {
  console.warn(
    '[indexer] BOOTR_START_BLOCK is empty: indexing from the latest block; earlier launches will be missing. Set it to the launcher deploy block.',
  );
}

if (env.coinLaunchers.length > 0 && !env.launchSuite) {
  console.warn(
    '[indexer] BOOTR_COIN_LAUNCHERS is set without BOOTR_LAUNCH_HOOK_ADDRESS and BOOTR_LAUNCH_FEE_ESCROW_ADDRESS: skipping coins without an agent.',
  );
}
if (env.coinLaunchers.length === 0 && env.launchSuite) {
  console.warn('[indexer] BOOTR_LAUNCH_HOOK_ADDRESS / BOOTR_LAUNCH_FEE_ESCROW_ADDRESS are set without BOOTR_COIN_LAUNCHERS: skipping coins without an agent.');
}

const agentLaunched = getAbiItem({ abi: BootrLauncherAbi, name: 'AgentLaunched' });
const coinLaunched = getAbiItem({ abi: BootrCoinLauncherAbi, name: 'CoinLaunched' });
const privacyEnabled = getAbiItem({ abi: BootrCoinLauncherAbi, name: 'PrivacyEnabled' });
const reputation = env.addresses.erc8004.reputationRegistry;
if ((enabled.BootrLauncher || enabled.BootrClankerLauncher) && !reputation) {
  console.warn(`[indexer] no ERC-8004 ReputationRegistry address for chain ${env.chainId}: skipping reputation.`);
}

// Placeholder used only to satisfy the static types of skipped sources; never sent to the RPC.
const ZERO = '0x0000000000000000000000000000000000000000' as const;
/** Every followed Bootr launcher (Ponder takes an address array per source and per factory). */
const launchers: readonly `0x${string}`[] = hasLauncher ? launcherAddresses : [ZERO];
/** Every followed Clanker launcher (v4 and v5 wrappers alike). */
const clankerLaunchers: readonly `0x${string}`[] = hasClankerLauncher ? clankerLauncherAddresses : [ZERO];
/**
 * The v4 wrapper's ABI plus the v5 wrapper's own events (its launch event, the creator's metadata edits and the
 * paired-asset allow-list): one source follows every Clanker launcher.
 */
const clankerLauncherAbi = [...BootrClankerLauncherAbi, ClankerV5LaunchedEvent, ...ClankerV5MetadataEvents, QuoteAllowedUpdatedEvent] as const;
/** Every followed launcher of coins without an agent. */
const coinLaunchers: readonly `0x${string}`[] = enabled.BootrCoinLauncher ? env.coinLaunchers.map((l) => l.address) : [ZERO];
const coinStartBlock = env.coinStartBlock;
/** Every launcher of either path: they emit the same `AgentLaunched`, which announces the coins. */
const allLaunchers: readonly `0x${string}`[] = [
  ...(enabled.BootrLauncher ? launcherAddresses : []),
  ...(enabled.BootrClankerLauncher ? clankerLauncherAddresses : []),
];

/** Every source with its full type; the ones whose address is unknown are dropped below. */
const allContracts = {
  BootrLauncher: {
    abi: BootrLauncherAbi,
    chain,
    address: launchers,
    startBlock,
  },
  /**
   * `AgentLaunched` (same ABI as BootrLauncher), `ClankerLaunched` (v4: pool id, hook, locker, MEV module, fee) and
   * `ClankerV5Launched` (v5: pool id, hook, escrow, quote, tick spacing, buy and sell tax, burn, dividends, sniper tax,
   * editable metadata), the v5 creator's `CoinImageUpdated` / `CoinMetadataUpdated` / `CoinMetadataLocked` and the
   * owner's `QuoteAllowedUpdated`.
   */
  BootrClankerLauncher: {
    abi: clankerLauncherAbi,
    chain,
    address: clankerLaunchers,
    startBlock: clankerStartBlock,
  },
  /**
   * Coins of both paths (`Transfer` for balances / holders); B20 and Clanker tokens share the ERC-20 surface. Also the
   * only signal of a swap: there is no `PoolManager` source (Ponder cannot filter `Swap` by a growing pool id list),
   * so a transfer to or from the PoolManager has its handler read the pool's `Swap` logs from the receipt
   * (src/lib/swaps.ts). The factory therefore has to list every launcher whose coins have pools, which it does: a
   * `token` row and its `pool` row are only ever written by an `AgentLaunched` handler of a launcher on these lists.
   */
  BootrToken: {
    abi: B20TokenAbi,
    chain,
    address: factory({ address: allLaunchers.length ? allLaunchers : [ZERO], event: agentLaunched, parameter: 'token' }),
    startBlock: anyStartBlock,
  },
  /** Bootr path only: the Clanker path's burn slot is the dead address, not a BuybackBurner clone. */
  BuybackBurner: {
    abi: BuybackBurnerAbi,
    chain,
    address: factory({ address: launchers, event: agentLaunched, parameter: 'burner' }),
    startBlock,
  },
  /** `B20LaunchCreatedV3` (Bootr launches only, see the filter) and `LaunchPoolCreatedV3` (pool id + key). */
  RwagmiLauncherV3: {
    abi: RwagmiLauncherV3Abi,
    chain,
    address: env.rwagmi?.launcher ?? ZERO,
    startBlock: rwagmiStartBlock,
    filter: { event: 'B20LaunchCreatedV3', args: { creator: launchers } },
  },
  /** `PoolFeesSettledV3` (credit per reward slot) and `QuoteRewardsClaimedV3` (claims). */
  RwagmiLpLockerV3: {
    abi: RwagmiLpLockerV3Abi,
    chain,
    address: env.rwagmi?.locker ?? ZERO,
    startBlock: rwagmiStartBlock,
  },
  /** `PoolFeeTakenV3`: the gross swap fee, in WETH. */
  RwagmiHookV3: {
    abi: RwagmiHookV3Abi,
    chain,
    address: env.rwagmi?.hook ?? ZERO,
    startBlock: rwagmiStartBlock,
  },
  /** `ClaimedRewards`: a Clanker coin's collected LP fees per reward slot, after fee-preference conversion. */
  ClankerLpLocker: {
    abi: ClankerLpLockerFeeConversionAbi,
    chain,
    address: env.clanker?.locker ?? ZERO,
    startBlock: clankerStartBlock,
  },
  /** `ClaimTokens` / `ClaimTokensPermissioned`: a fee owner's stored balance of an asset is paid out. */
  ClankerFeeLocker: {
    abi: ClankerFeeLockerAbi,
    chain,
    address: env.clanker?.feeLocker ?? ZERO,
    startBlock: clankerStartBlock,
  },
  /**
   * v5: `CreatorTaxCredited` (a fee slot's exact share of a swap's tax), `BurnTaxCredited` (the burn, in the coin),
   * `DividendTaxCredited` / `DividendTaxRedirected` (the holder dividends' share) and a slot admin's
   * `FeeSlotRecipientUpdated` / `FeeSlotAdminUpdated`.
   */
  ClankerV5Hook: {
    abi: ClankerV5HookAbi,
    chain,
    address: env.clankerV5?.hook ?? ZERO,
    startBlock: clankerV5StartBlock,
  },
  /** v5: `Claimed`: a recipient's whole escrow balance of a currency is paid out. */
  ClankerV5FeeEscrow: {
    abi: ClankerV5FeeEscrowAbi,
    chain,
    address: env.clankerV5?.feeEscrow ?? ZERO,
    startBlock: clankerV5StartBlock,
  },
  AgentGuardian: {
    abi: AgentGuardianAbi,
    chain,
    address: env.guardian ?? ZERO,
    startBlock: anyStartBlock,
  },
  ReputationRegistry: {
    abi: ReputationRegistryAbi,
    chain,
    address: reputation ?? ZERO,
    startBlock: anyStartBlock,
  },
  /**
   * Coins without an agent: `CoinLaunched`, then in the same receipt `LaunchContext`, `LaunchSettings`,
   * `PrivacyEnabled` (also later, from `enablePrivacy`) and `LaunchFeePaid`; the creator's `CoinImageUpdated` /
   * `CoinMetadataUpdated` / `CoinMetadataLocked`; the owner's `QuoteBlockedUpdated`, `CoinDefaultsUpdated`,
   * `WrapperFactoryUpdated` and `LaunchFeeUpdated`.
   */
  BootrCoinLauncher: {
    abi: BootrCoinLauncherAbi,
    chain,
    address: coinLaunchers,
    startBlock: coinStartBlock,
  },
  /** The coins of that launcher (`Transfer`: balances, holders, the dead balance, the vault's balance). */
  BootrCoin: {
    abi: LaunchTokenAbi,
    chain,
    address: factory({ address: coinLaunchers, event: coinLaunched, parameter: 'token' }),
    startBlock: coinStartBlock,
  },
  /**
   * Bootr's own hook: `Trade`, once per swap of a registered pool (the swap itself and its credits are read from that
   * transaction's receipt, src/lib/coin-swaps.ts), and a slot admin's `FeeSlotRecipientUpdated` / `FeeSlotAdminUpdated`.
   */
  LaunchHook: {
    abi: LaunchHookAbi,
    chain,
    address: env.launchSuite?.hook ?? ZERO,
    startBlock: coinStartBlock,
  },
  /** Bootr's own fee escrow: `Claimed`, a recipient's whole balance of one currency paid out. */
  LaunchFeeEscrow: {
    abi: LaunchFeeEscrowAbi,
    chain,
    address: env.launchSuite?.feeEscrow ?? ZERO,
    startBlock: coinStartBlock,
  },
  /**
   * The private version of a coin with privacy, one contract per coin, followed from the block the launcher records it
   * (`PrivacyEnabled.wrapper`): `ConfidentialTransfer` (a wrap, an unwrap's burn or a private send), `Unwrapped`,
   * `AmountDisclosed`.
   */
  PrivacyWrapper: {
    abi: PrivacyWrapperAbi,
    chain,
    address: factory({ address: coinLaunchers, event: privacyEnabled, parameter: 'wrapper' }),
    startBlock: coinStartBlock,
  },
} as const;

const snapshots = snapshotBlockSources(env);

/** INDEXER_DB_POOL_MAX as a whole number from 2 to 30, else undefined (Ponder's own default). */
function poolMax(): number | undefined {
  const n = Number(process.env.INDEXER_DB_POOL_MAX);
  return Number.isInteger(n) && n >= 2 && n <= 30 ? n : undefined;
}

const contracts = Object.fromEntries(
  Object.entries(allContracts).filter(([name]) => enabled[name as keyof typeof enabled]),
) as unknown as typeof allContracts;

export default createConfig({
  // INDEXER_DB_POOL_MAX caps this process's Postgres pool (Ponder's default is 30): with the live switch, two writers
  // and a reader can run at once beside the supervisor, sender and dataset under max_connections 100
  // (docs/deploy/live-switch.md). `database` is not part of Ponder's build id, so changing it needs no new schema.
  database: env.databaseUrl
    ? { kind: 'postgres', connectionString: env.databaseUrl, ...(poolMax() ? { poolConfig: { max: poolMax() } } : {}) }
    : { kind: 'pglite', directory: '.ponder/pglite' },
  ordering: 'multichain',
  // Only the selected chain is configured at runtime; both names exist for the static types.
  // `chains` is not part of Ponder's build id (build/index.ts hashes `ordering`, `contracts`, `accounts` and `blocks`),
  // so changing the RPC settings needs no new schema (rpc-budget.ts).
  chains: { [chain]: { id: env.chainId, rpc: indexerRpc({ urls: env.rpcUrls, budget: process.env.INDEXER_RPC_BU_PER_SEC, fallbackUrl: process.env.BASE_RPC_FALLBACK_URL, blocksUrl: process.env.INDEXER_BLOCKS_RPC_URL }) } } as unknown as {
    base: { id: 8453; rpc: string };
    baseSepolia: { id: 84532; rpc: string };
  },
  contracts,
  // One snapshot per 60 s of chain time: 30 blocks before Denim, 300 after it (`snapshotSources`, src/lib/blocks.ts).
  blocks: {
    BootrSnapshot: { chain, ...snapshots.main },
    ...(snapshots.preDenim ? { BootrSnapshotPreDenim: { chain, ...snapshots.preDenim } } : {}),
  } as unknown as {
    BootrSnapshot: { chain: typeof chain; startBlock: number | 'latest'; interval: number };
    BootrSnapshotPreDenim: { chain: typeof chain; startBlock: number | 'latest'; endBlock: number; interval: number };
  },
});
