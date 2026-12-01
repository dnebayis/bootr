# Private launches: Bootr's own v5 factory with an optional privacy mode

Written 2026-12-01 against `7905e98`. A design note: nothing here is built. Marks:
- **V**: read on 2026-12-01 on chain, in the verified source, or in a primary doc (named).
- **U**: inferred.

Research behind it: [docs/research/private-launches-2026-12.md](../research/private-launches-2026-12.md).

## 0. The idea in six lines

1. Bootr deploys its own copy of Clanker v5's contracts for every new coin, with or without an agent. The only change is the address suffix. The Clanker name appears nowhere.
2. Every pair Clanker offers on Base comes with it: ETH, USDC, 17 crypto tokens and 438 stock tokens.
3. The creator chooses at launch: a plain coin, or a coin with privacy. A coin with privacy gets a private version on Inco in the launch transaction, so a holder can keep a private balance and send privately.
4. One factory serves both kinds of launch. A coin is always a plain ERC-20 that trades on Uniswap v4. "Private" is something a holder does with it, not a different token.
5. A router turns "buy, then shield" and "unshield, then sell" into one transaction each.
6. The model is privacycash.fun: amounts and balances are hidden; wallets and pool trades stay public. There is no platform trading desk.

## 1. Decisions the owner already made (2026-12-01 and 2026-12-02)

- Take v5 as it is. Do not trim the tax, dividend or RWA code.
- Never use the Clanker name in contracts, the site or the copy.
- Privacy covers everything: plain coins and coins paired with stock tokens.
- Take every pair from Clanker's list.
- Inco is the privacy layer.
- No "Ghost fill" (a platform desk swapping private balances): its cost and risk outweigh what it adds (section 6).
- Privacy is the creator's choice at launch: a coin launches plain or with privacy (section 3.1).
- New agent coins launch through our factory too. Agent coins already launched stay where they are and stay visible on the site; nothing is migrated (section 2.4).
- No private versions of the stock tokens themselves (section 3.5).
- On a coin with privacy, private buy and sell is the default on the coin page, with the plain swap one click away.

## 2. Part A: Bootr's own v5 factory

