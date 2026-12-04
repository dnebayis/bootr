# Local rehearsal: coins without an agent, end to end

One command stands the whole path up on a fork of Base that lives on this machine, runs it, and checks every step:
the launch factory suite and the coin launcher deployed by their own scripts, coins launched and traded, the privacy
flow, the start-tick mirror, and the indexer reading all of it. Design:
[`docs/design/private-launches.md`](../../docs/design/private-launches.md).

```sh
scripts/local-fork/run.sh           # everything, then stop everything; exit 0 only if every check passed
scripts/local-fork/run.sh --keep    # the same, and leave the chain and the indexer running for a browser session
scripts/local-fork/run.sh handover  # print the hand-over values of the last run again
scripts/local-fork/run.sh stop      # stop what --keep left running
```

A run takes two to eight minutes when the fork block's state is already on this machine, and about fifteen otherwise
(measured on `https://mainnet.base.org`): the factory's deploy script reads about 460 token accounts through the fork
from a public endpoint, and `base-anvil` keeps what it read on disk per fork block. The fork block is the latest block rounded down to 30,000
(100 minutes), so a second run within that window is a fast one.

## What it needs

- Base's build of Foundry in `~/.foundry/bin` (`base-anvil`, `base-forge`, `base-cast`; `foundryup --network base`).
  The stock tokens are chain-native tokens that stock `anvil` and `forge` cannot run.
- `pnpm install`, `pnpm --filter @bootr/agent-core build`, and the two contract packages set up
  (`pnpm --filter @bootr/launch-factory setup`, `pnpm --filter @bootr/contracts setup`). forge builds them when the
  deploy scripts run.
- Ports 18545 (the chain) and 42169 to 42171 (indexers) free on 127.0.0.1.

| Variable | Default | What it is |
| --- | --- | --- |
| `LOCAL_FORK_UPSTREAM_RPC_URL` | `https://mainnet.base.org` | The Base endpoint the fork reads state from. The only thing here that leaves the machine. When it limits requests the run waits and tries again, and says so |
| `LOCAL_FORK_BLOCK` | the latest block rounded down to 30,000 | The block to fork |
| `LOCAL_FORK_PORT` | `18545` | The chain's port |
| `LOCAL_FORK_INDEXER_PORT` | `42169` | The indexer's port; the two after it are used during the check |
| `LOCAL_FORK_FOUNDRY_BIN` | `~/.foundry/bin` | Where the three tools are |

## What is local, and how that is held

- The chain binds to 127.0.0.1 and every program sends to `http://127.0.0.1:<port>` only: `run.sh`, the three
  supervisor programs, the indexer's config for this run and the check each refuse any other url.
- No key of a real wallet is read or needed. The transactions of the scenario are signed by the ten accounts of the
  test mnemonic every local node ships with. The admin wallet (owner of the factory and the launcher), the treasury
  and one holder of each paired asset are impersonated on the local node (`--unlocked`, `anvil_impersonateAccount`),
  which takes no key.
- Every tool starts with an emptied environment and from a directory outside the repository. forge and Ponder each
  load an env file from where they are started (`.env`, `.env.local`); started there they find none.
- The indexer writes to a PGlite directory in the system's temp folder, new for every run. Its config for this run
  (`apps/indexer/scripts/local-fork.ponder.config.ts`) is the real config with the database replaced, and it stops if
  `INDEXER_DATABASE_URL` is set.
- forge runs with `--no-storage-caching`. Without it forge files what it read from the local node under Base's chain
  id and the block number, in `~/.foundry/cache/rpc/base/`, where a fork test pinned to the same block number would
  later read the fork's state as Base's.

## The steps

1. **Chain.** `base-anvil` forks Base, chain id 8453. The chain's clock starts five minutes behind this machine's
   and is set to it after the scenario: an indexer started then reads the scenario's blocks as settled history, and
   the stack that is handed over keeps real time.
