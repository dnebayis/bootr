/**
 * Mock mode's private balances (`NEXT_PUBLIC_USE_MOCK=1`): fake balances and fake confirmations, so the whole flow of
 * Keep private, Take out, Send privately, the balance reading and the wallet page can be clicked through without a
 * chain or Inco. Each step waits a moment and reports the same events the live flows do (lib/coins/private/flow.ts),
 * and the coin's totals move in `lib/coins/mock.ts` as the indexer would count them. Every confirmation here is fake;
 * the page says so in mock mode.
 *
 * Inco's states can be tried from the browser: `localStorage['bootr:mock-inco']` = `slow` (the signers take long),
 * `down` (their service does not answer) or `paused` (Inco paused private balances). Sending to
 * `MOCK_REFUSED_ADDRESS` meets Inco's blocklist. Nothing in this file reads a chain.
 */
import { getAddress, keccak256, toHex, type Address, type Hex } from 'viem';
import { mockCoins } from '../mock';
import type { FlowEvent } from './flow';
import { PrivacyRevert } from './problems';
import type { WalletPrivacy, WalletPrivacyActivity, WalletPrivacyCoin, WalletRole } from './wallet';

/** Inco's blocklist in mock mode: a send to this address is refused. */
export const MOCK_REFUSED_ADDRESS: Address = '0x000000000000000000000000000000000000B10c';
/** Every mock wallet starts with 1,000,000 coins of each coin, as the mock trade panel's does. */
const MOCK_COIN_BALANCE = 1_000_000n * 10n ** 18n;
/** Mock mode's fee per encrypted input: the live figure. */
export const MOCK_INCO_FEE = 1_000_000_000_000n;

export type MockIncoMode = 'normal' | 'slow' | 'down' | 'paused';

export function mockIncoMode(): MockIncoMode {
  try {
    const v = globalThis.localStorage?.getItem('bootr:mock-inco');
    return v === 'slow' || v === 'down' || v === 'paused' ? v : 'normal';
  } catch {
    return 'normal';
  }
}

/** Steps wait this long, so each one can be seen. */
const STEP_MS = 350;
const wait = (ms = STEP_MS) => new Promise((r) => setTimeout(r, ms));

type Holding = { pub: bigint; priv: bigint; allowance: bigint; record: boolean };
const holdings = new Map<string, Holding>();
const history: (WalletPrivacyActivity & { order: number })[] = [];
const sessions = new Set<string>();
const seeded = new Set<string>();
let order = 0;

const key = (coin: string, account: string) => `${coin.toLowerCase()}:${account.toLowerCase()}`;
const lc = (a: string) => a.toLowerCase() as Address;
const coins18 = (n: number) => BigInt(n) * 10n ** 18n;
const fakeHash = (seed: string): Hex => keccak256(toHex(`mock-private:${seed}:${order}`));
const someone = (seed: string): Address => getAddress(`0x${keccak256(toHex(`mock-wallet:${seed}`)).slice(2, 42)}`);

function privacyCoins() {
  return mockCoins.list({ privacy: true }, null, 100).items;
}

function holding(coin: string, account: string): Holding {
  const k = key(coin, account);
  let h = holdings.get(k);
  if (!h) {
    h = { pub: MOCK_COIN_BALANCE, priv: 0n, allowance: 0n, record: false };
    holdings.set(k, h);
  }
  return h;
}

function record(coin: Address, wrapper: Address, kind: WalletPrivacyActivity['kind'], account: Address, counterparty: Address, amount: bigint | null): Hex {
  order += 1;
  const txHash = fakeHash(`${kind}:${account}:${counterparty}`);
  history.unshift({
    id: `${txHash}-0`,
    coin: lc(coin),
    wrapper: lc(wrapper),
    kind,
    account: lc(account),
    counterparty: lc(counterparty),
    amount: amount === null ? null : amount.toString(),
    handle: kind === 'transfer' ? fakeHash('handle') : null,
    amountPublic: amount !== null,
    disclosed: false,
    txFrom: lc(account),
    timestamp: Math.floor(Date.now() / 1000),
    blockNumber: String(40_000_000 + order),
    logIndex: 0,
    txHash,
    role: null,
    order,
  });
  return txHash;
}

/**
 * The first time mock mode sees an account, it has a past: coins kept private on the first coin with privacy and a
 * private send out of it, and a private send received on the last one, whose amount the page cannot know.
 */