### 2.1 What gets copied (V, Sourcify exact match of `0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0`)
- **Main contract:** `TaxRWAERC20LaunchpadFactory`, solc 0.8.26, viaIR, optimizer 200, cancun. It links the library `TaxLaunchOperations`, which we deploy ourselves.
- **Clanker's own files:** 24, all MIT. None of them contains the word "clanker".
- **Libraries:** OpenZeppelin, solmate, and Uniswap v4-core. Three v4-core libraries are BUSL-1.1; we use them the same way Clanker and every v4 hook does.
- **Contracts we deploy:** the factory, its token deployer, `TaxLaunchHook`, `FeeEscrow`, `TaxDividendDeployer`, `LaunchConsent`, `AnnouncementRegistry` and the launch-buy adapter (U: the full list comes from the factory's constructor and setters, read before the deploy script).
- **Source:** we take it from Sourcify, not from a GitHub repo. A script records the hash of every file, so "unchanged" can be checked.

### 2.2 What "as it is" still leaves to us
- **The address suffix.** `TOKEN_ADDRESS_SUFFIX = 0xcccc` is a constant (V). Decided (D1): our copy uses `0xbbbb`. This is the only change to the copied code. The web mines the salt the same way, and the work is the same, since both suffixes are 16 bits.
- **The protocol fee.** The factory's protocol share (`protocolTaxShare`, `minimum/maximumProtocolFeeRate`, `protocolFeeRecipient` in `TaxFeeMath`) is set by the owner (V). On our copy the owner is Bootr, so the whole protocol share is Bootr's. On agent coins Clanker takes this share today. Decided (D2): we use Clanker's live settings, which are listed below.

  Clanker's `taxPolicy()` on Base, 2026-12-02 (V):

  | Setting | Value |
  | --- | --- |
  | Buy and sell tax | 1% to 10% each |
  | Protocol share | 10% of the tax, never below 0.5% or above 1% of the trade |
  | Anti-snipe | starts at 99% total fee and lasts 20 s |
  | Minimum holding for dividends | 10,000 coins |

  For example, a coin with 5% tax pays 0.5% of every trade to the protocol, and the other 4.5% goes to the coin's slots.
- **Ownership.** The factory is `onlyOwner` for the band template, tax policy and bounds, launch supply, tick spacing, launch fee, quote registry and price updater (V). The owner is a Bootr multisig, not the deployer key. `renounceOwnership` is blocked while launches are on or a price updater is set (V).
- **The start price of each pair.** Each quote token has a start tick that the owner or `priceUpdater` sets (V). Clanker updates them: AAPLc is at revision 10 (V, `quoteRevision`).
  - Over 32 days Clanker moved the start ticks of AAPLc 10 times, XYZc 13, XOMc 11, cbBTC 18, and USDC once (V, `quoteRevision`). That is about every two to three days, when a price moves about one tick-spacing step.
  - Without updates, a new coin opens at a stale market cap. A stock that rose 10% gives a new coin a starting market cap 10% off.
  - Decided (D5, 2026-12-02): **mirror Clanker's start ticks.**
    - A daily supervisor job reads `quoteConfig` for all 457 pairs from Clanker's factory (one multicall) and compares them with ours.
    - It sends the differences through `batchSetQuoteStartTicks`, 64 per transaction, with a key that holds only the `priceUpdater` role.
    - We need no price feed, and the job is small.
    - If Clanker stops updating a pair, the job sees the revision stall and stops new launches on that pair (`unregisterQuote`), so no coin opens at an old price. A price feed is built only if that happens.

### 2.3 Pairs
- The list is [docs/research/data/v5-base-quote-tokens.json](../research/data/v5-base-quote-tokens.json): 457 tokens. All are registered on Clanker's factory, and their symbol and decimals match on chain (V, 2026-12-01).
- `batchRegisterQuotes` takes 64 at a time and wants them sorted by address (V, `MAX_BATCH_SIZE`, `_validateSortedAddress`). So registering the list takes 8 transactions.
- **The stock tokens.**
  - They live at `0xB200…` addresses whose code is the single byte `0xef` (V). They are Base-native tokens: their behaviour is set by the chain, not by a contract we can read.
  - They answer the ERC-20 calls Clanker's pools use, since Clanker launches against them today. Whether the issuer can freeze an address or restrict who holds them is unknown (U). That matters for the privacy part (section 3.5).

### 2.4 Who launches through it
- **Agentless coins** launch through a small Bootr launcher that calls our factory: the launch fee, the platform's locked slot, the creator's settings, and the privacy choice from section 3.1.
- **New agent coins** launch through our factory too (decided, D3).
  - `BootrClankerLauncherV5` binds its `factory`, `hook` and `feeEscrow` at deploy (V, immutables at lines 207-209). So the same launcher is deployed again against our factory, with the privacy choice added.
  - The agent's and the platform's locked slots stay as they are (5% and 30% of the pool after the protocol share). The protocol share, which Clanker takes today, goes to Bootr.
  - Privacy on an agent coin is for its holders. The agent's treasury keeps a plain balance: an agent holding or sending privately is not part of this note.
  - Whether one contract serves both agent and agentless launches is settled at build (U).
- **Agent coins already launched** stay on Clanker's factory.
  - Their liquidity is locked there for good, so they cannot move and cannot get the protocol share back.
  - The indexer keeps reading them and the site keeps showing them.
  - Once the new launcher is live, the old one stops taking launches (`pause`).

## 3. Part B: privacy with Inco

### 3.1 Plain or with privacy: the creator's choice
- The launch form has one switch, **Privacy**. It is one flag in the launch parameters.
- **With privacy:** the launcher calls Inco's `WrapperFactory.createWrapper(token)` (V, `0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8`, permissionless) in the launch transaction and records the wrapper for the coin. The coin has its private version from the first block. The coin page defaults to private buy and sell, and the wallet page lists the coin.
- **Plain:** no wrapper is created. The coin page is today's plain swap, and nothing about privacy is shown.
- **What the switch cannot do.** Inco's `createWrapper` is open to anyone, so a stranger can create a private version of a plain coin later. Bootr's site shows only the wrappers its own launcher recorded, so a plain coin stays plain on Bootr.
- **Turning it on later** (D7). The creator of a plain coin can switch privacy on afterwards through the launcher. It cannot be switched off, because holders would already have private balances.
- The wrapper follows Inco's `IncoERC7984` standard (ERC-7984 with `euint256` handles). The coin itself sits in Inco's shared `CommonVault` (V, `0x35A3…7E55`).
- Wrap and unwrap pay no Inco fee. Each encrypted input costs 0.000001 ETH (V, `getFee()`).

### 3.2 The router: one transaction each way
A small Bootr contract over the Uniswap v4 pool and the wrapper:
- **Buy privately:** swap ETH, USDC or the pair token for the coin, wrap, and credit the buyer's private balance.
- **Sell privately:** unwrap from the seller's private balance (Inco's unwrap carries a "balance ≥ amount" attestation, V), swap, and pay the seller.
- **Shield / unshield** without a trade: plain wrap and unwrap.

What it costs and protects:
- About 0.4M gas more than a plain swap (V, measured wrap cost).
- The router holds nothing between transactions.
- Slippage limits work as on a plain swap.

### 3.3 The wallet page
- Built on `@inco/ctoken` (MIT): private balance, private send, history, shield and unshield.
- Reading your own balance is a 4-hour session signature (V, Inco sessions doc), so the page asks once per session, not per read.
- Works with smart accounts through ERC-1271 (V).

### 3.4 Sub-wallets and viewing access
- **Sub-wallets.** Addresses derived from one signature of the user, so one person can split activity across several addresses. The same idea as privacycash.fun's vaults.
- **Viewing access.** Inco has no standing viewing key; an access grant covers one balance handle, and every balance change makes a new handle (V).
  - A "show my wallet to X" feature is therefore a Bootr service that, for as long as the user keeps it on, grants X each new handle.
  - It is weaker than privacycash.fun's irrevocable viewing pass, and it is honest about that.

