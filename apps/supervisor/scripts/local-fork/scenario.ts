/**
 * The scenario of the local rehearsal (scripts/local-fork/README.md at the repository root): coins without an agent
 * launched, traded, wrapped, edited and paid out on a local fork of Base, each step checked against the chain itself,
 * and all of it written down (`scenario.json`) so that the indexer's answers can be held against it afterwards.
 *
 *   LOCAL_FORK_RPC_URL=http://127.0.0.1:18545 LOCAL_FORK_DIR=<dir> tsx scripts/local-fork/scenario.ts
 *
 * Signed by the local node's test accounts only. The admin wallet, the treasury and a holder of each paired asset are
 * impersonated where the scenario needs them, on the local node, which takes no key for that.
 */
import { join } from 'node:path';
import { erc20Abi, formatEther, formatUnits, parseAbi, parseEther, type Account, type Address, type Hex, type TransactionReceipt } from 'viem';
import { baseSettings, checkSwaps, launchCoin, prepareLaunch, swap, swapCall, type Coin, type Leg, type Trade } from './coins.js';
import {
  abis,
  advance,
  CBBTC,
  chainTime,
  check,
  checks,
  clients,
  DEAD,
  deployment,
  eventsOf,
  failures,
  impersonating,
  isLocalUrl,
  lower,
  mineUntil,
  NATIVE,
  notPossible,
  POOL_MANAGER,
  read,
  revertOf,
  ROLES,
  same,
  send,
  stateDir,
  STOCK,
  submit,
  testAccount,
  USDC,
  who,
  writeJson,
  type Call,
  type Clients,
} from './lib.js';

/** The wrapper of a coin with privacy: the functions and errors the scenario meets (the verified ABI of the live implementation). */
const wrapperAbi = parseAbi([
  'struct DecryptionAttestation { bytes32 handle; bytes32 value; }',
  'function underlying() view returns (address)',
  'function commonVault() view returns (address)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
  'function unwrap(address to, uint256 amount, uint256 periodCounter, uint256 transferCounter, DecryptionAttestation decryption, bytes[] signatures)',
  'function confidentialTransfer(address to, bytes32 amount) returns (bytes32)',
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function periodOfIncreasingBalanceCounter(address account) view returns (uint256)',
  'function lastIncomingTransferCounter(address account, uint256 periodCounter) view returns (uint256)',
  'function inferredTotalSupply() view returns (uint256)',
  'event ConfidentialTransfer(address indexed from, address indexed to, bytes32 indexed amount)',
  'event Unwrapped(address indexed from, address indexed to, uint256 amount)',
  'error BalanceMayHaveDecreased()',
  'error ERC7984AccountUninitialized(address holder)',
  'error ERC7984InsufficientFeePayment(uint256 required, uint256 provided)',
  'error ERC7984InvalidDecryptionAttestation()',
  'error ERC7984InvalidReceiver(address receiver)',
  'error ERC7984InvalidSender(address sender)',
  'error ERC7984TokenUnauthorizedUseOfEncryptedAmount(bytes32 amount)',
  'error ERC7984UnauthorizedCaller(address caller)',
  'error ERC7984UnauthorizedSpender(address holder, address spender)',
  'error ERC7984UnauthorizedUseOfEncryptedAmount(bytes32 amount, address user)',
  'error HandleMismatch()',
  'error InvalidSignature()',
  'error NoCheckpoint()',
  'error UnexpectedDecryptedValue()',
  'error ZeroAmount()',
]);
const wrapperFactoryAbi = parseAbi(['function createWrapper(address erc20) returns (address)', 'function getWrapper(address erc20) view returns (address)']);

/** Holders a paired asset is taken from on the fork: the first that has enough is impersonated. */
const FUNDING: Record<string, { token: Address; holders: Address[] }> = {
  USDC: { token: USDC, holders: ['0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb', '0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB'] },
  cbBTC: { token: CBBTC, holders: ['0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb', '0xBdb9300b7CDE636d9cD4AFF00f6F009fFBBc8EE6'] },
  // A Base-native token has no storage to write and no minter here: the Uniswap v4 PoolManager is its largest holder.
  stock: { token: STOCK, holders: [POOL_MANAGER] },
};

interface Activity {
  coin: Address;
  kind: 'wrap' | 'unwrap' | 'transfer';
  account: Address;
  counterparty: Address;
  amount: bigint | null;
  handle: Hex | null;
  tx: Hex;
  logIndex: number;
  /** False for a wrap made before the launcher recorded the wrapper: the indexer does not follow the wrapper yet. */
  indexed: boolean;
}

interface Privacy {
  wrapper: Address;
  vault: Address;
  atLaunch: boolean;
  /** `PrivacyEnabled.created`: false when someone else had created the wrapper before. */
  created: boolean;
  tx: Hex;
  enabledAt: bigint;
}

interface Claim {
  label: string;
  tx: Hex;
  logIndex: number;
  block: bigint;
  recipient: Address;
  asset: Address;
  destination: Address;
  amount: bigint;
}

const give = async (c: Clients, asset: keyof typeof FUNDING, to: Address, amount: bigint) => {
  const { token, holders } = FUNDING[asset]!;
  for (const holder of holders) {
    const has = await read<bigint>(c, { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] });
    if (has < amount * 10n) continue; // leave the holder almost whole
    await c.test.setBalance({ address: holder, value: (await c.pub.getBalance({ address: holder })) + parseEther('0.01') });
    await impersonating(c, holder, () => send(c, holder, { address: token, abi: erc20Abi, functionName: 'transfer', args: [to, amount] }));
    return holder;
  }
  throw new Error(`no holder on the fork has ${amount} of ${asset} to spare`);
};

const balanceOf = (c: Clients, token: Address, account: Address) => (same(token, NATIVE) ? c.pub.getBalance({ address: account }) : read<bigint>(c, { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account] }));

