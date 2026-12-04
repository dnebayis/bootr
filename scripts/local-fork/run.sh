#!/usr/bin/env bash
# The local rehearsal of coins without an agent, end to end, on a fork of Base that lives on this machine only.
# What it does, what it needs and what it proves: README.md beside this file.
#
#   scripts/local-fork/run.sh           run everything, stop everything, exit 0 only if every check passed
#   scripts/local-fork/run.sh --keep    the same, but leave the chain and the indexer running for a browser session
#   scripts/local-fork/run.sh stop      stop a stack that --keep left running
#   scripts/local-fork/run.sh handover  print the hand-over values of the last run again
#
# Local only. Every transaction goes to http://127.0.0.1:<port>; `require_local` refuses anything else. The one
# request that leaves this machine is the fork itself: base-anvil reads Base's state from LOCAL_FORK_UPSTREAM_RPC_URL.
# No key of a real wallet is read: the tools run with an emptied environment (`clean`), from a directory outside the
# repository, so that no .env file is loaded by them either. Real wallets are impersonated on the local node.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
RUN_DIR="$HERE/.run"

PORT="${LOCAL_FORK_PORT:-18545}"
INDEXER_PORT="${LOCAL_FORK_INDEXER_PORT:-42169}"
BACKFILL_PORT=$((INDEXER_PORT + 1))
BASELINE_PORT=$((INDEXER_PORT + 2))
RPC="http://127.0.0.1:${PORT}"
UPSTREAM="${LOCAL_FORK_UPSTREAM_RPC_URL:-https://mainnet.base.org}"
FOUNDRY_BIN="${LOCAL_FORK_FOUNDRY_BIN:-$HOME/.foundry/bin}"
ANVIL="$FOUNDRY_BIN/base-anvil"
FORGE="$FOUNDRY_BIN/base-forge"
CAST="$FOUNDRY_BIN/base-cast"

# The real wallets the deploy names (docs/design/private-launches.md, the two packages' READMEs). On the fork they are
# impersonated; nothing here holds a key for them.
ADMIN=0x2C97C20FAD740cCf60d4Eeb54260F3BFE899D9b3
TREASURY=0x55e66C7F30Ac6d5C0C757fDdaF56D66506439d82
AGENT_LAUNCHER=0xA70D4fCbcD7979609E0e66E7b581bE2711A8FE69
# Account 0 of the local node's test mnemonic: the deployer.
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266

say() { printf '\n== %s\n' "$*"; }
die() { printf 'local-fork: %s\n' "$*" >&2; exit 1; }

# Nothing may be sent anywhere but a node on this machine.
require_local() {
  [[ "$1" =~ ^http://(127\.0\.0\.1|localhost):[0-9]+$ ]] || die "refusing to use $1: only http://127.0.0.1:<port> is allowed"
}
require_local "$RPC"

# Run a tool with an emptied environment: whatever keys or endpoints this shell has exported never reach it.
clean() { env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG=C "$@"; }
lcast() { clean "$CAST" "$@" --rpc-url "$RPC"; }
rpc() { lcast rpc "$@" >/dev/null; }

# Set the chain's clock to this machine's less `$1` seconds (never backwards) and mine one block at that time.
set_clock() {
  local target chain
  target=$(($(date +%s) - $1))
  chain="$(lcast block latest --field timestamp)"
  [ "$target" -gt "$chain" ] || target=$((chain + 1))
  rpc evm_setNextBlockTimestamp "$target"
  rpc evm_mine
}

listening() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

# ------------------------------------------------------------------ the stack's processes

PIDS_FILE="$RUN_DIR/stack.pids"

remember() { printf '%s %s\n' "$1" "$2" >>"$PIDS_FILE"; }

# spawn <name> <log> [NAME=value ...] nohup <tool> <args ...>: start a tool in the background from the work directory, with
# the emptied environment, and record its pid. The subshell replaces itself with the tool (`exec`), so the pid
# recorded is the tool's own and not a shell's.
spawn() {
  local name="$1" log="$2"
  shift 2
  (cd "$WORK" && exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG=C "$@") >"$log" 2>&1 &
  remember "$!" "$name"
}

# Stop one recorded process, only if it still is what was started (a pid can be reused).
stop_one() {
  local pid="$1" what="$2" cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  case "$what:$cmd" in
    anvil:*anvil*|indexer*:*ponder*) ;;
    *) return 0 ;;
  esac
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.2; done
  kill -9 "$pid" 2>/dev/null || true
}

