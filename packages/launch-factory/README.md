# @bootr/launch-factory

Bootr's own copy of the v5 launch suite: the factory that creates a coin and its Uniswap v4 pool, the swap hook
that takes the tax, the fee escrow, the dividend contracts and the launch-buy adapter.

The Solidity sources are the ones verified on Sourcify for the suite that is live on Base mainnet. They are kept
exactly as fetched, with one line changed. `sources.manifest.json` records where every file came from and its
sha256, so "unchanged" can be checked by anyone.

Design: [docs/design/private-launches.md](../../docs/design/private-launches.md), section 2 and step 1 of section 8.
Nothing in this package is deployed.

## The one change

`src/tax/TaxRWAERC20LaunchpadFactory.sol`, line 21:

```diff
-    uint16 public constant TOKEN_ADDRESS_SUFFIX = 0xcccc;
+    uint16 public constant TOKEN_ADDRESS_SUFFIX = 0xbbbb;
```

Every coin launched through this factory has an address ending in `bbbb`. A launch whose address ends in
anything else, `cccc` included, is rejected.

## What is in here

| Path | What it is |
| --- | --- |
| `src/` | The suite's own 31 files, MIT, committed as fetched apart from the line above. Do not reformat or edit them: any change breaks the manifest check and the bytecode proof. |
| `lib/` | 45 third-party files (Uniswap v4-core, OpenZeppelin) and forge-std. Not committed: fetched by `setup`. |
| `sources.manifest.json` | For each deployed contract: address, how it was found, Sourcify match, deployment transaction, compiler settings. For each of the 76 files: sha256, size, licence. For the changed file: both hashes and the line. |
| `scripts/fetch-sources.mjs` | Fetches `lib/` from Sourcify and checks every file against the manifest. |
| `scripts/verify-bytecode.mjs` | Proves the build reproduces the code deployed on Base, and that the change touches nothing else. |
| `script/DeployLaunchFactory.s.sol` | Deploys and wires the whole suite and registers the pairs. Simulated only. |
| `test/fork/LaunchFactoryFork.t.sol` | Runs the deploy path on a Base mainnet fork, then launches, buys and sells. |
| `test/fork/StartTicksFork.t.sol` | The pair start ticks on a Base mainnet fork: who may move them, the revision guard, the shape of a batch, and where a coin opens after a move. What the supervisor's start-tick mirror relies on. |
| `foundry.toml` | The compiler settings recorded on Sourcify. Changing them changes the bytecode or its metadata hash. |

## Commands

Needs Node 22 or newer and Foundry (`forge` 1.5 was used). Run from this directory.

```sh
# 1. Fetch lib/ (45 files from Sourcify, verified against the manifest) and forge-std
pnpm run setup

# 2. Check the committed src/ against Sourcify again: every file equal, apart from the one recorded line
node scripts/fetch-sources.mjs --check
#    The same check against the manifest only, without the network
node scripts/fetch-sources.mjs --offline

# 3. Build
forge build

# 4. Prove the bytecode (three builds in a temporary directory, about half a minute)
node scripts/verify-bytecode.mjs

# 5. Fork tests (the first run in a 100-minute window fetches about 460 token accounts and takes a few minutes)
forge test                                                  # both suites, 17 tests
forge test --match-path test/fork/LaunchFactoryFork.t.sol   # 11 tests
forge test --match-path test/fork/StartTicksFork.t.sol      # 6 tests
#    The same under Base's build of forge, which runs the stock tokens (see "Stock tokens" below)
base-forge test
```

`verify-bytecode.mjs` and the fork tests read `BASE_RPC_URL` and fall back to a public Base endpoint. The fork
tests pin a recent round block so their tests share one fetched state; `LAUNCH_FACTORY_FORK_BLOCK` pins another.
A public endpoint may answer the first run of a window with HTTP 429: run it again (what was fetched is kept on
disk) or set `BASE_RPC_URL` to another endpoint.

## What the bytecode proof shows

