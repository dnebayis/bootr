/**
 * After the two deploy scripts and the owner's steps ran against the local fork (scripts/local-fork/run.sh at the
 * repository root): reads what was deployed from the scripts' own broadcast records, reads it back from the chain,
 * and writes `deployment.json`, the one file every later step of the rehearsal takes its addresses from.
 *
 *   LOCAL_FORK_RPC_URL=http://127.0.0.1:18545 LOCAL_FORK_DIR=<dir> tsx scripts/local-fork/deployment.ts
 *
 * The broadcast records are the ones forge wrote for chain 8453 under each package's `broadcast/` directory. Both
 * directories are git-ignored, and the records name the local node's test account as the sender.
 */
import { join } from 'node:path';
import { parseAbi, type Address, type Hex } from 'viem';
import { abis, check, checks, clients, failures, read, readJson, ROOT, same, stateDir, who, writeJson, type Deployment } from './lib.js';

interface Broadcast {
  transactions: { hash: Hex; contractName: string | null; contractAddress: Address | null; transactionType: string }[];
  receipts: { blockNumber: Hex; gasUsed: Hex; status: Hex; from: Address }[];
  returns: Record<string, { internal_type: string; value: string }>;
}

const FACTORY_RUN = 'packages/launch-factory/broadcast/DeployLaunchFactory.s.sol/8453/run-latest.json';
const LAUNCHER_RUN = 'packages/contracts/broadcast/DeployCoinLauncher.s.sol/8453/run-latest.json';

const ADMIN: Address = '0x2C97C20FAD740cCf60d4Eeb54260F3BFE899D9b3';
const TREASURY: Address = '0x55e66C7F30Ac6d5C0C757fDdaF56D66506439d82';
const AGENT_LAUNCHER: Address = '0xA70D4fCbcD7979609E0e66E7b581bE2711A8FE69';
const WRAPPER_FACTORY: Address = '0x6f9a0ECD77C3Dade8Dc14a507cAbABFD746575f8';
const PRIVACY_VAULT: Address = '0x35A38eFec618cD1924CBf4FB84bE187323Fa7E55';
const SOURCE_FACTORY: Address = '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0';

const ownable = parseAbi(['function owner() view returns (address)', 'function pendingOwner() view returns (address)', 'function paused() view returns (bool)', 'function launchFeeWei() view returns (uint256)']);

