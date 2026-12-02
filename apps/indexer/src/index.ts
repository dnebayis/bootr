/**
 * Ponder executes every file under src/ (except src/api and *.test.ts) as an indexing file:
 *   launcher.ts    Bootr path: RwagmiLauncherV3.B20LaunchCreatedV3 / LaunchPoolCreatedV3 (staged),
 *                  BootrLauncher.AgentLaunched (+ launchInfo slots, launch-tx replay: LiquidityPlacedV3, dev-buy
 *                  fee + swap, transfers, fuel). Clanker path: BootrClankerLauncher.ClankerLaunched (staged),
 *                  BootrClankerLauncher.AgentLaunched (+ TokenCreated / TokenRewardAdded from the receipt or
 *                  tokenRewards(token), launch-tx replay: dev-buy swap, transfers, fuel). Clanker v5: the same
 *                  BootrClankerLauncher.AgentLaunched when the receipt carries ClankerV5Launched (+ FeeSlotCreated,
 *                  LaunchTaxConfigured, Launched, Initialize / ModifyLiquidity, launch-tx replay incl. the dev buy's
 *                  tax credits)
 *   market.ts      coin ERC-20 Transfer (balances / holders) and, when the PoolManager is on one side of it, the
 *                  swaps of Bootr pools from that transaction's receipt (lib/swaps.ts, lib/swap-sync.ts)
 *   fees.ts        Bootr: RwagmiHookV3.PoolFeeTakenV3, RwagmiLpLockerV3.PoolFeesSettledV3 / QuoteRewardsClaimedV3,
 *                  BuybackBurner. Clanker: ClankerLpLockerFeeConversion.ClaimedRewards, ClankerFeeLocker.ClaimTokens.
 *                  Clanker v5: TaxLaunchHook CreatorTaxCredited / BurnTaxCredited, FeeEscrow.Claimed
 *   guardian.ts    AgentGuardian activity / pause / dormancy / session keys
 *   reputation.ts  ERC-8004 ReputationRegistry feedback
 *   snapshot.ts    periodic block handler (prices, balances, rolling windows, status, rollups)
 *   coin.ts        coins without an agent, in tables of their own (docs/design/private-launches.md):
 *                  BootrCoinLauncher.CoinLaunched (+ the launch receipt, launch-tx replay: transfers and the dev buy),
 *                  the creator's edits, the owner's settings, the coins' Transfer, the launch hook's Trade (one swap
 *                  whole, with its credits, from the receipt: lib/coin-swaps.ts) and slot changes, the fee escrow's
 *                  Claimed
 *   privacy.ts     the privacy of those coins: BootrCoinLauncher.PrivacyEnabled (the coin's wrapper, at launch or
 *                  later) and the wrapper's own ConfidentialTransfer (a wrap, or a private send without an amount),
 *                  Unwrapped and AmountDisclosed
 */
export {};