# Stop the recorded processes whose name matches the pattern; the others stay recorded.
stop_matching() {
  local pattern="$1" pid what kept=""
  [ -f "$PIDS_FILE" ] || return 0
  while read -r pid what; do
    if [[ "$what" =~ $pattern ]]; then stop_one "$pid" "$what"; else kept+="$pid $what"$'\n'; fi
  done <"$PIDS_FILE"
  printf '%s' "$kept" >"$PIDS_FILE"
}

# The indexers first, then the chain they read.
stop_all() {
  stop_matching '^indexer'
  stop_matching '.*'
}

# ------------------------------------------------------------------ hand-over

handover() {
  [ -f "$RUN_DIR/deployment.json" ] || die "no deployment recorded: run scripts/local-fork/run.sh --keep first"
  node -e '
    const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const s = (() => { try { return JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")); } catch { return null; } })();
    console.log("  For the web (apps/web), in its environment:");
    for (const [k, v] of [
      ["NEXT_PUBLIC_CHAIN_ID", d.chainId],
      ["NEXT_PUBLIC_RPC_URL", d.rpcUrl],
      ["BASE_RPC_URL", d.rpcUrl],
      ["NEXT_PUBLIC_INDEXER_URL", process.argv[3]],
      ["NEXT_PUBLIC_COIN_LAUNCHER_ADDRESS", d.coinLauncher],
    ]) console.log("    " + k + "=" + v);
    console.log("\n  What is deployed on the fork:");
    const out = [
      ["Coin launcher (BootrCoinLauncher)", d.coinLauncher],
      ["Launch factory", d.factory],
      ["Launch hook", d.hook],
      ["Fee escrow", d.feeEscrow],
      ["Token deployer (for the address suffix)", d.tokenDeployer],
      ["Wrapper factory", d.wrapperFactory],
      ["Privacy vault", d.privacyVault],
      ["Fork block / first block of the deploy", d.forkBlock + " / " + d.deployBlock],
    ];
    for (const [k, v] of out) console.log(("    " + k).padEnd(46) + v);
    console.log("\n  Browser wallet: import account 9 of the local test mnemonic");
    console.log("    mnemonic   test test test test test test test test test test test junk");
    console.log("    path       m/44\x27/60\x27/0\x27/0/9");
    if (s) console.log("    address    " + s.accounts.browser + "  (100 ETH, 1000 USDC, 0.02 cbBTC, 2 AAPLc, 1000 PLAIN on the fork)");
    console.log("    network    chain id 8453, RPC " + d.rpcUrl + " (add it as a custom network: the wallet must not use a public Base RPC)");
    if (s) {
      console.log("\n  Coins on the fork:");
      for (const c of s.coins) console.log("    " + c.text.symbol.padEnd(6) + c.token + "  " + c.quoteSymbol.padEnd(6) + (c.privacy ? "private version " + c.privacy.wrapper : "plain"));
    }
  ' "$RUN_DIR/deployment.json" "$RUN_DIR/scenario.json" "http://127.0.0.1:${INDEXER_PORT}"
}

case "${1:-}" in
  stop)
    stop_all
    echo "stopped"
    exit 0
    ;;
  handover)
    handover
    exit 0
    ;;
  "" | --keep) ;;
  *) die "unknown argument $1 (use --keep, stop or handover)" ;;
esac
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

# ------------------------------------------------------------------ preflight