async function main() {
  const c = clients();
  const d = deployment();
  const creator = who('creator');
  const trader = who('trader');
  const holder = who('holder');
  const stranger = who('stranger');
  const rewardRow = who('rewardRow');
  const secondCreator = who('secondCreator');
  const browser = who('browser');
  const launcher = d.coinLauncher;
  const activity: Activity[] = [];
  const privacy = new Map<Address, Privacy>();
  const claims: Claim[] = [];
  const notes: Record<string, string> = {};

  // ------------------------------------------------------------------ accounts
  // On Base the test mnemonic's accounts carry a delegation (their code forwards whatever they receive), so on the
  // fork they are made plain accounts again, and funded.
  for (const index of Object.values(ROLES)) {
    const address = testAccount(index).address;
    await c.test.setCode({ address, bytecode: '0x' });
    await c.test.setBalance({ address, value: parseEther('100') });
  }
  const usdcFrom = await give(c, 'USDC', creator.address, 500_000_000n);
  await give(c, 'USDC', trader.address, 500_000_000n);
  await give(c, 'USDC', browser.address, 1_000_000_000n);
  const btcFrom = await give(c, 'cbBTC', creator.address, 1_000_000n);
  await give(c, 'cbBTC', trader.address, 1_000_000n);
  await give(c, 'cbBTC', browser.address, 2_000_000n);
  await give(c, 'stock', creator.address, 100_000_000n);
  await give(c, 'stock', trader.address, 100_000_000n);
  await give(c, 'stock', browser.address, 200_000_000n);
  check(
    'test accounts funded on the fork',
    (await balanceOf(c, USDC, creator.address)) === 500_000_000n && (await balanceOf(c, CBBTC, trader.address)) === 1_000_000n && (await balanceOf(c, STOCK, trader.address)) === 100_000_000n,
    `100 ETH each (anvil_setBalance); 500 USDC from ${usdcFrom}, 0.01 cbBTC from ${btcFrom} and 1 AAPLc from the PoolManager to creator and trader, twice that to the browser account`,
  );

  // ------------------------------------------------------------------ launches
  const text = (name: string, symbol: string, draft: number) => ({
    name,
    symbol,
    image: `https://bootr.fun/images/local-fork-${symbol.toLowerCase()}.png`,
    metadata: JSON.stringify({ description: `${name}: a coin of the local rehearsal`, socialMediaUrls: [], auditUrls: [] }),
    context: JSON.stringify({ interface: 'Bootr', platform: 'bootr.fun', id: `local-fork-${draft}` }),
  });

  // 1. a plain coin on the ETH pair, no dev buy: editable metadata, a 5% burn, a second reward row
  const plainEth = await launchCoin(c, d, {
    key: 'plainEth',
    creator,
    seed: 1,
    text: text('Plain Ether Coin', 'PLAIN', 1),
    settings: {
      ...baseSettings(NATIVE, creator.address),
      sellTaxBps: 30_000,
      burnBps: 500,
      metadataEditable: true,
      rewards: [
        { recipient: creator.address, admin: creator.address, bps: 8500 },
        { recipient: rewardRow.address, admin: rewardRow.address, bps: 1500 },
      ],
    },
  });
  // a buy inside the anti-snipe window: the surcharge goes to the treasury
  await c.test.setNextBlockTimestamp({ timestamp: plainEth.launchedAt + 5n });
  const sniped = await swap(c, d, plainEth, trader, 'buy', parseEther('0.01'), 'plainEth buy inside the anti-snipe window');
  check('plainEth buy inside the anti-snipe window: surcharge taken', sniped.credits.some((x) => x.kind === 'antiSnipe' && x.amount > 0n) && sniped.timestamp === plainEth.launchedAt + 5n, `5 s after launch the whole fee was ${sniped.feeQuote} wei of a 0.01 ETH buy`);

  // 2. a private coin on the ETH pair with an ETH dev buy, at the highest tax the launcher admits
  const privateEth = await launchCoin(c, d, { key: 'privateEth', creator, seed: 2, text: text('Private Ether Coin', 'PRIVE', 2), devBuyWei: parseEther('0.01'), settings: { ...baseSettings(NATIVE, creator.address), buyTaxBps: 50_000, sellTaxBps: 50_000, privacy: true } });
  // 3. a private coin on the USDC pair with a dev buy paid in USDC
  const privateUsdc = await launchCoin(c, d, { key: 'privateUsdc', creator, seed: 3, text: text('Private Dollar Coin', 'PRIVU', 3), devBuyQuote: 25_000_000n, settings: { ...baseSettings(USDC, creator.address), sellTaxBps: 25_000, privacy: true } });
  // 4. a plain coin on a stock-token pair with a dev buy paid in the stock token
  const stock = await launchCoin(c, d, { key: 'stock', creator, seed: 4, text: text('Plain Stock Coin', 'STOCK', 4), devBuyQuote: 10_000_000n, settings: baseSettings(STOCK, creator.address) });
  // 5. a coin with dividends and privacy (no anti-snipe, so its first trades pay the plain tax)
  const dividend = await launchCoin(c, d, {
    key: 'dividend',
    creator,
    seed: 5,
    text: text('Dividend Coin', 'DIVI', 5),
    devBuyWei: parseEther('0.05'),
    settings: { ...baseSettings(NATIVE, creator.address), dividendBps: 2000, minDividendHolding: 10_000n * 10n ** 18n, antiSnipe: false, privacy: true },
  });
  // 6. launched plain by a second creator, who switches privacy on later
  const later = await launchCoin(c, d, { key: 'later', creator: secondCreator, seed: 6, text: text('Later Private Coin', 'LATER', 6), devBuyWei: parseEther('0.02'), settings: baseSettings(NATIVE, secondCreator.address) });
  // 7. launched plain; a stranger creates its wrapper first, the creator enables privacy afterwards
  const strangerFirst = await launchCoin(c, d, { key: 'strangerFirst', creator, seed: 7, text: text('Stranger First Coin', 'FIRST', 7), devBuyWei: parseEther('0.02'), settings: baseSettings(NATIVE, creator.address) });
  // 8. a plain coin on the cbBTC pair with a dev buy paid in cbBTC
  const bitcoin = await launchCoin(c, d, { key: 'bitcoin', creator, seed: 8, text: text('Plain Bitcoin Coin', 'PBTC', 8), devBuyQuote: 50_000n, settings: baseSettings(CBBTC, creator.address) });
  const coins = [plainEth, privateEth, privateUsdc, stock, dividend, later, strangerFirst, bitcoin];

  // privacy at launch: the wrapper the launcher recorded is the coin's own, from the live wrapper factory
  const recordPrivacy = async (coin: Coin, receipt: { transactionHash: Hex; blockNumber: bigint; logs: TransactionReceipt['logs'] }, atLaunch: boolean) => {
    const ev = eventsOf(receipt, launcher, abis.launcher).find((e) => e.eventName === 'PrivacyEnabled' && same(e.args.token as string, coin.token));
    if (!ev) throw new Error(`${coin.key}: no PrivacyEnabled in ${receipt.transactionHash}`);
    const wrapper = lower(ev.args.wrapper as Address);
    const [recorded, underlying, vault, block] = await Promise.all([
      read<Address>(c, { address: launcher, abi: abis.launcher, functionName: 'wrapperOf', args: [coin.token] }),
      read<Address>(c, { address: wrapper, abi: wrapperAbi, functionName: 'underlying' }),
      read<Address>(c, { address: wrapper, abi: wrapperAbi, functionName: 'commonVault' }),
      c.pub.getBlock({ blockNumber: receipt.blockNumber }),
    ]);
    const p: Privacy = { wrapper, vault: lower(vault), atLaunch, created: Boolean(ev.args.created), tx: receipt.transactionHash, enabledAt: block.timestamp };
    privacy.set(coin.token, p);
    return { p, ok: same(recorded, wrapper) && same(underlying, coin.token) && same(vault, d.privacyVault) && same(ev.args.wrapperFactory as string, d.wrapperFactory) };
  };
  for (const coin of [privateEth, privateUsdc, dividend]) {
    const { p, ok } = await recordPrivacy(coin, await c.pub.getTransactionReceipt({ hash: coin.launchTx }), true);
    check(`launch ${coin.key}: private version created in the launch transaction`, ok && p.created, `wrapper ${p.wrapper}, vault ${p.vault}`);
  }
  for (const coin of [plainEth, stock, later, strangerFirst, bitcoin]) {
    const none = await read<Address>(c, { address: d.wrapperFactory, abi: wrapperFactoryAbi, functionName: 'getWrapper', args: [coin.token] });
    check(`launch ${coin.key}: plain, no wrapper`, same(none, NATIVE) && same(await read<Address>(c, { address: launcher, abi: abis.launcher, functionName: 'wrapperOf', args: [coin.token] }), NATIVE), 'wrapperOf = 0x0 and the wrapper factory has none');
  }

  // ------------------------------------------------------------------ a buy and a sell on every coin, after the window
  await advance(c, 30);
  const buyAmount = (coin: Coin) => (same(coin.settings.quoteToken, NATIVE) ? parseEther('0.02') : same(coin.settings.quoteToken, USDC) ? 40_000_000n : same(coin.settings.quoteToken, CBBTC) ? 100_000n : 50_000_000n);
  for (const coin of coins) {
    await swap(c, d, coin, trader, 'buy', buyAmount(coin), `${coin.key} buy`);
    const held = await balanceOf(c, coin.token, trader.address);
    await swap(c, d, coin, trader, 'sell', held / 2n, `${coin.key} sell`);
  }

  // the indexer's periodic refresh (every 300 blocks) falls here once, with coins and trades behind it
  await mineUntil(c, BigInt(d.deployBlock) + 300n);

  // ------------------------------------------------------------------ a slot changes hands, two swaps in one transaction, a transfer
  // the admin of the second reward row points it at another wallet, then hands the row to the creator
  const row = plainEth.slots[2]!;
  const lockedSlot = await revertOf(c, creator, { address: d.hook, abi: abis.hook, functionName: 'updateFeeSlotRecipient', args: [plainEth.poolId, 0n, creator.address] });
  const recipientTx = await send(c, rewardRow, { address: d.hook, abi: abis.hook, functionName: 'updateFeeSlotRecipient', args: [plainEth.poolId, 2n, holder.address] });
  const adminTx = await send(c, rewardRow, { address: d.hook, abi: abis.hook, functionName: 'updateFeeSlotAdmin', args: [plainEth.poolId, 2n, creator.address] });
  const slotUpdates = [
    { coin: plainEth.token, slot: 2, field: 'recipient', from: row.recipient, to: lower(holder.address), tx: recipientTx.transactionHash },
    { coin: plainEth.token, slot: 2, field: 'admin', from: row.admin, to: lower(creator.address), tx: adminTx.transactionHash },
  ];
  row.recipient = lower(holder.address);
  row.admin = lower(creator.address);
  const slotNow = (await read<readonly { recipient: Address; admin: Address }[]>(c, { address: d.hook, abi: abis.hook, functionName: 'poolFeeSlots', args: [plainEth.poolId] }))[2]!;
  check('a reward row changes its recipient and its admin; the platform slot is locked', same(slotNow.recipient, holder.address) && same(slotNow.admin, creator.address) && lockedSlot?.startsWith('NotSlotAdmin') === true, `slot 2 of plainEth now pays ${holder.address}, gas ${recipientTx.gasUsed} + ${adminTx.gasUsed}; the creator's change of slot 0 reverts ${lockedSlot}`);

  // one transaction, two swaps of the same pool, then one transaction over two pools
  const twice: Leg[] = [
    { coin: plainEth, side: 'buy', amountIn: parseEther('0.004'), label: 'plainEth first buy of a two-swap transaction' },
    { coin: plainEth, side: 'buy', amountIn: parseEther('0.006'), label: 'plainEth second buy of a two-swap transaction' },
  ];
  const twiceReceipt = await send(c, trader, await swapCall(c, d, trader, twice));
  const twiceTrades = await checkSwaps(c, d, twiceReceipt, twice);
  check('two swaps of one pool in one transaction', twiceTrades.length === 2 && twiceTrades[0]!.swapLogIndex < twiceTrades[1]!.swapLogIndex && twiceTrades[1]!.credits.some((x) => x.slot === 2 && same(x.recipient, holder.address)), `logs ${twiceTrades[0]!.swapLogIndex} and ${twiceTrades[1]!.swapLogIndex} of ${twiceReceipt.transactionHash}; slot 2's credit went to the new recipient`);
  const across: Leg[] = [
    { coin: later, side: 'buy', amountIn: parseEther('0.01'), label: 'later buy in a two-pool transaction' },
    { coin: privateUsdc, side: 'sell', amountIn: (await balanceOf(c, privateUsdc.token, trader.address)) / 2n, label: 'privateUsdc sell in a two-pool transaction' },
  ];
  await checkSwaps(c, d, await send(c, trader, await swapCall(c, d, trader, across)), across);

  // a plain transfer between wallets: a new holder
  const gift = 1_000n * 10n ** 18n;
  const giftTx = await send(c, trader, { address: plainEth.token, abi: erc20Abi, functionName: 'transfer', args: [browser.address, gift] });
  check('a holder sends coins to another wallet', (await balanceOf(c, plainEth.token, browser.address)) === gift, `1000 PLAIN to the browser account, gas ${giftTx.gasUsed}`);
  // coins sent straight to the vault, with no wrap: the vault holds them, nobody's private balance does
  const stray = 7n * 10n ** 18n;
  await send(c, trader, { address: privateUsdc.token, abi: erc20Abi, functionName: 'transfer', args: [d.privacyVault, stray] });
  check('coins sent straight to the vault are no wrap', (await balanceOf(c, privateUsdc.token, d.privacyVault)) === stray, '7 PRIVU in the vault and no private balance for it');
  // a holder sells everything: one holder fewer
  const all = await balanceOf(c, bitcoin.token, trader.address);
  await swap(c, d, bitcoin, trader, 'sell', all, 'bitcoin sell of a whole balance');
  check('a holder sells their whole balance', (await balanceOf(c, bitcoin.token, trader.address)) === 0n, `${formatEther(all)} PBTC sold, 0 left`);

  // the owner takes a paired asset off the launcher, and admits it again
  const blockedQuote = lower('0xcbD06E5A2B0C65597161de254AA074E489dEb510' as Address); // cbDOGE
  const blockTx = await impersonating(c, d.admin, () => send(c, d.admin, { address: launcher, abi: abis.launcher, functionName: 'setQuoteBlocked', args: [blockedQuote, true] }));
  const refused = await revertOf(c, creator, { address: launcher, abi: abis.launcher, functionName: 'previewSlotWeights', args: [{ ...baseSettings(blockedQuote, creator.address), minDevBuyOut: 0n, expectedConfigVersion: 0n, maxLaunchFeeWei: 0n, expectedAgentShareBps: 0, expectedPlatformShareBps: 0 }] });
  const unblockTx = await impersonating(c, d.admin, () => send(c, d.admin, { address: launcher, abi: abis.launcher, functionName: 'setQuoteBlocked', args: [blockedQuote, false] }));
  const quoteBlocks = [{ quote: blockedQuote, blocked: false, tx: unblockTx.transactionHash }];
  check('the owner blocks a paired asset on the launcher and admits it again', refused?.startsWith('QuoteBlocked') === true && !(await read<boolean>(c, { address: launcher, abi: abis.launcher, functionName: 'blockedQuote', args: [blockedQuote] })), `while blocked a launch against it reverts ${refused}; gas ${blockTx.gasUsed} + ${unblockTx.gasUsed}`);

  // ------------------------------------------------------------------ privacy
  const wrap = async (coin: Coin, from: Account, to: Address, amount: bigint, label: string, indexed = true) => {
    const p = privacy.get(coin.token);
    const wrapper = p?.wrapper ?? lower(await read<Address>(c, { address: d.wrapperFactory, abi: wrapperFactoryAbi, functionName: 'getWrapper', args: [coin.token] }));
    const vault = d.privacyVault;
    const [vaultBefore, fromBefore] = await Promise.all([balanceOf(c, coin.token, vault), balanceOf(c, coin.token, from.address)]);
    await send(c, from, { address: coin.token, abi: erc20Abi, functionName: 'approve', args: [wrapper, amount] });
    const receipt = await send(c, from, { address: wrapper, abi: wrapperAbi, functionName: 'wrap', args: [to, amount] });
    const mint = eventsOf(receipt, wrapper, wrapperAbi).find((e) => e.eventName === 'ConfidentialTransfer' && same(e.args.from as string, NATIVE));
    const [vaultAfter, fromAfter] = await Promise.all([balanceOf(c, coin.token, vault), balanceOf(c, coin.token, from.address)]);
    const handle = (mint?.args.amount as Hex | undefined) ?? null;
    if (mint) activity.push({ coin: coin.token, kind: 'wrap', account: lower(to), counterparty: lower(from.address), amount, handle, tx: receipt.transactionHash, logIndex: mint.logIndex, indexed });
    check(label, !!mint && same(mint.args.to as string, to) && vaultAfter - vaultBefore === amount && fromBefore - fromAfter === amount, `${formatEther(amount)} coins into the vault, private balance to ${to}, gas ${receipt.gasUsed}`);
    return { wrapper, handle, receipt };
  };

  // a holder buys the private ETH coin and shields half of what they hold
  await swap(c, d, privateEth, holder, 'buy', parseEther('0.02'), 'privateEth buy by the holder');
  const holderCoins = await balanceOf(c, privateEth.token, holder.address);
  const shielded = await wrap(privateEth, holder, holder.address, holderCoins / 2n, 'a holder shields half their coins through the coin\'s wrapper');
  // the creator pays for a wrap that credits someone else (payer and receiver differ)
  await wrap(privateUsdc, creator, holder.address, privateUsdc.devBuy.coins / 4n, 'the creator wraps into the holder\'s private balance');

  // the second creator switches privacy on, after launch
  const strangerTry = await revertOf(c, stranger, { address: launcher, abi: abis.launcher, functionName: 'enablePrivacy', args: [later.token] });
  const laterReceipt = await send(c, secondCreator, { address: launcher, abi: abis.launcher, functionName: 'enablePrivacy', args: [later.token] });
  const laterPrivacy = await recordPrivacy(later, laterReceipt, false);
  check('enablePrivacy on a coin launched plain, by its creator', laterPrivacy.ok && laterPrivacy.p.created && strangerTry?.startsWith('NotCoinCreator') === true, `wrapper ${laterPrivacy.p.wrapper} created by the call, gas ${laterReceipt.gasUsed}; a stranger's call reverts ${strangerTry}`);
  const again = await revertOf(c, secondCreator, { address: launcher, abi: abis.launcher, functionName: 'enablePrivacy', args: [later.token] });
  check('enablePrivacy cannot run twice', again?.startsWith('PrivacyAlreadyEnabled') === true, String(again));
  await wrap(later, secondCreator, secondCreator.address, later.devBuy.coins / 2n, 'the second creator shields half the dev buy after switching privacy on');

  // a stranger creates the wrapper of a plain coin and wraps into it before the launcher knows it
  const strangersReceipt = await send(c, stranger, { address: d.wrapperFactory, abi: wrapperFactoryAbi, functionName: 'createWrapper', args: [strangerFirst.token] });
  const strangers = lower(await read<Address>(c, { address: d.wrapperFactory, abi: wrapperFactoryAbi, functionName: 'getWrapper', args: [strangerFirst.token] }));
  check('a stranger creates the wrapper of a plain coin', !same(strangers, NATIVE) && same(await read<Address>(c, { address: launcher, abi: abis.launcher, functionName: 'wrapperOf', args: [strangerFirst.token] }), NATIVE), `wrapper ${strangers}, gas ${strangersReceipt.gasUsed}; the launcher still records none: the coin stays plain on Bootr`);
  await swap(c, d, strangerFirst, stranger, 'buy', parseEther('0.01'), 'strangerFirst buy by the stranger');
  const strangerCoins = await balanceOf(c, strangerFirst.token, stranger.address);
  await wrap(strangerFirst, stranger, stranger.address, strangerCoins / 2n, 'the stranger wraps before the launcher has recorded the wrapper', false);
  const firstReceipt = await send(c, creator, { address: launcher, abi: abis.launcher, functionName: 'enablePrivacy', args: [strangerFirst.token] });
  const firstPrivacy = await recordPrivacy(strangerFirst, firstReceipt, false);
  check('the creator then enables privacy: the existing wrapper is recorded', firstPrivacy.ok && !firstPrivacy.p.created && same(firstPrivacy.p.wrapper, strangers), `PrivacyEnabled(created = false), wrapper ${firstPrivacy.p.wrapper}, gas ${firstReceipt.gasUsed}`);
  await wrap(strangerFirst, creator, creator.address, strangerFirst.devBuy.coins / 2n, 'the creator shields after the switch');

  // ---- what of the private flow works on chain alone
  // A private send of an amount the sender already holds a handle to: no encrypted input, so nothing off chain is asked.
  const wrapperEth = shielded.wrapper;
  const sendCall = { address: wrapperEth, abi: wrapperAbi, functionName: 'confidentialTransfer', args: [stranger.address, shielded.handle] };
  const sendRevert = shielded.handle ? await revertOf(c, holder, sendCall) : 'no handle from the wrap';
  if (sendRevert === null) {
    const receipt = await send(c, holder, sendCall);
    const ev = eventsOf(receipt, wrapperEth, wrapperAbi).find((e) => e.eventName === 'ConfidentialTransfer' && same(e.args.from as string, holder.address));
    if (ev) activity.push({ coin: privateEth.token, kind: 'transfer', account: lower(holder.address), counterparty: lower(stranger.address), amount: null, handle: ev.args.amount as Hex, tx: receipt.transactionHash, logIndex: ev.logIndex, indexed: true });
    notes.privateSend = `confidentialTransfer(to, handle) with the handle the wrap returned went through on chain: ConfidentialTransfer(${holder.address}, ${stranger.address}, ${String(ev?.args.amount)}), gas ${receipt.gasUsed}. The chain only records the new handles; what the balances then are is computed off chain by the privacy network, which does not see a local fork, so nobody can read or prove them here.`;
    check('a private send of a held handle, on chain alone', !!ev, `ConfidentialTransfer(holder -> stranger, handle ${String(ev?.args.amount).slice(0, 18)}...), no amount in the log, gas ${receipt.gasUsed}`);
  } else {
    notes.privateSend = `confidentialTransfer(to, handle) with the handle the wrap returned reverts on the fork: ${sendRevert}`;
    notPossible('a private send of a held handle', `reverts: ${sendRevert}`);
  }
  // An unwrap needs an attestation ("the balance covers the amount") signed by the privacy network's signers.
  const [period, vaultHeld] = await Promise.all([
    read<bigint>(c, { address: wrapperEth, abi: wrapperAbi, functionName: 'periodOfIncreasingBalanceCounter', args: [holder.address] }),
    balanceOf(c, privateEth.token, d.privacyVault),
  ]);
  const counter = await read<bigint>(c, { address: wrapperEth, abi: wrapperAbi, functionName: 'lastIncomingTransferCounter', args: [holder.address, period] });
  const ZERO32 = `0x${'00'.repeat(32)}` as Hex;
  const ONE32 = `0x${'00'.repeat(31)}01` as Hex;
  const unwrapArgs = (signatures: Hex[]) => [holder.address, holderCoins / 4n, period, counter, { handle: ZERO32, value: ONE32 }, signatures] as const;
  const unwrapNoSignature = await revertOf(c, holder, { address: wrapperEth, abi: wrapperAbi, functionName: 'unwrap', args: unwrapArgs([]) });
  const unwrapSelfSigned = await revertOf(c, holder, { address: wrapperEth, abi: wrapperAbi, functionName: 'unwrap', args: unwrapArgs([await holder.signMessage({ message: { raw: ZERO32 } })]) });
  notes.unwrap = `unwrap(to, amount, periodCounter = ${period}, transferCounter = ${counter}, attestation, signatures) reverts on the fork: without a signature "${unwrapNoSignature}", with a signature of the holder's own key "${unwrapSelfSigned}". The attestation has to be signed by the privacy network's signers for a handle they computed, and they never see a handle that exists only on a local fork.`;
  if (unwrapNoSignature === null || unwrapSelfSigned === null) check('an unwrap without the privacy network', false, 'the unwrap would have gone through without a valid attestation');
  else notPossible('an unwrap (unshield)', `needs the privacy network's signed attestation: reverts ${unwrapNoSignature} without signatures, ${unwrapSelfSigned} with a signature of our own`);
  check('the wrapped coins are still in the vault after the refused unwrap', (await balanceOf(c, privateEth.token, d.privacyVault)) === vaultHeld, `${formatEther(vaultHeld)} coins`);
  notPossible('a private send of a new amount, and reading a private balance', 'both start off chain: the amount is encrypted for the privacy network (its SDK is not in this repository) and a balance is decrypted by it; a local fork is invisible to it');

  // ------------------------------------------------------------------ dividends: the vault earns nothing
  const tracker = dividend.dividendContract!;
  const dividendAbi = abis.dividend;
  const withdrawable = (account: Address) => read<bigint>(c, { address: tracker, abi: dividendAbi, functionName: 'withdrawableDividendOf', args: [account] });
  const shares = () => read<bigint>(c, { address: tracker, abi: dividendAbi, functionName: 'totalShares' });
  await swap(c, d, dividend, holder, 'buy', parseEther('0.05'), 'dividend buy by the holder');
  const holderDividendCoins = await balanceOf(c, dividend.token, holder.address);
  const sharesBefore = await shares();
  await wrap(dividend, holder, holder.address, holderDividendCoins, 'the holder shields all their dividend coins');
  const sharesAfter = await shares();
  check('dividend coin: the vault holds no share', sharesBefore - sharesAfter === holderDividendCoins && (await read<boolean>(c, { address: tracker, abi: dividendAbi, functionName: 'excludedFromDividends', args: [d.privacyVault] })), `total shares fell by the ${formatEther(holderDividendCoins)} wrapped coins; the vault is excluded on this coin`);
  const [holderEarnedBefore, creatorEarnedBefore, traderEarnedBefore] = await Promise.all([withdrawable(holder.address), withdrawable(creator.address), withdrawable(trader.address)]);
  const paying = await swap(c, d, dividend, trader, 'buy', parseEther('0.5'), 'dividend buy that pays dividends');
  const paid = paying.credits.filter((x) => x.kind === 'dividend').reduce((n, x) => n + x.amount, 0n);
  const [vaultEarned, holderEarned, creatorEarned, traderEarned] = await Promise.all([withdrawable(d.privacyVault), withdrawable(holder.address), withdrawable(creator.address), withdrawable(trader.address)]);
  const toUnwrapped = creatorEarned - creatorEarnedBefore + (traderEarned - traderEarnedBefore);
  check(
    'dividend coin: after a wrap the vault and the wrapped holder earn nothing',
    paid > 0n && vaultEarned === 0n && holderEarned === holderEarnedBefore && paid - toUnwrapped >= 0n && paid - toUnwrapped <= 2n,
    `${paid} wei of dividends credited; vault 0, wrapped holder +0, unwrapped holders +${toUnwrapped}`,
  );
  const creatorEth = await c.pub.getBalance({ address: creator.address });
  const withdrawal = await send(c, creator, { address: tracker, abi: dividendAbi, functionName: 'withdrawDividends' });
  const withdrawalCost = withdrawal.gasUsed * withdrawal.effectiveGasPrice + (((withdrawal as unknown as { l1Fee?: bigint }).l1Fee ?? 0n) as bigint);
  const creatorGot = (await c.pub.getBalance({ address: creator.address })) - creatorEth + withdrawalCost;
  check('dividend coin: a holder who did not wrap withdraws', creatorGot === creatorEarned && (await withdrawable(creator.address)) === 0n, `${creatorEarned} wei paid to the creator in ETH, gas ${withdrawal.gasUsed}`);
  const trackerClaims = eventsOf(withdrawal, d.feeEscrow, abis.escrow).filter((e) => e.eventName === 'Claimed');
  const withdrawalBlock = withdrawal.blockNumber;
  for (const e of trackerClaims) claims.push({ label: 'the dividend tracker draws its balance from the escrow', tx: withdrawal.transactionHash, logIndex: e.logIndex, block: withdrawalBlock, recipient: lower(e.args.recipient as Address), asset: lower(e.args.currency as Address), destination: lower(e.args.destination as Address), amount: e.args.amount as bigint });

  // ------------------------------------------------------------------ metadata: an edit, then the lock
  const newImage = 'https://bootr.fun/images/local-fork-plain-v2.png';
  const newMetadata = JSON.stringify({ description: 'Plain Ether Coin, edited by its creator', socialMediaUrls: [{ platform: 'x', url: 'https://x.com/bootrfun' }], auditUrls: [] });
  const strangerEdit = await revertOf(c, stranger, { address: launcher, abi: abis.launcher, functionName: 'updateImage', args: [plainEth.token, newImage] });
  const imageTx = await send(c, creator, { address: launcher, abi: abis.launcher, functionName: 'updateImage', args: [plainEth.token, newImage] });
  const metadataTx = await send(c, creator, { address: launcher, abi: abis.launcher, functionName: 'updateMetadata', args: [plainEth.token, newMetadata] });
  const extra = (key: string) => read<string>(c, { address: plainEth.token, abi: abis.token, functionName: 'extraMetadata', args: [key] });
  check('metadata edit on an editable coin, by its creator', (await extra('image')) === newImage && (await extra('metadata')) === newMetadata && strangerEdit?.startsWith('NotCoinCreator') === true, `image and metadata changed on the coin itself, gas ${imageTx.gasUsed} + ${metadataTx.gasUsed}; a stranger's edit reverts ${strangerEdit}`);
  const lockTx = await send(c, creator, { address: launcher, abi: abis.launcher, functionName: 'lockMetadata', args: [plainEth.token] });
  const lockBlock = await c.pub.getBlock({ blockNumber: lockTx.blockNumber });
  const afterLock = await revertOf(c, creator, { address: launcher, abi: abis.launcher, functionName: 'updateImage', args: [plainEth.token, 'https://bootr.fun/images/too-late.png'] });
  check('metadata lock', afterLock?.startsWith('MetadataNotEditable') === true && !(await read<boolean>(c, { address: launcher, abi: abis.launcher, functionName: 'metadataEditable', args: [plainEth.token] })), `gas ${lockTx.gasUsed}; a later edit reverts ${afterLock}`);
  const fixedEdit = await revertOf(c, creator, { address: launcher, abi: abis.launcher, functionName: 'updateImage', args: [privateEth.token, newImage] });
  check('a coin launched without editable metadata cannot be edited', fixedEdit?.startsWith('MetadataNotEditable') === true, String(fixedEdit));
  plainEth.text = { ...plainEth.text, image: newImage, metadata: newMetadata };

  // ------------------------------------------------------------------ fee claims from the escrow
  const claim = async (label: string, from: Account | Address, recipient: Address, asset: Address, call: { functionName: 'claimFor' | 'claimTo'; args: readonly unknown[] }, impersonate = false) => {
    const owed = await read<bigint>(c, { address: d.feeEscrow, abi: abis.escrow, functionName: 'owed', args: [recipient, asset] });
    const before = await balanceOf(c, asset, recipient);
    const run = () => send(c, from, { address: d.feeEscrow, abi: abis.escrow, ...call });
    const receipt = impersonate ? await impersonating(c, from as Address, run) : await run();
    const ev = eventsOf(receipt, d.feeEscrow, abis.escrow).find((e) => e.eventName === 'Claimed');
    const sender = typeof from === 'string' ? from : from.address;
    const gas = same(asset, NATIVE) && same(sender, recipient) ? receipt.gasUsed * receipt.effectiveGasPrice + ((receipt as unknown as { l1Fee?: bigint }).l1Fee ?? 0n) : 0n;
    const got = (await balanceOf(c, asset, recipient)) - before + gas;
    if (ev) claims.push({ label, tx: receipt.transactionHash, logIndex: ev.logIndex, block: receipt.blockNumber, recipient: lower(recipient), asset: lower(asset), destination: lower(ev.args.destination as Address), amount: ev.args.amount as bigint });
    const left = await read<bigint>(c, { address: d.feeEscrow, abi: abis.escrow, functionName: 'owed', args: [recipient, asset] });
    check(label, !!ev && owed > 0n && (ev.args.amount as bigint) === owed && got === owed && left === 0n, `${owed} ${same(asset, NATIVE) ? 'wei' : 'base units'} paid out, the escrow owes 0 afterwards, gas ${receipt.gasUsed}`);
  };
  // the creator: their ETH from every coin at once, and their USDC
  await claim('the creator claims their ETH fees from the escrow', creator, creator.address, NATIVE, { functionName: 'claimTo', args: [NATIVE, creator.address] });
  await claim('the creator claims their USDC fees from the escrow', creator, creator.address, USDC, { functionName: 'claimTo', args: [USDC, creator.address] });
  // the treasury: its own claim (impersonated on the local node), and one that anyone may send for it
  await c.test.setBalance({ address: d.treasury, value: (await c.pub.getBalance({ address: d.treasury })) + parseEther('0.01') });
  await claim('the treasury claims its USDC (protocol share and platform slot)', d.treasury, d.treasury, USDC, { functionName: 'claimTo', args: [USDC, d.treasury] }, true);
  await claim('anyone sends the treasury its ETH (claimFor)', stranger, d.treasury, NATIVE, { functionName: 'claimFor', args: [d.treasury, NATIVE] });
  await claim('anyone sends the treasury its stock-token fees (claimFor)', stranger, d.treasury, STOCK, { functionName: 'claimFor', args: [d.treasury, STOCK] });
  // the burn: the coins the burn tax set aside reach the dead address
  await claim('the burn tax of the plain ETH coin reaches the dead address', stranger, DEAD, plainEth.token, { functionName: 'claimFor', args: [DEAD, plainEth.token] });

  // one more trade after the claims, so a balance that was paid out grows again
  await swap(c, d, plainEth, trader, 'buy', parseEther('0.01'), 'plainEth buy after the claims');

  // ------------------------------------------------------------------ one block with several transactions in it
  // On Base a block carries many transactions and a log's index counts from the start of the block. Until here every
  // transaction had a block to itself, so this block holds nine:
  // - three swaps by three wallets, a wrap and a payout, none depending on another;
  // - the launch of one more coin (a USDC pair with a dev buy paid in ETH: two hops) and, behind it in the same
  //   block, a buy of that coin by another wallet: the sniper every launch on Base meets;
  // - a creator switching privacy on for a coin launched plain and, behind it in the same block, a holder's wrap.
  // The last two pairs are what an indexer can only follow if it takes up a new coin and a new wrapper within the
  // block that created them.
  const sniper = who('deployer');
  await give(c, 'USDC', sniper.address, 20_000_000n);
  const busyLegs: { from: Account; leg: Leg }[] = [
    { from: trader, leg: { coin: privateUsdc, side: 'buy', amountIn: 10_000_000n, label: 'privateUsdc buy in the shared block' } },
    { from: holder, leg: { coin: dividend, side: 'buy', amountIn: parseEther('0.01'), label: 'dividend buy in the shared block' } },
    { from: stranger, leg: { coin: plainEth, side: 'buy', amountIn: parseEther('0.01'), label: 'plainEth buy in the shared block' } },
  ];
  const busyCalls: Call[] = [];
  for (const b of busyLegs) busyCalls.push(await swapCall(c, d, b.from, [b.leg]));
  const twoHop = await prepareLaunch(c, d, { key: 'twoHop', creator: secondCreator, seed: 9, text: text('Two Hop Dollar Coin', 'HOPS', 9), devBuyWei: parseEther('0.01'), settings: baseSettings(USDC, secondCreator.address) });
  const snipe = { side: 'buy' as const, amountIn: 5_000_000n, label: 'twoHop buy in the block of its launch' };
  const snipeCall = await swapCall(c, d, sniper, [{ ...snipe, coin: twoHop.coming }]);
  const busyWrapAmount = privateEth.devBuy.coins / 4n;
  const busyWrapper = privacy.get(privateEth.token)!.wrapper;
  await send(c, creator, { address: privateEth.token, abi: erc20Abi, functionName: 'approve', args: [busyWrapper, busyWrapAmount] });
  // the stock coin's wrapper does not exist yet: its address is what `enablePrivacy` would return
  const stockWrapper = lower((await c.pub.simulateContract({ address: launcher, abi: abis.launcher, functionName: 'enablePrivacy', args: [stock.token], account: creator.address })).result as Address);
  const stockWrapAmount = (await balanceOf(c, stock.token, trader.address)) / 2n;
  await send(c, trader, { address: stock.token, abi: erc20Abi, functionName: 'approve', args: [stockWrapper, stockWrapAmount] });
  const rowOwed = await read<bigint>(c, { address: d.feeEscrow, abi: abis.escrow, functionName: 'owed', args: [rewardRow.address, NATIVE] });
  await c.test.setAutomine(false);
  let busy: TransactionReceipt[];
  try {
    const hashes: Hex[] = [];
    // the creator's two transactions go in nonce order, so the one that must be early in the block is sent first
    const enableHash = await submit(c, creator, { address: launcher, abi: abis.launcher, functionName: 'enablePrivacy', args: [stock.token] }, 'first');
    for (const [i, b] of busyLegs.entries()) hashes.push(await submit(c, b.from, busyCalls[i]!));
    hashes.push(await submit(c, creator, { address: busyWrapper, abi: wrapperAbi, functionName: 'wrap', args: [creator.address, busyWrapAmount] }));
    hashes.push(await submit(c, rewardRow, { address: d.feeEscrow, abi: abis.escrow, functionName: 'claimTo', args: [NATIVE, rewardRow.address] }));
    hashes.push(await submit(c, secondCreator, twoHop.call, 'first'));
    hashes.push(await submit(c, sniper, snipeCall, 'last'));
    hashes.push(enableHash);
    hashes.push(await submit(c, trader, { address: stockWrapper, abi: wrapperAbi, functionName: 'wrap', args: [trader.address, stockWrapAmount] }, 'last'));
    await c.test.mine({ blocks: 1 });
    busy = await Promise.all(hashes.map((hash) => c.pub.getTransactionReceipt({ hash })));
  } finally {
    await c.test.setAutomine(true);
  }
  const [, , , wrapReceipt, claimReceipt, launchReceipt, snipeReceipt, enableReceipt, stockWrapReceipt] = busy as [TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt, TransactionReceipt];
  check(
    'nine transactions share one block',
    busy.every((r) => r.status === 'success' && r.blockNumber === busy[0]!.blockNumber) && new Set(busy.map((r) => r.transactionIndex)).size === 9 && launchReceipt.transactionIndex < snipeReceipt.transactionIndex && enableReceipt.transactionIndex < stockWrapReceipt.transactionIndex,
    `block ${busy[0]!.blockNumber}, ${busy.reduce((n, r) => n + r.logs.length, 0)} logs; the launch at transaction index ${launchReceipt.transactionIndex} and a buy of the new coin at ${snipeReceipt.transactionIndex}; enablePrivacy at ${enableReceipt.transactionIndex} and a wrap into the new wrapper at ${stockWrapReceipt.transactionIndex}`,
  );
  for (const [i, b] of busyLegs.entries()) await checkSwaps(c, d, busy[i]!, [b.leg]);
  const busyMint = eventsOf(wrapReceipt, busyWrapper, wrapperAbi).find((e) => e.eventName === 'ConfidentialTransfer' && same(e.args.from as string, NATIVE));
  if (busyMint) activity.push({ coin: privateEth.token, kind: 'wrap', account: lower(creator.address), counterparty: lower(creator.address), amount: busyWrapAmount, handle: busyMint.args.amount as Hex, tx: wrapReceipt.transactionHash, logIndex: busyMint.logIndex, indexed: true });
  check('a wrap in the shared block', !!busyMint && busyMint.logIndex > 0, `${formatEther(busyWrapAmount)} PRIVE wrapped by the creator, its mint at log ${busyMint?.logIndex} of the block`);
  const busyClaim = eventsOf(claimReceipt, d.feeEscrow, abis.escrow).find((e) => e.eventName === 'Claimed');
  if (busyClaim) claims.push({ label: 'the first reward row\'s wallet claims what it earned before the row moved', tx: claimReceipt.transactionHash, logIndex: busyClaim.logIndex, block: claimReceipt.blockNumber, recipient: lower(rewardRow.address), asset: lower(NATIVE), destination: lower(busyClaim.args.destination as Address), amount: busyClaim.args.amount as bigint });
  check('a payout in the shared block', !!busyClaim && (busyClaim.args.amount as bigint) === rowOwed && rowOwed > 0n, `${rowOwed} wei to the wallet the reward row paid before it was moved`);
  const hops = await twoHop.finish(launchReceipt);
  coins.push(hops);
  check('launch twoHop: plain, no wrapper', same(await read<Address>(c, { address: launcher, abi: abis.launcher, functionName: 'wrapperOf', args: [hops.token] }), NATIVE), 'wrapperOf = 0x0');
  // the buy behind the launch, in its block: the whole anti-snipe surcharge
  const [sniped2] = await checkSwaps(c, d, snipeReceipt, [{ ...snipe, coin: hops }]);
  check('a buy of a coin in the block of its launch', sniped2!.block === hops.launchBlock && sniped2!.timestamp === hops.launchedAt && sniped2!.credits.some((x) => x.kind === 'antiSnipe'), `${sniped2!.feeQuote} of a ${snipe.amountIn} USDC buy went to the tax (the anti-snipe window opens at 99%)`);
  // privacy switched on and used in one block
  const stockPrivacy = await recordPrivacy(stock, enableReceipt, false);
  const stockMint = eventsOf(stockWrapReceipt, stockWrapper, wrapperAbi).find((e) => e.eventName === 'ConfidentialTransfer' && same(e.args.from as string, NATIVE));
  if (stockMint) activity.push({ coin: stock.token, kind: 'wrap', account: lower(trader.address), counterparty: lower(trader.address), amount: stockWrapAmount, handle: stockMint.args.amount as Hex, tx: stockWrapReceipt.transactionHash, logIndex: stockMint.logIndex, indexed: true });
  check('privacy switched on and a wrap into the new wrapper, in one block', stockPrivacy.ok && stockPrivacy.p.created && same(stockPrivacy.p.wrapper, stockWrapper) && !!stockMint && (await balanceOf(c, stock.token, d.privacyVault)) === stockWrapAmount, `the stock-token coin's wrapper ${stockWrapper} created by enablePrivacy, ${formatEther(stockWrapAmount)} STOCK wrapped by a holder behind it`);

  // a second payout to a recipient that was paid before and has earned since
  await claim('anyone sends the treasury its ETH a second time', stranger, d.treasury, NATIVE, { functionName: 'claimFor', args: [d.treasury, NATIVE] });

  // the indexer's periodic refresh once more, after everything
  await mineUntil(c, BigInt(d.deployBlock) + 600n);

  // ------------------------------------------------------------------ the chain replaces its last two blocks
  // Two buys, each in a block of its own. Once the indexer that follows the chain has taken both blocks, the node
  // replaces them: the same two signed transactions now share one block, in the other order, so each keeps its hash
  // and gets another block hash and other log indices, and the second buy sits one block earlier than before. What is
  // recorded is the chain as it is afterwards. Without an indexer to wait for (`LOCAL_FORK_INDEXER_URL`) the step is
  // left out: a reorg nobody saw proves nothing.
  const following = (process.env.LOCAL_FORK_INDEXER_URL ?? '').trim();
  let reorg: Record<string, unknown> | null = null;
  if (following) {
    if (!isLocalUrl(following)) throw new Error('LOCAL_FORK_INDEXER_URL is not on this machine');
    const moved: { from: Account; leg: Leg }[] = [
      { from: trader, leg: { coin: plainEth, side: 'buy', amountIn: parseEther('0.003'), label: 'plainEth buy that a reorg moves' } },
      { from: stranger, leg: { coin: later, side: 'buy', amountIn: parseEther('0.004'), label: 'later buy that a reorg moves into an earlier block' } },
    ];
    const first: TransactionReceipt[] = [];
    for (const m of moved) first.push(await send(c, m.from, await swapCall(c, d, m.from, [m.leg])));
    const raws = await Promise.all(first.map((r) => c.pub.request({ method: 'eth_getRawTransactionByHash' as never, params: [r.transactionHash] as never }) as Promise<Hex>));
    const tip = first[1]!.blockNumber;
    let indexed = 0n;
    for (let i = 0; i < 240 && indexed < tip; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const status = (await fetch(`${following.replace(/\/$/, '')}/status`).then((r) => r.json()).catch(() => ({}))) as Record<string, { block?: { number?: number } }>;
      indexed = BigInt(Object.values(status)[0]?.block?.number ?? 0);
    }
    check('the indexer that follows the chain has taken the two blocks about to be replaced', indexed >= tip, `indexed to block ${indexed}, the chain is at ${tip}`);
    await c.test.request({ method: 'anvil_reorg' as never, params: [2, [[raws[1], 0], [raws[0], 0]]] as never });
    const second = await Promise.all(first.map((r) => c.pub.getTransactionReceipt({ hash: r.transactionHash })));
    check(
      'the chain replaces its last two blocks',
      second.every((r) => r.status === 'success') && second[0]!.blockNumber === first[0]!.blockNumber && second[1]!.blockNumber === first[0]!.blockNumber && second[0]!.blockHash !== first[0]!.blockHash && second[1]!.transactionIndex === 0 && second[0]!.transactionIndex === 1 && second[0]!.logs[0]!.logIndex !== first[0]!.logs[0]!.logIndex,
      `block ${first[0]!.blockNumber} was ${first[0]!.blockHash.slice(0, 10)} and is ${second[0]!.blockHash.slice(0, 10)}; it now holds both buys, the second one first, and the first buy's logs start at index ${second[0]!.logs[0]!.logIndex} instead of ${first[0]!.logs[0]!.logIndex}`,
    );
    for (const [i, m] of moved.entries()) await checkSwaps(c, d, second[i]!, [m.leg]);
    reorg = { depth: 2, block: first[0]!.blockNumber, was: first.map((r) => r.blockHash), is: second[0]!.blockHash, txs: first.map((r) => r.transactionHash) };
    // and the periodic refresh once more after them: the rolling 24-hour sums over every coin (`coinStats`) are
    // the refresh's, so without it they would leave out the two moved buys that each coin's own figures have
    await mineUntil(c, BigInt(d.deployBlock) + 900n);
  }

  // ------------------------------------------------------------------ the record
  const head = await c.pub.getBlock({ blockTag: 'latest' });
  const transferEvent = erc20Abi.find((x) => x.type === 'event' && x.name === 'Transfer')!;
  const record = [];
  for (const coin of coins) {
    const logs = await c.pub.getLogs({ address: coin.token, event: transferEvent, fromBlock: coin.launchBlock, toBlock: head.number });
    const balances = new Map<string, bigint>();
    for (const l of logs) {
      const { from, to, value } = l.args as { from: Address; to: Address; value: bigint };
      if (value === 0n || same(from, to)) continue;
      if (!same(from, NATIVE)) balances.set(lower(from), (balances.get(lower(from)) ?? 0n) - value);
      if (!same(to, NATIVE)) balances.set(lower(to), (balances.get(lower(to)) ?? 0n) + value);
    }
    const holders = [...balances].filter(([a, v]) => v > 0n && !same(a, DEAD)).length;
    const p = privacy.get(coin.token) ?? null;
    const own = activity.filter((a) => a.coin === coin.token);
    const seen = own.filter((a) => a.indexed);
    const [totalSupply, buyRates, vaultBalance, tradeTotals] = await Promise.all([
      read<bigint>(c, { address: coin.token, abi: erc20Abi, functionName: 'totalSupply' }),
      // the hook's own split of a buy's tax, without the surcharge of a coin still inside its anti-snipe window: what
      // the indexer's shares are held against
      read<readonly [Record<string, bigint>, boolean]>(c, { address: d.hook, abi: abis.hook, functionName: 'effectiveFeeRates', args: [coin.poolId, true] }).then(([r]) => ({ ...r, quoteRate: r.quoteRate! - r.surchargeRate!, surchargeRate: 0n })),
      p ? balanceOf(c, coin.token, p.vault) : Promise.resolve(null),
      Promise.resolve(coin.trades.reduce((t, x: Trade) => ({ volumeQuote: t.volumeQuote + x.amountPaired, feesQuote: t.feesQuote + x.feeQuote, burnCredited: t.burnCredited + x.feeToken }), { volumeQuote: 0n, feesQuote: 0n, burnCredited: 0n })),
    ]);
    record.push({
      ...coin,
      totalSupply,
      holders,
      balances: Object.fromEntries([...balances].filter(([, v]) => v !== 0n)),
      deadBalance: balances.get(lower(DEAD)) ?? 0n,
      burnedTotal: claims.filter((x) => same(x.recipient, DEAD) && same(x.asset, coin.token)).reduce((n, x) => n + x.amount, 0n),
      metadataEditable: coin.key === 'plainEth' ? false : coin.settings.metadataEditable,
      metadataLocked: coin.key === 'plainEth',
      metadataUpdatedAt: coin.key === 'plainEth' ? lockBlock.timestamp : null,
      totals: { tradeCount: coin.trades.length, ...tradeTotals },
      buyRates,
      privacy: p && {
        ...p,
        wrappedTotal: seen.filter((a) => a.kind === 'wrap').reduce((n, a) => n + (a.amount ?? 0n), 0n),
        wraps: seen.filter((a) => a.kind === 'wrap').length,
        unwraps: 0,
        privateTransfers: seen.filter((a) => a.kind === 'transfer').length,
        vaultBalance,
      },
    });
  }
  writeJson(join(stateDir(), 'scenario.json'), {
    chainId: d.chainId,
    headBlock: head.number,
    headTimestamp: head.timestamp,
    launcher: lower(launcher),
    treasury: lower(d.treasury),
    accounts: Object.fromEntries(Object.keys(ROLES).map((role) => [role, lower(who(role as keyof typeof ROLES).address)])),
    coins: record,
    activity,
    claims,
    slotUpdates,
    quoteBlocks,
    reorg,
    notes,
  });
  writeJson(join(stateDir(), 'scenario-checks.json'), checks());
  const gas = coins.map((x) => `${x.key} ${x.launchGas}`).join(', ');
  console.log(`\nlaunch gas: ${gas}`);
  console.log(`chain time now ${await chainTime(c)}, head block ${head.number}; ${formatUnits(await balanceOf(c, USDC, browser.address), 6)} USDC on the browser account`);
  console.log(`${checks().length} checks, ${failures()} failed`);
  if (failures() > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`scenario stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