### 3.5 Stock-paired coins and stock tokens
- **Coins paired with a stock token:** these are ordinary v5 coins, and the creator's privacy choice works the same way. Nothing special.
- **Stock tokens themselves:** we do **not** create wrappers for them (decided, D4).
  - All wrapped units would sit in Inco's one vault address, so one freeze by the issuer would lock every private holder at once.
  - Corporate actions would reach the vault, not the holders.

### 3.6 Dividends
- With dividends on, every transfer updates the holder's share (V, `TaxLaunchToken._transfer` → `TaxDividend.setShare`). So the vault would collect the dividends of everyone who wrapped.
- The factory owner can exclude an address by default (V, `setDefaultDividendExclusion`). We exclude the vault so its share is redistributed to the other holders instead of being stuck.
- A wrapped holder earns no dividend while wrapped. The site says so on the shield button. Paying dividends privately is out of scope.

## 4. What stays public and what is hidden (V, Inco docs and contracts)

| | Hidden | Public |
|---|---|---|
| Private balance | the amount | that the address holds the coin's private version |
| Private send | the amount | sender, receiver, which coin (each wrapper is its own contract) |
| Shield / unshield | | the address and the amount |
| Trade in the pool | | everything, as on any v4 pool |
| Total supply | | yes: the vault balance is the wrapped supply |

**Visible coin.** privacycash.fun also hides which token moved, because one pool holds every asset. With Inco the coin is visible, because each wrapper is a separate contract.

**Who can see.** Inco's TEE signers can see every balance (V). The site states this in plain words; it does not say "anonymous".

## 5. Risks

- **Inco control.**
  - A 4-of-6 Safe can upgrade Inco's core contracts with no delay, pause all decryption, or blocklist addresses (V).
  - While paused, nobody can unshield, so private balances are stuck.
  - The wrapper factory and the vault sit behind a 1-day timelock (V).
- **Usage and audit.** Inco's vault held about 82 USDC (V). An audit is claimed but no report is published (V).
- **Licence.**
  - Inco's `@inco/lightning` contracts are BUSL-1.1, and the wrapper code carries no licence (V).
  - We only call their deployed contracts, we do not copy them. The SDK is MIT.
- **Our contracts.** The router, the agentless launcher and the price-updater job are new code: they need tests, fork tests and a review before mainnet. The copied v5 code is used unchanged.
- **Legal.** Hiding balances is not anonymity, but "private" in the copy draws attention. We use the words "private balance" and "private send", never "untraceable" or "anonymous". Nothing here is legal advice.

## 6. Out of scope

- **No platform desk** that swaps private balances ("Ghost fill"). It would need the platform to hold stock in every coin plus USDC in a hot wallet, take price risk, and see every trade.
- **No confidential AMM** (encrypted reserves). Inco has none, and a hidden price does not work for a launchpad.
- **No hiding which coin moved** (that would need one multi-asset private contract).
- **No new platform token.**
- **No fee promises that a contract does not enforce.** privacycash.fun's "30% to the creator after graduation" is not enforced by any contract. On ours, every share is a slot in the hook.

## 7. Open decisions

| # | Decision | Recommendation |
|---|---|---|
| D1 | Address suffix | **Decided 2026-12-02: `0xbbbb`** |
| D2 | Protocol share and launch fee on our factory | **Decided 2026-12-02: Clanker's live settings, the share goes to Bootr** (section 2.2) |
| D3 | Move agent coins to our factory too | **Decided 2026-12-02: yes for new agent coins; launched ones stay and stay visible** (section 2.4) |
| D4 | Wrappers for the stock tokens themselves | **Decided 2026-12-02: no** |
| D5 | How pair start prices stay current | **Decided 2026-12-02: mirror Clanker's start ticks daily, and pause a pair whose updates stall** (section 2.2) |
| D6 | Private buy/sell through the router on by default on the coin page | **Decided 2026-12-02: yes on coins with privacy, with the plain swap one click away** |
| D7 | Can the creator of a plain coin switch privacy on later | Yes, one way: on, never off |

## 8. Order of work

1. **Factory copy.** Source hashes, deploy script, a fork test that launches against ETH, USDC and one stock token, and a check that the bytecode matches Clanker's apart from the `0xbbbb` suffix.
2. **Pairs.** Register the 457 pairs, then build the job that mirrors their start ticks (D5) before launches open.
3. **Launchers.** The agentless launcher and the agent launcher against our factory, both with the privacy choice, plus the vault's dividend exclusion. The old agent launcher is paused when the new one is live.
4. **Indexer.** The new factory, the new launchers, each coin's privacy flag, and the wrappers' wrap/unwrap events. That is a new `DATABASE_SCHEMA` through the live switch. Coins on Clanker's factory keep being read.
5. **Web.** The launch forms (agent and agentless, plain and stock pairs, the Privacy switch), and the wallet page.
6. **Router.** Then private buy and sell on the coin page.
7. **Last.** Sub-wallets and viewing access.

Steps 1-3 are contracts and need the owner's deploy; steps 4-5 can be built in parallel once the addresses exist.