TSX_SUPERVISOR="$ROOT/apps/supervisor/node_modules/.bin/tsx"
TSX_INDEXER="$ROOT/apps/indexer/node_modules/.bin/tsx"
PONDER="$ROOT/apps/indexer/node_modules/.bin/ponder"
for tool in "$ANVIL" "$FORGE" "$CAST"; do
  [ -x "$tool" ] || die "$tool is missing: install Base's build of Foundry (foundryup --network base)"
done
for tool in "$TSX_SUPERVISOR" "$TSX_INDEXER" "$PONDER"; do
  [ -x "$tool" ] || die "$tool is missing: run pnpm install at the repository root"
done
[ -f "$ROOT/packages/agent-core/dist/index.js" ] || die "packages/agent-core is not built: pnpm --filter @bootr/agent-core build"
[ -d "$ROOT/packages/launch-factory/lib/v4-core" ] || die "packages/launch-factory/lib is missing: pnpm --filter @bootr/launch-factory setup"
[ -d "$ROOT/packages/contracts/lib" ] || die "packages/contracts/lib is missing: pnpm --filter @bootr/contracts setup"

mkdir -p "$RUN_DIR"
if [ -s "$PIDS_FILE" ]; then
  echo "local-fork: stopping the stack an earlier run left running"
  stop_all
fi
for port in "$PORT" "$INDEXER_PORT" "$BACKFILL_PORT" "$BASELINE_PORT"; do
  listening "$port" && die "port $port is in use by something this script did not start"
done
: >"$PIDS_FILE"

# The tools start from here: a directory outside the repository, so that neither forge nor Ponder finds a .env file
# to load. It also holds the indexers' throwaway stores. The system's own temp cleaning removes it.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/bootr-local-fork.XXXXXX")"
echo "$WORK" >"$RUN_DIR/workdir"
STARTED=$(date +%s)
FAILED=0