`verify-bytecode.mjs` makes two temporary copies of the sources, builds them with this package's `foundry.toml`
and exits non-zero on any difference it cannot explain.

1. **Sources as fetched** (the changed line restored, never committed), against Base. For each of the eleven
   live contracts the runtime code equals `eth_getCode` byte for byte, metadata hash included. Only immutable
   values and the address of the linked library are masked, and each must hold one consistent value. The
   creation code equals the input of each deployment transaction.
2. **Sources as committed**, against the first build. Every artifact is identical except the factory, which
   differs at the suffix constant (once in its getter, once in the address check) and at its metadata hash.

Two details:

- The live launch-buy adapter was deployed later than the rest with a slightly different remapping list.
  Remappings are part of the metadata hash, so the proof builds that one contract with the `adapter` profile.
  The adapter this package deploys comes from the default profile: the same code with another metadata hash.
- An older launch-buy adapter that is no longer wired to the hook was built from an earlier revision of
  `src/SwapXLaunchBuyAdapter.sol` (one keyword differs). The manifest records it as superseded; it is not built.

## Deploying

`script/DeployLaunchFactory.s.sol` has been simulated and rehearsed, never broadcast to Base. Its header describes
the order and the settings. In short:

- Parameters: `LAUNCH_FACTORY_OWNER`, `LAUNCH_FACTORY_PROTOCOL_FEE_RECIPIENT`, `LAUNCH_FACTORY_PRICE_UPDATER`,
  and the deployer as `--sender`.
- Everything else is a constant in the script: the source suite's live settings, read on chain at the block
  named there. The fork test fails if they have changed since.
- One setting is added to the source's: the default dividend exclusions also name the vault that holds every
  coin wrapped into its private version (`PRIVACY_VAULT`, design note section 3.6), so wrapped coins earn no
  dividends and the other holders get that share. The factory copies the list into each coin when the coin is
  launched.
- Pairs are registered at the start ticks the source factory has at the time the script runs. Afterwards the
  supervisor's start-tick mirror keeps them in step (`apps/supervisor/src/start-ticks.ts`).
- The script ends with the factory handed to the owner but not accepted, and with launches disabled. The owner
  calls `acceptOwnership()` and then `setLaunchCreationEnabled(true)`.
- It prepares 31 transactions (30 without a price updater): the linked library and the hook through the CREATE2
  deployer, eight more contracts, three bindings, the announcement registry and the launch-buy adapter set on
  the factory, six dividend exclusions, the price updater, eight batches of pairs, and the ownership handover.

### The owner's decisions of 2026-12-02

- Owner: the admin wallet `0x2C97C20FAD740cCf60d4Eeb54260F3BFE899D9b3`, the owner of the live agent launcher.
- Protocol fee recipient: the platform treasury `0x55e66C7F30Ac6d5C0C757fDdaF56D66506439d82`, that launcher's
  `agentDefaults().platformRecipient`. Both were read on chain on 2026-12-02.
- Price updater: the admin wallet as well. The zero address is accepted and the owner may always move start
  ticks, so the role adds nothing today. It is set so that the start-tick mirror, which signs with the admin
  wallet, keeps working unchanged if the factory's ownership later moves to another wallet.

### Simulate, then broadcast

Use `base-forge`, Base's build of forge (`~/.foundry/bin/base-forge`): it runs the stock tokens, so it simulates
every transaction, the eight pair batches included, and its gas estimates for them are real. Run from this
directory. The first run of a block fetches about 460 token accounts and takes three to five minutes on a public
endpoint.