async function main() {
  const c = clients();
  const forkBlock = Number((process.env.LOCAL_FORK_BLOCK ?? '').trim());
  if (!Number.isInteger(forkBlock) || forkBlock <= 0) throw new Error('LOCAL_FORK_BLOCK is not set to the block the fork started from');
  const deployer = who('deployer').address;

  const suite = readJson<Broadcast>(join(ROOT, FACTORY_RUN));
  const launcherRun = readJson<Broadcast>(join(ROOT, LAUNCHER_RUN));
  // `DeployLaunchFactory.Deployment`, in the order of its fields
  const fields = (suite.returns['0']?.value ?? '').replace(/^\(|\)$/g, '').split(',').map((x) => x.trim());
  const [hook, , feeEscrow, tokenDeployer, dividendClaimHelper, dividendImplementation, dividendDeployer, factory, launchValidation, announcementRegistry, launchBuyAdapter, quotesRegistered] = fields as [Address, Hex, Address, Address, Address, Address, Address, Address, Address, Address, Address, string];
  const coinLauncher = launcherRun.transactions.find((t) => t.contractName === 'BootrCoinLauncher')?.contractAddress;
  if (!factory || !coinLauncher) throw new Error('the broadcast records do not name the factory and the launcher: did both deploy scripts run with --broadcast?');

  const gasOf = (run: Broadcast) => run.receipts.reduce((n, r) => n + BigInt(r.gasUsed), 0n);
  const allOk = (run: Broadcast) => run.receipts.length === run.transactions.length && run.receipts.every((r) => BigInt(r.status) === 1n && same(r.from, deployer));
  const deployBlock = Number(BigInt(suite.receipts[0]!.blockNumber));
  const coinLauncherBlock = Number(BigInt(launcherRun.receipts[0]!.blockNumber));

  check('deploy: DeployLaunchFactory broadcast to the local fork', allOk(suite) && deployBlock > forkBlock,`${suite.transactions.length} transactions from test account 0, ${gasOf(suite)} gas, largest ${suite.receipts.reduce((m, r) => (BigInt(r.gasUsed) > m ? BigInt(r.gasUsed) : m), 0n)}, blocks ${deployBlock} to ${Number(BigInt(suite.receipts.at(-1)!.blockNumber))}; ${quotesRegistered} pairs registered`);
  check('deploy: DeployCoinLauncher broadcast to the local fork', allOk(launcherRun), `${launcherRun.transactions.length} transactions, ${gasOf(launcherRun)} gas, launcher ${coinLauncher} at block ${coinLauncherBlock}`);

  // read back, as the scripts tell the owner to
  const [factoryOwner, factoryPending, open, onChainHook, onChainDeployer, policy, updater, exclusions, pairs] = await Promise.all([
    read<Address>(c, { address: factory, abi: abis.factory, functionName: 'owner' }),
    read<Address>(c, { address: factory, abi: abis.factory, functionName: 'pendingOwner' }),
    read<boolean>(c, { address: factory, abi: abis.factory, functionName: 'launchCreationEnabled' }),
    read<Address>(c, { address: factory, abi: abis.factory, functionName: 'hook' }),
    read<Address>(c, { address: factory, abi: abis.factory, functionName: 'tokenDeployer' }),
    read<{ protocolFeeConfiguration: { protocolFeeRecipient: Address } }>(c, { address: factory, abi: abis.factory, functionName: 'taxPolicy' }),
    read<Address>(c, { address: factory, abi: abis.factory, functionName: 'priceUpdater' }),
    read<readonly Address[]>(c, { address: factory, abi: abis.factory, functionName: 'defaultDividendExclusions' }),
    Promise.all([
      read<readonly [boolean, number, number]>(c, { address: factory, abi: abis.factory, functionName: 'quoteConfig', args: ['0x0000000000000000000000000000000000000000'] }),
      read<readonly [boolean, number, number]>(c, { address: SOURCE_FACTORY, abi: abis.factory, functionName: 'quoteConfig', args: ['0x0000000000000000000000000000000000000000'] }),
    ]),
  ]);
  const onChainEscrow = await read<Address>(c, { address: onChainHook, abi: abis.hook, functionName: 'feeEscrow' });
  check(
    'owner steps on the factory: acceptOwnership, setLaunchCreationEnabled(true)',
    same(factoryOwner, ADMIN) && /^0x0+$/.test(factoryPending) && open && same(onChainHook, hook) && same(onChainEscrow, feeEscrow) && same(onChainDeployer, tokenDeployer) && same(policy.protocolFeeConfiguration.protocolFeeRecipient, TREASURY) && same(updater, ADMIN) && exclusions.some((x) => same(x, PRIVACY_VAULT)) && pairs[0][0] && pairs[0][2] === pairs[1][2],
    `owner ${factoryOwner} (the admin wallet, impersonated on the local node), launches open, protocol share to ${TREASURY}, ETH start tick ${pairs[0][2]} as on the source factory`,
  );
  const [launcherOwner, launcherPending, paused, launchFeeWei, liveFee, launcherFactory, launcherWrapperFactory, defaults] = await Promise.all([
    read<Address>(c, { address: coinLauncher, abi: ownable, functionName: 'owner' }),
    read<Address>(c, { address: coinLauncher, abi: ownable, functionName: 'pendingOwner' }),
    read<boolean>(c, { address: coinLauncher, abi: ownable, functionName: 'paused' }),
    read<bigint>(c, { address: coinLauncher, abi: ownable, functionName: 'launchFeeWei' }),
    read<bigint>(c, { address: AGENT_LAUNCHER, abi: ownable, functionName: 'launchFeeWei' }),
    read<Address>(c, { address: coinLauncher, abi: abis.launcher, functionName: 'factory' }),
    read<Address>(c, { address: coinLauncher, abi: abis.launcher, functionName: 'wrapperFactory' }),
    read<readonly [number, Address, number, number, number]>(c, { address: coinLauncher, abi: abis.launcher, functionName: 'coinDefaults' }),
  ]);
  check(
    'owner steps on the launcher: acceptOwnership, unpause',
    same(launcherOwner, ADMIN) && /^0x0+$/.test(launcherPending) && !paused && launchFeeWei === liveFee && same(launcherFactory, factory) && same(launcherWrapperFactory, WRAPPER_FACTORY) && Number(defaults[0]) === 3000 && same(defaults[1], TREASURY),
    `owner ${launcherOwner}, not paused, platform share ${defaults[0]} bps to ${defaults[1]}, tax ${defaults[2]} to ${defaults[3]}, launch fee ${launchFeeWei} wei as on the live agent launcher`,
  );

  const deployment: Deployment = {
    chainId: await c.pub.getChainId(),
    rpcUrl: c.url,
    forkBlock,
    deployBlock,
    deployer,
    admin: ADMIN,
    treasury: TREASURY,
    factory,
    hook,
    feeEscrow,
    tokenDeployer,
    dividendClaimHelper,
    dividendImplementation,
    dividendDeployer,
    launchValidation,
    announcementRegistry,
    launchBuyAdapter,
    coinLauncher,
    coinLauncherBlock,
    wrapperFactory: WRAPPER_FACTORY,
    privacyVault: PRIVACY_VAULT,
    sourceFactory: SOURCE_FACTORY,
    gas: { factorySuite: gasOf(suite).toString(), coinLauncher: gasOf(launcherRun).toString() },
  };
  writeJson(join(stateDir(), 'deployment.json'), deployment);
  writeJson(join(stateDir(), 'deploy-checks.json'), checks());
  console.log(`${checks().length} checks, ${failures()} failed`);
  if (failures() > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`recording the deployment stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