finish() {
  local code=$?
  if [ -f "$WORK/anvil.log" ]; then
    awk '{ if ($1 == "Endpoint:") print "Endpoint:       (LOCAL_FORK_UPSTREAM_RPC_URL)"; else print }' "$WORK/anvil.log" >"$RUN_DIR/anvil.log" 2>/dev/null || true
  fi
  if [ "$KEEP" = 1 ] && [ "$code" = 0 ] && [ "$FAILED" = 0 ]; then
    stop_matching '^indexer-(backfill|baseline)$'
  else
    stop_all
  fi
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT TERM

# ------------------------------------------------------------------ 1. the chain

say "1. a local fork of Base on $RPC"
latest=""
for attempt in 1 2 3 4 5 6; do
  latest="$(clean "$CAST" block-number --rpc-url "$UPSTREAM" 2>/dev/null || true)"
  [[ "$latest" =~ ^[0-9]+$ ]] && break
  echo "the upstream endpoint did not answer (attempt $attempt of 6; a public endpoint limits requests): waiting 20 s"
  sleep 20
done
[[ "$latest" =~ ^[0-9]+$ ]] || die "the upstream endpoint never answered: set LOCAL_FORK_UPSTREAM_RPC_URL to another Base endpoint"
# A round block of the last 100 minutes: a second run inside that window forks the same block, whose state
# base-anvil kept on disk.
FORK_BLOCK="${LOCAL_FORK_BLOCK:-$((latest - latest % 30000))}"
[[ "$FORK_BLOCK" =~ ^[0-9]+$ ]] || die "LOCAL_FORK_BLOCK is not a block number"
echo "Base is at block $latest; forking block $FORK_BLOCK"

# The node's own log stays in the temp directory: it names the endpoint it forks from, whose url may carry a key.
# `finish` copies it to the run's records without that line.
# --prune-history: every block's state stays in memory. By default the node moves states older than a few hundred
# blocks to disk, and a call at such a block then fails ("missing bytecode for code hash"); an indexer that reads
# history makes exactly those calls.
spawn anvil "$WORK/anvil.log" nohup "$ANVIL" --fork-url "$UPSTREAM" --fork-block-number "$FORK_BLOCK" --chain-id 8453 --host 127.0.0.1 --port "$PORT" --retries 10 --prune-history 100000
for _ in $(seq 1 150); do
  [ "$(lcast chain-id 2>/dev/null || true)" = "8453" ] && break
  sleep 0.4
done
[ "$(lcast chain-id 2>/dev/null || true)" = "8453" ] || die "base-anvil did not come up on $RPC (see $RUN_DIR/anvil.log)"
[ "$(lcast block-number)" = "$FORK_BLOCK" ] || die "the local node is not at the fork block"

# On Base the test mnemonic's accounts carry a delegation that forwards what they receive: the deployer is made a
# plain account again (the scenario does the same for the others).
rpc anvil_setCode "$DEPLOYER" 0x
rpc anvil_setBalance "$DEPLOYER" 0x56bc75e2d63100000
# A fixed nonce, far above the one the account has on Base: what it deploys then lands at the same addresses in every
# run, so the values handed to the web stay the same from one run to the next.
DEPLOYER_NONCE=10000000
rpc anvil_setNonce "$DEPLOYER" "$(printf '0x%x' "$DEPLOYER_NONCE")"

# ------------------------------------------------------------------ 2. the deploy

say "2. deploy: the launch factory suite, then the coin launcher (as the packages' READMEs give them)"
# --no-storage-caching: forge keeps what it reads from an endpoint on disk under the chain's id and the block number.
# Read from this node that would be the fork's state filed as Base's own, where a later fork test pinned to the same
# block number would find it.
echo "the first run of a fork block reads about 460 token accounts through the fork: several minutes on a public endpoint"
deploy_factory() {
  (cd "$WORK" && clean LAUNCH_FACTORY_OWNER="$ADMIN" LAUNCH_FACTORY_PROTOCOL_FEE_RECIPIENT="$TREASURY" LAUNCH_FACTORY_PRICE_UPDATER="$ADMIN" \
    "$FORGE" script --root "$ROOT/packages/launch-factory" "$ROOT/packages/launch-factory/script/DeployLaunchFactory.s.sol" \
    --rpc-url "$RPC" --sender "$DEPLOYER" --unlocked --broadcast --slow --no-storage-caching >>"$RUN_DIR/deploy-factory.log" 2>&1)
}
# The script first runs everything locally, reading the fork; a public endpoint that limits requests, or a connection
# that drops, can make one of those reads fail. Nothing has been sent at that point (the deployer's nonce shows it), and what was read is
# kept by the node, so the script is simply run again.
: >"$RUN_DIR/deploy-factory.log"
attempt=1
until deploy_factory; do
  [ "$(lcast nonce "$DEPLOYER")" = "$DEPLOYER_NONCE" ] || die "DeployLaunchFactory failed after it had started sending (see $RUN_DIR/deploy-factory.log)"
  [ "$attempt" -lt 6 ] || die "DeployLaunchFactory failed $attempt times (see $RUN_DIR/deploy-factory.log)"
  attempt=$((attempt + 1))
  echo "the deploy script could not read the fork (the upstream endpoint limited requests or did not answer) and sent nothing: waiting 30 s, then attempt $attempt of 6"
  sleep 30
done
FACTORY="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.returns["0"].value.replace(/[()]/g,"").split(",")[7].trim())' "$ROOT/packages/launch-factory/broadcast/DeployLaunchFactory.s.sol/8453/run-latest.json")"
[[ "$FACTORY" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "the factory's address is not in the broadcast record"
echo "factory $FACTORY"

# The owner's steps, as the admin wallet: impersonated on the local node, no key.
rpc anvil_impersonateAccount "$ADMIN"
lcast send "$FACTORY" "acceptOwnership()" --from "$ADMIN" --unlocked >/dev/null
lcast send "$FACTORY" "setLaunchCreationEnabled(bool)" true --from "$ADMIN" --unlocked >/dev/null

(cd "$WORK" && clean LAUNCH_FACTORY="$FACTORY" COIN_LAUNCHER_ADMIN="$ADMIN" COIN_LAUNCHER_PLATFORM_RECIPIENT="$TREASURY" CURRENT_AGENT_LAUNCHER="$AGENT_LAUNCHER" \
  "$FORGE" script --root "$ROOT/packages/contracts" "$ROOT/packages/contracts/script/DeployCoinLauncher.s.sol" \
  --rpc-url "$RPC" --sender "$DEPLOYER" --unlocked --broadcast --slow --no-storage-caching >"$RUN_DIR/deploy-launcher.log" 2>&1) || die "DeployCoinLauncher failed (see $RUN_DIR/deploy-launcher.log)"
LAUNCHER="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.transactions.find((t)=>t.contractName==="BootrCoinLauncher").contractAddress)' "$ROOT/packages/contracts/broadcast/DeployCoinLauncher.s.sol/8453/run-latest.json")"
[[ "$LAUNCHER" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "the launcher's address is not in the broadcast record"
echo "launcher $LAUNCHER"
lcast send "$LAUNCHER" "acceptOwnership()" --from "$ADMIN" --unlocked >/dev/null
lcast send "$LAUNCHER" "unpause()" --from "$ADMIN" --unlocked >/dev/null
rpc anvil_stopImpersonatingAccount "$ADMIN"

step() { # step <supervisor|indexer> <script> [NAME=value ...]
  local app="$1" script="$2" tsx
  shift 2
  tsx="$TSX_SUPERVISOR"
  [ "$app" = indexer ] && tsx="$TSX_INDEXER"
  (cd "$ROOT/apps/$app" && clean LOCAL_FORK_RPC_URL="$RPC" LOCAL_FORK_DIR="$RUN_DIR" "$@" "$tsx" "$script")
}
step supervisor scripts/local-fork/deployment.ts LOCAL_FORK_BLOCK="$FORK_BLOCK" || FAILED=1
[ -f "$RUN_DIR/deployment.json" ] || die "the deployment was not recorded"
read_deployment() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]]))' "$RUN_DIR/deployment.json" "$1"; }
HOOK="$(read_deployment hook)"
ESCROW="$(read_deployment feeEscrow)"
DEPLOY_BLOCK="$(read_deployment deployBlock)"

# ------------------------------------------------------------------ the indexer, as apps/indexer runs locally

# start_indexer <name> <port> <with the coin launcher settings: 1|0>
start_indexer() {
  local name="$1" port="$2" coins="$3" store="$WORK/pglite-$1"
  local -a settings=()
  if [ "$coins" = 1 ]; then
    settings=(BOOTR_COIN_LAUNCHERS="${LAUNCHER}@${DEPLOY_BLOCK}" BOOTR_LAUNCH_HOOK_ADDRESS="$HOOK" BOOTR_LAUNCH_FEE_ESCROW_ADDRESS="$ESCROW" BOOTR_LAUNCH_FACTORY_ADDRESS="$FACTORY" BOOTR_LAUNCH_START_BLOCK="$DEPLOY_BLOCK")
  fi
  # PGlite in a throwaway directory (scripts/local-fork.ponder.config.ts refuses a Postgres url), the local node as
  # the only RPC, no request budget, and the agent launchers' sources from the same block in every instance.
  spawn "indexer-$name" "$RUN_DIR/indexer-$name.log" CHAIN_ID=8453 BASE_RPC_URL="$RPC" INDEXER_RPC_BU_PER_SEC=0 LOCAL_FORK_PGLITE_DIR="$store" BOOTR_START_BLOCK="$DEPLOY_BLOCK" ${settings[@]+"${settings[@]}"} \
    nohup "$PONDER" --root "$ROOT/apps/indexer" --config scripts/local-fork.ponder.config.ts dev --hostname 127.0.0.1 --port "$port" --disable-ui
  for _ in $(seq 1 300); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:${port}/health" 2>/dev/null || true)" = "200" ] && return 0
    sleep 0.4
  done
  die "the indexer \"$name\" did not come up on port $port (see $RUN_DIR/indexer-$name.log)"
}