```sh
export BASE_RPC_URL=https://mainnet.base.org     # or an endpoint of your own
export LAUNCH_FACTORY_OWNER=0x2C97C20FAD740cCf60d4Eeb54260F3BFE899D9b3
export LAUNCH_FACTORY_PROTOCOL_FEE_RECIPIENT=0x55e66C7F30Ac6d5C0C757fDdaF56D66506439d82
export LAUNCH_FACTORY_PRICE_UPDATER=0x2C97C20FAD740cCf60d4Eeb54260F3BFE899D9b3

# 1. Simulate: nothing is signed or sent. <deployer> is the address of the deployer key.
base-forge script script/DeployLaunchFactory.s.sol --rpc-url "$BASE_RPC_URL" --sender <deployer>

# 2. Broadcast: the same command with the deployer key, one transaction at a time.
base-forge script script/DeployLaunchFactory.s.sol --rpc-url "$BASE_RPC_URL" --sender <deployer> \
  --private-key <deployer key> --broadcast --slow

# 3. The owner (admin wallet), after reading the deployment back:
cast send <factory> "acceptOwnership()" --rpc-url "$BASE_RPC_URL" --private-key <admin>
cast send <factory> "setLaunchCreationEnabled(bool)" true --rpc-url "$BASE_RPC_URL" --private-key <admin>
```

`--slow` sends each transaction only after the one before it is confirmed. The transactions build on each other
(the hook before the factory, the factory before its pairs), and in the rehearsal a local node that was sent all
of them at once left the later ones waiting in its pool.

What the simulation against Base showed on 2026-12-02 (around block 65,244,000, `base-forge` 1.6.0-v1.1.0), and what a
rehearsal on a local fork (`base-anvil --fork-url`, the deployer impersonated, no key) then used:

| | Simulation | Rehearsal on a local fork |
| --- | --- | --- |
| Transactions | 31 | 31, all successful |
| Total gas | 70,750,897 (the limits forge would set, with its 30% margin) | 51,863,500 used |
| Largest transaction | the factory's creation, limit 11,150,668 | 8,577,437 used |
| One batch of 64 pairs | limit 4.85M to 5.14M | 3.52M used |
| Stock-token `decimals()` answered locally | 0 of 443: the tokens answered themselves | |

Base's block gas limit was 40,000,000 (a 200 ms block), so every transaction fits a block with room to spare. The
factory's creation code is 41,760 bytes (the limit is 49,152). forge estimated 0.00078 ETH at 0.011 gwei for the
whole script, without the L1 data fee, which it does not estimate; the deployer should hold a few times that.

### Stock tokens

443 of the 457 pairs (the 438 stock tokens and five others) are Base-native tokens. Their code is the single
byte `0xef` and the chain itself answers calls to them. `base-forge` and `base-anvil` run them; stock `forge`
cannot. With stock `forge`:

- Registering a pair calls the token's `decimals()`. In the local run the script answers that call for native
  tokens with the value the source factory stored for the same token. The prepared transactions are unchanged.
- forge's second simulation pass replays the prepared transactions without that answer and fails on the pair
  batches (`OpcodeNotFound`, "Simulated execution failed"). `--skip-simulation` skips that pass, and gas for
  those batches is then estimated from the local run and is not reliable for a real broadcast.
- The fork tests launch a coin against a stock token (a launch never calls the paired token) but cannot buy or
  sell it. Under `base-forge` the same test also buys, sells and pays out in the stock token.

Switching between `forge` and `base-forge` in one directory can leave the build cache out of step with the
artifacts (`forge script` then stops with "No contract bytecode"): run `base-forge build --force` once.

## Licences

- `src/`: all 31 files are MIT, as published by their authors.
- `lib/v4-core/lib/openzeppelin-contracts/` (13 files): MIT.
- `lib/v4-core/` (32 files): 27 are MIT. Four libraries are BUSL-1.1 (`CurrencyReserves`, `Lock`,
  `NonzeroDeltaCount`, `Position`) and one test helper, `LiquidityAmounts`, is marked UNLICENSED.

The non-MIT files are the reason `lib/` is not committed: this repository does not redistribute them. They are
fetched from the public Sourcify record at setup, and the manifest lists the licence of each file. Whether
compiling the BUSL-1.1 libraries into a deployed contract is within Uniswap's licence terms is a question for
the owner; every Uniswap v4 hook that uses these libraries is in the same position.
