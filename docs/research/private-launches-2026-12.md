# Private launches: research notes (2026-12-01)

Goal set by the owner: take the Clanker v5 contracts as they are (MIT), deploy them as Bootr's own factory without the Clanker name, and add privacy on top, so one factory serves both plain and private launches, including coins paired with stock tokens. Nothing is decided or built yet.

## Clanker v5 source and licence
- The factory `0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0` (Base) is verified on Sourcify as an exact match. The contract is `TaxRWAERC20LaunchpadFactory`, solc 0.8.26, viaIR. It was deployed at block 53331374 by `0x4e45AfD0…0eC7`.
- The source is not on GitHub. Licences of the 65 source files:
  - All 24 of Clanker's own files (`src/`) are MIT.
  - The libraries are 37 MIT files, three Uniswap v4-core files under BUSL-1.1 (`CurrencyReserves`, `NonzeroDeltaCount`, `Lock`), and one UNLICENSED v4-core test util (`LiquidityAmounts`).
- `TaxLaunchToken` is a plain ERC-20: no transfer tax, no blocklist. Swap taxes live in the hook.
- If dividends are on, every transfer calls `TaxDividend.setShare(holder, balance)`. Tokens held by a privacy wrapper therefore earn dividends to the wrapper's address, not to the people who wrapped them.
- Quote tokens (pairs) are registered by the factory owner (`registerQuote`, `quoteConfig`).
  - Base list: ETH, USDC, 17 crypto tokens and 438 stock tokens (the `…c` symbols at `0xB200…` addresses).
  - The list is in [data/v5-base-quote-tokens.json](data/v5-base-quote-tokens.json), taken from Clanker's docs (updated 2026-11-28).
  - All 457 entries were checked on chain on 2026-12-01: each is registered, and its symbol and decimals match.

## privacycash.fun (not the Privacy Cash protocol at privacycash.org)
- What it is:
  - A Solana memecoin launchpad and wallet, about one week old.
  - Its privacy layer is Helius Privacy Rings (Groth16, UTXO notes, an attested prover).
  - Its own code has no licence and no audit.
- What is hidden:
  - Transfers hide the token and the amount.
  - Sender and receiver, launches, trades, and shielding and unshielding all stay public.
- Fees: the creator picks a 2, 3 or 4% tier, and the platform takes 56% of curve fees.
- Not portable to Base.

## Inco (confidential ERC-20 on Base)
- **Status:**
  - Live on Base mainnet since 2026-06-16.
  - The technology is TEE: 2-of-3 Intel TDX signers decrypt. It is not FHE.
  - The TEE operators can see every balance.
- **Contracts** (checked on chain 2026-12-01):

  | Role | Address |
  | --- | --- |
  | Executor | `0x4b9911b0191B0b6a6eA8F2Ed562e20Cff5AC8624` |
  | cToken WrapperFactory | `0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8` |
  | CommonVault | `0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55` |
  | cUSDC | `0xFf49729d315d923739A6c3dD72fDdf1F97a58647` |

  - The fee is 1e12 wei (0.000001 ETH) per encrypted input.
- **Control:**
  - The core contracts are owned by Safe `0x9eb3…0d1B` (4-of-6). It can upgrade them with no timelock, pause all decryption, and blocklist addresses.
  - The factory, cToken beacon and vault sit behind a 1-day timelock.
- **Token model:**
  - `IncoERC7984`, which is ERC-7984 with `euint256` handles.
  - `createWrapper(anyERC20)` is permissionless.
  - Every wrapped token sits in one shared CommonVault.
- **What is hidden:**
  - Hidden: balances and transfer amounts.
  - Public: sender, receiver, wrap and unwrap amounts, and total supply.
- **Gas:** about 0.5M per confidential transfer and about 0.4M per wrap.
- **Limits:**
  - A cToken cannot be a Uniswap v4 pool currency.
  - Unwrapping needs Inco's signers online and not paused.
- **Licences:**
  - `@inco/ctoken` SDK: MIT.
  - `@inco/lightning` contracts: BUSL-1.1.
  - Wrapper and factory: no licence.
  - The source repos are private.
- **Usage:** about 82 USDC in the vault. Trail of Bits audit claimed, report not published.

## Other options on Base mainnet
- **Zama fhEVM / OpenZeppelin ERC-7984:** not on Base (Ethereum and Sepolia only).
- **Fhenix CoFHE:** Base Sepolia only.
- **0xbow Privacy Pools v2:** live on Base, but as a shielded pool for assets 0xbow enables (ETH and yield-bearing stablecoin shares). Bootr tokens would need 0xbow to add them.