# The chain's clock. A fork starts at the time of the block it forked, up to 100 minutes ago. From here it runs five
# minutes behind this machine's clock, and after the scenario it is set to it: the indexer's periodic refresh then
# treats the scenario's blocks as the chain's tip in every instance, an indexer started after the scenario reads its
# blocks as settled history (older than Ponder's three-minute reorg window), and the stack that is handed over keeps
# real time.
set_clock 300

say "3. the indexer, following the chain from the deploy block (http://127.0.0.1:${INDEXER_PORT})"
start_indexer live "$INDEXER_PORT" 1

# ------------------------------------------------------------------ 4. the scenario, 5. the mirror

say "4. the scenario: launches, trades, privacy, edits, payouts"
step supervisor scripts/local-fork/scenario.ts LOCAL_FORK_INDEXER_URL="http://127.0.0.1:${INDEXER_PORT}" || FAILED=1
[ -f "$RUN_DIR/scenario.json" ] || die "the scenario did not finish (see above)"

say "5. the start-tick mirror: the supervisor's job, dry run and real run"
step supervisor scripts/local-fork/mirror.ts || FAILED=1

# The chain's clock to this machine's: the scenario's blocks are now more than three minutes old on the chain.
set_clock 0

# ------------------------------------------------------------------ 6. the indexer's answers