function seed(account: string) {
  const a = account.toLowerCase();
  if (seeded.has(a)) return;
  seeded.add(a);
  const list = privacyCoins();
  const first = list.find((c) => c.symbol === 'QLED') ?? list[0];
  const last = list.find((c) => c.symbol === 'NOTE') ?? list.at(-1);
  if (first?.privacyWrapper) {
    const h = holding(first.id, a);
    h.pub -= coins18(25_000);
    h.priv += coins18(20_000);
    h.record = true;
    record(first.id, first.privacyWrapper, 'wrap', lc(a), lc(a), coins18(25_000));
    record(first.id, first.privacyWrapper, 'transfer', lc(a), someone('friend'), null);
  }
  if (last?.privacyWrapper && last.id !== first?.id) {
    const h = holding(last.id, a);
    h.priv += coins18(1_500);
    h.record = true;
    record(last.id, last.privacyWrapper, 'transfer', someone('sender'), lc(a), null);
  }
}

function wrapperOf(coin: Address): Address {
  const c = mockCoins.detail(coin);
  if (!c?.coin.privacyWrapper) throw new PrivacyRevert('ERC7984InvalidReceiver', [coin]);
  return c.coin.privacyWrapper;
}

function refuseWhilePaused() {
  if (mockIncoMode() === 'paused') throw new PrivacyRevert('EnforcedPause');
}

type Emit = (e: FlowEvent) => void;

async function session(account: string, emit: Emit | null) {
  if (sessions.has(account.toLowerCase())) return;
  emit?.({ type: 'session-prompt' });
  await wait(500);
  sessions.add(account.toLowerCase());
  emit?.({ type: 'signed' });
}