2. **Deploy.** `DeployLaunchFactory` and `DeployCoinLauncher` with the command lines of their packages' READMEs
   (`--unlocked --broadcast --slow`, sender: test account 0), then the owner's steps as the admin wallet:
   `acceptOwnership`, `setLaunchCreationEnabled(true)`, the launcher's `acceptOwnership`, `unpause`. Two things differ
   from the READMEs: forge is started outside the package with `--root`, and `--no-storage-caching` is added (both
   explained above). `deployment.json` records every address and the deploy block.
3. **Indexer.** The real indexer (`ponder dev`, PGlite) starts at the deploy block and follows the chain while the
   scenario runs.
4. **Scenario** (`apps/supervisor/scripts/local-fork/scenario.ts`). Nine coins: plain and private on ETH, private on
   USDC with a dev buy in USDC, plain on a stock token with a dev buy in the stock token, dividends with privacy, two
   launched plain that get privacy later (one by its creator, one after a stranger created the wrapper), plain on
   cbBTC, and a USDC coin with a dev buy in ETH. The stock-token coin gets privacy later too. A buy inside the anti-snipe window, then a buy and a sell on each;
   wraps; a private send; an unwrap attempt; a metadata edit and the lock; a fee slot that changes hands; a paired
   asset blocked and admitted again by the owner; payouts from the escrow to the creator, the treasury (twice), the
   dividend tracker and the dead address; coins sent straight to the vault; a holder selling everything; two swaps in one
   transaction; and one block with nine transactions in it, among them a launch with a buy of the new coin behind it
   and `enablePrivacy` with a wrap into the new wrapper behind it. Last, once the indexer has taken them, the node
   replaces its last two blocks (`anvil_reorg`): two buys that had a block each now share one, in the other order.
   Every trade's tax is checked against the hook's own rates and every slot's credit against the launcher's weights.
5. **Mirror** (`apps/supervisor/scripts/local-fork/mirror.ts`). The supervisor's start-tick job (`src/start-ticks.ts`
   with the real admin signer): the owner moves five pairs on the fork, a dry run plans four and sends nothing, a
   real run with a test key as price updater sets four back and leaves the fifth, which is over the cap, alone. The
   fork is then put back as deployed.
6. **Check** (`apps/indexer/scripts/local-fork-check.ts`). Three indexers answer: the one that followed the chain
   block by block, a second one started afterwards that reads the same history in a backfill, and a third without
   the coin launcher settings. The first two are held, through REST and GraphQL, against the scenario's record: every
   coin with its settings and split, every trade with its exact tax, every credit by kind, every payout, every
   balance, the privacy state, each wrap, the wallet route. They must also answer the same as each other. The third
   must answer every earlier route and table exactly as the first does. The two buys of the replaced blocks must
   be one trade each, with their credits, at the block and log index the chain has now.

The run ends with one line per check that did not pass, the totals, and exit 0 only when nothing failed.

## What a fork cannot show

A coin's private version computes off chain: the privacy network's signers read the chain, and they do not see a
local fork. On a fork:

- **Works on chain alone:** creating a wrapper, wrapping (shielding), and a private send of an amount the sender
  already holds a handle to (`confidentialTransfer(to, handle)`). The logs are exactly those of the live chain, so
  the indexer's reading of them is tested.
- **Needs the privacy network:** unwrapping (the call wants an attestation signed by the network's signers; without
  one it reverts `InvalidSignature()`), a private send of a new amount (the amount is encrypted for the network
  first), and reading any private balance. The run reports these as "not possible on a fork", never as passed.

## What a run leaves

`scripts/local-fork/.run/` (git-ignored): `deployment.json`, `scenario.json`, `checks.json` (every check with the
number that proves it), and the logs of the chain, the deploy scripts and the indexers. The deploy scripts' broadcast
records go to the packages' own `broadcast/` directories, which are git-ignored too.

With `--keep` the chain and the first indexer stay up and the hand-over values are printed: the RPC url, the indexer
url, the addresses, and which test account to import into a browser wallet. On Base the test accounts carry a
delegation; on the fork they are plain accounts again.