say "6. the indexer against the chain's record"
start_indexer backfill "$BACKFILL_PORT" 1
start_indexer baseline "$BASELINE_PORT" 0
step indexer scripts/local-fork-check.ts LOCAL_FORK_LABEL=live INDEXER_URL="http://127.0.0.1:${INDEXER_PORT}" INDEXER_OTHER_URL="http://127.0.0.1:${BACKFILL_PORT}" INDEXER_BASELINE_URL="http://127.0.0.1:${BASELINE_PORT}" || FAILED=1
step indexer scripts/local-fork-check.ts LOCAL_FORK_LABEL=backfill INDEXER_URL="http://127.0.0.1:${BACKFILL_PORT}" || FAILED=1
for name in live backfill baseline; do
  if grep -E ' (ERROR|FATAL) ' "$RUN_DIR/indexer-$name.log" >/dev/null 2>&1; then
    echo "FAIL  the indexer \"$name\" logged an error (see $RUN_DIR/indexer-$name.log)"
    FAILED=1
  fi
done

# ------------------------------------------------------------------ the result

say "result"
node -e '
  const fs = require("fs");
  const dir = process.argv[1];
  const all = ["deploy-checks", "scenario-checks", "mirror-checks", "indexer-checks-live", "indexer-checks-backfill"].flatMap((f) => { try { return JSON.parse(fs.readFileSync(dir + "/" + f + ".json", "utf8")); } catch { return [{ item: f, outcome: "failed", proof: "this step wrote no record" }]; } });
  fs.writeFileSync(dir + "/checks.json", JSON.stringify(all, null, 2) + "\n");
  const count = (o) => all.filter((c) => c.outcome === o).length;
  for (const c of all.filter((c) => c.outcome !== "passed")) console.log((c.outcome === "failed" ? "FAIL  " : "n/a   ") + c.item + ": " + c.proof);
  console.log(all.length + " checks: " + count("passed") + " passed, " + count("failed") + " failed, " + count("not possible on a fork") + " not possible on a fork (every line: " + dir + "/checks.json)");
  process.exit(count("failed") > 0 ? 1 : 0);
' "$RUN_DIR" || FAILED=1
echo "the run took $(($(date +%s) - STARTED)) s"

if [ "$FAILED" != 0 ]; then
  echo "local-fork: FAILED"
  exit 1
fi
if [ "$KEEP" = 1 ]; then
  say "left running for a browser session (stop it with: scripts/local-fork/run.sh stop)"
  handover
else
  echo "local-fork: every check passed; the chain and the indexers are stopped"
fi