export const mockPrivate = {
  /** The account's public balance of the coin and its allowance to the coin's private version. */
  reads(coin: Address, account: Address) {
    seed(account);
    const h = holding(coin, account);
    return { balance: h.pub, allowance: h.allowance, paused: mockIncoMode() === 'paused', blocked: account.toLowerCase() === MOCK_REFUSED_ADDRESS.toLowerCase(), fee: MOCK_INCO_FEE };
  },
  hasSession(account: string) {
    return sessions.has(account.toLowerCase());
  },
  forgetSessions() {
    sessions.clear();
  },
  /** Reading a private balance: one signature for the session, then Inco's answer. */
  async reveal(coins: readonly Address[], account: Address, onSign?: () => void): Promise<Map<string, bigint>> {
    seed(account);
    await session(account, onSign ? () => onSign() : null);
    await wait();
    if (mockIncoMode() === 'down') throw Object.assign(new Error('cannot reach threshold of 2 responses'), { name: 'QuorumError' });
    return new Map(coins.map((c) => [c.toLowerCase(), holding(c, account).priv]));
  },
  async wrap(coin: Address, account: Address, amount: bigint, emit: Emit) {
    seed(account);
    const wrapper = wrapperOf(coin);
    await wait();
    refuseWhilePaused();
    const h = holding(coin, account);
    if (amount > h.pub) throw new PrivacyRevert('ERC20InsufficientBalance', [account, h.pub, amount]);
    if (h.allowance < amount) {
      emit({ type: 'approve-prompt' });
      await wait();
      emit({ type: 'approve-sent' });
      await wait();
      h.allowance = amount;
    }
    emit({ type: 'wallet-prompt' });
    await wait();
    const newAccount = !h.record;
    const hash = record(coin, wrapper, 'wrap', account, account, amount);
    emit({ type: 'sent', hash });
    await wait();
    h.pub -= amount;
    h.priv += amount;
    h.allowance -= amount;
    h.record = true;
    mockCoins.privacyMove(coin, { kind: 'wrap', amount, newAccount });
    emit({ type: 'confirmed', hash, amount });
  },
  async unwrap(coin: Address, account: Address, amount: bigint, emit: Emit) {
    seed(account);
    const wrapper = wrapperOf(coin);
    await wait();
    refuseWhilePaused();
    const h = holding(coin, account);
    await session(account, emit);
    emit({ type: 'inco-wait' });
    const mode = mockIncoMode();
    if (mode === 'slow') {
      await wait(1200);
      emit({ type: 'inco-slow' });
      await wait(2500);
    } else {
      await wait(900);
    }
    if (mode === 'down') throw Object.assign(new Error('cannot reach threshold of 2 responses'), { name: 'QuorumError' });
    // Inco's signers attest "balance ≥ amount" as false, and the wrapper refuses the proof.
    if (h.priv === 0n) throw new PrivacyRevert('NoCheckpoint');
    if (amount > h.priv) throw new PrivacyRevert('UnexpectedDecryptedValue');
    emit({ type: 'wallet-prompt' });
    await wait();
    const hash = record(coin, wrapper, 'unwrap', account, account, amount);
    emit({ type: 'sent', hash });
    await wait();
    h.priv -= amount;
    h.pub += amount;
    mockCoins.privacyMove(coin, { kind: 'unwrap', amount, newAccount: false });
    emit({ type: 'confirmed', hash, amount });
  },
  async send(coin: Address, account: Address, to: Address, amount: bigint, emit: Emit) {
    seed(account);
    const wrapper = wrapperOf(coin);
    await wait();
    refuseWhilePaused();
    if (to.toLowerCase() === MOCK_REFUSED_ADDRESS.toLowerCase()) throw new PrivacyRevert('AccountBlocklisted', [to]);
    const h = holding(coin, account);
    emit({ type: 'encrypting' });
    await wait();
    emit({ type: 'wallet-prompt' });
    await wait();
    const hash = record(coin, wrapper, 'transfer', account, to, null);
    emit({ type: 'sent', hash });
    await wait();
    // A private send of more than the balance moves nothing on chain (the wrapper sends zero instead), and nobody can
    // tell from outside. Mock mode does the same.
    if (amount <= h.priv) {
      h.priv -= amount;
      const r = holding(coin, to);
      const newAccount = !r.record;
      r.priv += amount;
      r.record = true;
      mockCoins.privacyMove(coin, { kind: 'transfer', amount, newAccount });
    } else {
      mockCoins.privacyMove(coin, { kind: 'transfer', amount: 0n, newAccount: false });
    }
    h.record = true;
    emit({ type: 'confirmed', hash, amount });
  },
  /** The wallet page of an address in mock mode, in the indexer's shape. */
  wallet(address: Address): WalletPrivacy {
    seed(address);
    const me = address.toLowerCase();
    const mine = history.filter((r) => r.account === me || r.counterparty === me);
    const items: WalletPrivacyActivity[] = mine.map((r) => {
      const { order, ...row } = r;
      void order;
      return { ...row, role: roleOf(row, me) };
    });
    const byCoin = new Map<string, WalletPrivacyCoin>();
    for (const c of privacyCoins()) {
      const rows = items.filter((r) => r.coin === c.id.toLowerCase());
      if (!rows.length) continue;
      const amount = (kind: string, role: WalletRole) => rows.filter((r) => r.kind === kind && r.role === role).reduce((s, r) => s + BigInt(r.amount ?? '0'), 0n);
      byCoin.set(c.id.toLowerCase(), {
        coin: { id: c.id, name: c.name, symbol: c.symbol, image: c.image, priceUsd: c.priceUsd, pairedSymbol: c.pairedSymbol, privacyWrapper: c.privacyWrapper, privacyVault: c.privacyVault },
        balance: holding(c.id, me).pub.toString(),
        wrappedIn: amount('wrap', 'wrapped').toString(),
        unwrappedOut: amount('unwrap', 'unwrapped').toString(),
        wraps: rows.filter((r) => r.role === 'wrapped').length,
        unwraps: rows.filter((r) => r.role === 'unwrapped').length,
        transfersOut: rows.filter((r) => r.kind === 'transfer' && r.role === 'sent').length,
        transfersIn: rows.filter((r) => r.kind === 'transfer' && r.role === 'received').length,
        privateSends: rows.some((r) => r.kind === 'transfer'),
        firstAt: Math.min(...rows.map((r) => r.timestamp)),
        lastAt: Math.max(...rows.map((r) => r.timestamp)),
      });
    }
    return {
      address: lc(address),
      readAt: Math.floor(Date.now() / 1000),
      coins: [...byCoin.values()].sort((x, y) => y.lastAt - x.lastAt),
      history: { items, pageInfo: { endCursor: null, hasNextPage: false } },
    };
  },
};

function roleOf(r: Pick<WalletPrivacyActivity, 'kind' | 'account' | 'counterparty'>, me: string): WalletRole | null {
  const mine = r.account === me;
  if (!mine && r.counterparty !== me) return null;
  if (r.kind === 'wrap') return mine ? 'wrapped' : 'paid';
  if (r.kind === 'unwrap') return mine ? 'unwrapped' : 'received';
  return mine ? 'sent' : 'received';
}
